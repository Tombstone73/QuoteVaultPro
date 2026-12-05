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
import { staffActorFromRequest, staffOperationsFor, StaffOperationError, defineStaffProtected,type StaffOperationActor } from '../operations';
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

  app.post('/api/orders/:id/customer-transfer/requirement', ...auth, async (req: any, res) => {
    try {
      const actor = context(req);
      const target = orderCustomerTransferTarget.parse(req.body);
      const data = await canonicalOrderOperations.checkCustomerChange({ ...actor, ...target, orderId: req.params.id });
      return res.json({ success: true, data });
    } catch (error) {
      if (error instanceof CanonicalOrderOperationError || error instanceof z.ZodError || (error as { statusCode?: number })?.statusCode === 401) return failure(res, error);
      console.error('[Order customer transfer] Requirement check failed', (error as { code?: string })?.code);
      return res.status(500).json({ message: 'Could not check whether this Customer change requires review. Try saving again.' });
    }
  });

  app.post('/api/orders/:id/customer-transfer/preview', ...auth, async (req: any, res) => {
    try {
      const actor = context(req);
      const target = orderCustomerTransferTarget.parse(req.body);
      const preview = await canonicalOrderOperations.previewCustomerTransfer({ ...actor, ...target, orderId: req.params.id });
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
      const result = await canonicalOrderOperations.transferCustomer({ ...actor, ...confirmation, orderId: req.params.id });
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
        const actor = context(req);
        const linked = await db.select({ id: invoices.id }).from(invoices).where(and(eq(invoices.organizationId, actor.organizationId),
          eq(invoices.orderId, req.params.id), ne(invoices.status, 'void')));
        const holds = await Promise.all(linked.map(invoice => getBillingOwnershipReview(actor.organizationId, invoice.id)));
        const hold = holds.find(Boolean) ?? null;
        return res.json({ hold });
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
