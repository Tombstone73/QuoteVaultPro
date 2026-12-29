import type { Express } from 'express';
import { and, eq, ne } from 'drizzle-orm';
import { z } from 'zod';
import { invoices,orders } from '@shared/schema';
import { createHash } from 'node:crypto';
import { hasAdminOrOwnerOperationalRole } from '@shared/roleAccess';
import { projectStaffOrder } from '../services/orders/projectStaffOrder';
import { db } from '../db';
import { getRequestOrganizationId } from '../tenantContext';
import { canonicalOrderOperations, CanonicalOrderOperationError } from '../services/orders/canonicalOrderOperations';
import { invoiceOwnershipReview, resolveInvoiceOwnershipReview, BillingOwnershipReviewError, getBillingOwnershipReview, requireBillingOwnershipReviewer } from '../services/billingOwnershipReview.service';
import { staffActorFromRequest, staffOperationsFor, StaffOperationError, defineStaffRead, defineStaffProtected,type StaffOperationActor } from '../operations';
import { withOperationalEventScope } from '../services/operationalDependencyEvents';
import { orderCustomerTransferConfirmation, orderCustomerTransferTarget } from '@shared/orderCustomerTransfer';

const confirmation = z.object({ confirmed: z.literal(true), reason: z.string().trim().min(1).max(2000) });
const overrideSchema = confirmation.extend({ customerId: z.string().min(1).nullable(), contactId: z.string().min(1).nullable(),
  invoiceId: z.string().min(1), invoiceVersion: z.number().int().positive(), orderUpdatedAt: z.string().datetime() }).strict();

export function registerBillingOwnershipRoutes(app: Express, middleware: { isAuthenticated: any; tenantContext: any }) {
  const auth = [middleware.isAuthenticated, middleware.tenantContext];
  const operations = staffOperationsFor(app);
  operations.register(invoiceOwnershipReview);
  operations.register(resolveInvoiceOwnershipReview);
  const context = (req: any) => {
    const organizationId = getRequestOrganizationId(req);
    const actorUserId = req.user?.claims?.sub || req.user?.id;
    if (!organizationId || !actorUserId) throw Object.assign(new Error('Missing organization or user context.'), { statusCode: 401 });
    return { organizationId, actorUserId, actorOrgRole: String(req.actorOrgRole ?? req.orgRole ?? '') };
  };
  const failure = (res: any, error: any) => res.status(error instanceof z.ZodError ? 400 : error instanceof StaffOperationError ? error.status : error.statusCode || 409).json({ message: error.message, code: error.code });

  const orderTarget=z.object({orderId:z.string().min(1)}).strict();
  const targetInput=orderCustomerTransferTarget.extend(orderTarget.shape);
  const actorScope=(actor:StaffOperationActor)=>({organizationId:actor.organizationId,actorUserId:actor.userId,actorOrgRole:actor.organizationRole??''});
  const reviewer={available:(actor:StaffOperationActor)=>hasAdminOrOwnerOperationalRole(actor.organizationRole),authorize:(actor:StaffOperationActor)=>requireBillingOwnershipReviewer(actor.organizationRole)};
  const requirement=defineStaffRead({id:'orders.customerTransferRequirement',description:'Check whether a Customer change needs a reviewed Order transfer before editing the order.',input:targetInput,available:()=>true,authorize:()=>{},transports:[{method:'POST',path:'/api/orders/:id/customer-transfer/requirement'}],
    read:(actor,input)=>canonicalOrderOperations.checkCustomerChange({...actorScope(actor),...input})});
  const previewTransfer=defineStaffRead({...reviewer,id:'orders.previewCustomerTransfer',description:'Inspect blockers, affected invoices and the current review digest for the Order customer transfer.',input:targetInput,transports:[{method:'POST',path:'/api/orders/:id/customer-transfer/preview'}],
    read:(actor,input)=>canonicalOrderOperations.previewCustomerTransfer({...actorScope(actor),...input})});
  const applyTransfer=defineStaffProtected({...reviewer,id:'orders.transferCustomer',version:'1',description:'Confirm the exact Order customer transfer using its original review digest, reason and request UUID.',input:orderCustomerTransferConfirmation.extend(orderTarget.shape),transports:[{method:'POST',path:'/api/orders/:id/customer-transfer'}],choices:()=>({choiceReads:[requirement.id,previewTransfer.id]}),effects:['Transfer the Order, eligible quotes and current invoices while preserving commercial history','Retire old access and unsent deliveries, update pending follow-ups, and record the transfer receipt'],
    authorizeReceipt:async(actor,{orderId},tx)=>{const [row]=await(tx??db).select({id:orders.id}).from(orders).where(and(eq(orders.organizationId,actor.organizationId),eq(orders.id,orderId))).limit(1);if(!row)throw new StaffOperationError(404,'Order not found');},
    async preview(actor,input,tx){const preview=await canonicalOrderOperations.previewCustomerTransfer({...actorScope(actor),...input},tx);if(preview.review!==input.review)throw new StaffOperationError(409,'The Order or an associated record changed. Review the transfer again.');if(preview.blockers.length)throw new StaffOperationError(409,preview.blockers.map(b=>b.message).join(' '));return {summary:`Transfer Order ${preview.orderNumber} to ${preview.newCustomer.name}`,details:{...preview,orderId:input.orderId,reason:input.reason,requestId:input.requestId},revision:preview.review};},
    execute:(actor,input,tx)=>canonicalOrderOperations.transferCustomer({...actorScope(actor),...input},tx)});
  const orderReview=defineStaffRead({id:'orders.billingOwnershipReview', mcpRead: true,description:'Read the first unresolved ownership review among this order’s non-void invoices.',input:orderTarget,available:()=>true,authorize:()=>{},transports:[{method:'GET',path:'/api/orders/:id/billing-ownership-review'}],
    async read({organizationId},{orderId}){const linked=await db.select({id:invoices.id}).from(invoices).where(and(eq(invoices.organizationId,organizationId),eq(invoices.orderId,orderId),ne(invoices.status,'void')));const holds=await Promise.all(linked.map(i=>getBillingOwnershipReview(organizationId,i.id)));return {hold:holds.find(Boolean)??null};}});
  for(const op of [requirement,previewTransfer,applyTransfer,orderReview])operations.register(op);

  app.post('/api/orders/:id/customer-transfer/requirement', ...auth, async (req: any, res) => {
    try {
      const actor = context(req);
      const target = orderCustomerTransferTarget.parse(req.body);
      const data = await operations.read(requirement.id,staffActorFromRequest(req),{...target,orderId:req.params.id});
      return res.json({ success: true, data });
    } catch (error) {
      if (error instanceof StaffOperationError || error instanceof CanonicalOrderOperationError || error instanceof z.ZodError || (error as { statusCode?: number })?.statusCode === 401) return failure(res, error);
      console.error('[Order customer transfer] Requirement check failed', (error as { code?: string })?.code);
      return res.status(500).json({ message: 'Could not check whether this Customer change requires review. Try saving again.' });
    }
  });

  app.post('/api/orders/:id/customer-transfer/preview', ...auth, async (req: any, res) => {
    try {
      const actor = context(req);
      const target = orderCustomerTransferTarget.parse(req.body);
      requireBillingOwnershipReviewer(actor.actorOrgRole);
      const preview = await operations.read(previewTransfer.id,staffActorFromRequest(req),{...target,orderId:req.params.id});
      return res.json({ success: true, data: preview });
    } catch (error) {
      if (error instanceof BillingOwnershipReviewError || error instanceof z.ZodError || (error as { statusCode?: number })?.statusCode === 401) return failure(res, error);
      console.error('[Order customer transfer] Preview failed', (error as { code?: string })?.code);
      return res.status(500).json({ message: 'Could not review the Order transfer. Try again.' });
    }
  });
  app.post('/api/orders/:id/customer-transfer', ...auth, async (req: any, res) => {
    try {
      const actor = context(req);
      const confirmation = orderCustomerTransferConfirmation.parse(req.body);
      requireBillingOwnershipReviewer(actor.actorOrgRole);
      const result=await withOperationalEventScope(()=>db.transaction(tx=>operations.execute(applyTransfer.id,staffActorFromRequest(req),{...confirmation,orderId:req.params.id},tx)),{origin:'staff'});
      return res.json({ success: true, data: result });
    } catch (error) {
      if (error instanceof BillingOwnershipReviewError || error instanceof z.ZodError || (error as { statusCode?: number })?.statusCode === 401) return failure(res, error);
      console.error('[Order customer transfer] Transfer transaction failed', (error as { code?: string })?.code);
      return res.status(500).json({ message: 'Could not confirm the Order transfer. Retry the same request to verify the outcome.' });
    }
  });

  const overrideInput=overrideSchema.extend({orderId:z.string().min(1)});
  const build=(actor:StaffOperationActor,{orderId,customerId,contactId,...billingOwnershipOverride}:z.infer<typeof overrideInput>)=>({organizationId:actor.organizationId,actorUserId:actor.userId,actorOrgRole:actor.organizationRole,orderId,allowNonNew:true,changes:{customerId,contactId},billingOwnershipOverride,auditDescription:'Authorized billing ownership override; QuickBooks reconciliation required.'});
  const overrideOp=defineStaffProtected({id:'orders.overrideBillingOwnership',version:'1',description:'Explicitly reassign an eligible synchronized but unpaid invoice and open its accounting reconciliation hold.',input:overrideInput,available:actor=>hasAdminOrOwnerOperationalRole(actor.organizationRole),authorize:actor=>requireBillingOwnershipReviewer(actor.organizationRole),transports:[{method:'POST',path:'/api/orders/:id/billing-ownership-override'}],effects:['Change only the selected order and invoice owners; retain financial history','Revoke guest payment links and accounting approval, record the reason, and require accounting reconciliation; do not contact QuickBooks'],
    authorizeReceipt:async(actor,input,tx)=>{const [invoice]=await(tx??db).select({id:invoices.id}).from(invoices).innerJoin(orders,and(eq(orders.organizationId,invoices.organizationId),eq(orders.id,invoices.orderId))).where(and(eq(invoices.organizationId,actor.organizationId),eq(orders.id,input.orderId),eq(invoices.id,input.invoiceId))).limit(1);if(!invoice)throw new StaffOperationError(404,'Order and invoice not found');},
    async preview(actor,input,tx){class Inspected{constructor(readonly details:Record<string,unknown>){}}try{await canonicalOrderOperations.updateEditableHeader(build(actor,input),tx,facts=>{throw new Inspected(facts);});}catch(e){if(e instanceof CanonicalOrderOperationError||e instanceof BillingOwnershipReviewError)throw new StaffOperationError(e.code==='ORDER_STALE'?409:e.statusCode,e.message);if(!(e instanceof Inspected))throw e;return {summary:`Override billing ownership of invoice ${e.details.invoiceNumber}`,details:e.details,revision:createHash('sha256').update(JSON.stringify([input.orderUpdatedAt,e.details])).digest('hex')};}throw new StaffOperationError(409,'Billing ownership review unavailable');},
    async execute(actor,input,tx){return projectStaffOrder(await canonicalOrderOperations.updateEditableHeader(build(actor,input),tx));}});
  operations.register(overrideOp);
  app.post('/api/orders/:id/billing-ownership-override', ...auth, async (req: any, res) => {
    try {
      const actor = context(req);
      requireBillingOwnershipReviewer(actor.actorOrgRole);
      const fields=overrideSchema.parse(req.body),staff=staffActorFromRequest(req);
      const order=await withOperationalEventScope(()=>db.transaction(tx=>operations.execute(overrideOp.id,staff,{...fields,orderId:req.params.id},tx)),{origin:'staff'});
      return res.json({ success: true, data: order });
    } catch (error) { return failure(res, error); }
  });

  app.get('/api/invoices/:id/billing-ownership-review', ...auth, async (req: any, res) => {
    try {
      context(req);
      return res.json(await operations.read(invoiceOwnershipReview.id, staffActorFromRequest(req), { invoiceId: req.params.id }));
    } catch (error) { return failure(res, error); }
  });
    app.get('/api/orders/:id/billing-ownership-review', ...auth, async (req: any, res) => {
      try {
        context(req);return res.json(await operations.read(orderReview.id,staffActorFromRequest(req),{orderId:req.params.id}));
      } catch (error) { return failure(res, error); }
    });
  app.post('/api/invoices/:id/billing-ownership-review/resolve', ...auth, async (req: any, res) => {
    try {
      const actor = context(req);
      requireBillingOwnershipReviewer(actor.actorOrgRole);
      const body = confirmation.extend({ overrideId: z.string().min(1) }).strict().parse(req.body);
      await withOperationalEventScope(() => db.transaction(tx => operations.execute(resolveInvoiceOwnershipReview.id, staffActorFromRequest(req), { ...body, invoiceId: req.params.id }, tx)), { origin: 'staff' });
      return res.json({ success: true });
    } catch (error) { return failure(res, error); }
  });
}
