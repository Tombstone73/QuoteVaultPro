/**
 * procurement.routes.ts
 *
 * Vendor and Purchase Order routes extracted from server/routes.ts.
 *
 * Routes:
 *   GET    /api/vendors
 *   GET    /api/vendors/:id
 *   POST   /api/vendors
 *   PATCH  /api/vendors/:id
 *   DELETE /api/vendors/:id
 *
 *   GET    /api/purchase-orders
 *   GET    /api/purchase-orders/:id
 *   POST   /api/purchase-orders
 *   PATCH  /api/purchase-orders/:id
 *   DELETE /api/purchase-orders/:id
 *   POST   /api/purchase-orders/:id/send
 *   POST   /api/purchase-orders/:id/receive
 *
 * Placement: server/routes/procurement.routes.ts
 * Registered by: server/routes.ts via registerProcurementRoutes
 */

import type { Express, Request, Response } from "express";
import { registerPurchaseOrderEmail, deliverQueuedPurchaseOrderEmail } from '../services/purchasing/purchaseOrderEmailDelivery';
import { registerPurchaseOrderOperations } from '../services/purchasing/purchaseOrderOperations';
import { staffActorFromRequest, StaffOperationError } from '../operations';
import { db } from '../db';
import { purchaseOrderPdfFilename } from "../lib/purchaseOrderPdf";
import { VendorCheckLayoutError } from "../lib/vendorCheckPdf";
import { registerPurchaseOrderPdfDelivery, renderNativePurchasePdf } from '../services/purchasing/purchaseOrderPdfDelivery';
import { readVendorDocumentOriginal } from '../services/purchasing/vendorDocumentService';
import { stageProcurementOriginal } from '../services/purchasing/vendorDocumentStage';
import { readCurrentDocumentOriginal } from '../services/purchasing/currentDocumentOriginal';
import { registerVendorDocumentOperation } from '../services/purchasing/vendorDocumentOperation';
import { parseVendorDocumentUpload } from '../services/purchasing/vendorDocumentUpload';
import { emailService } from "../emailService";
import { z } from "zod";
import { storage } from "../storage";
import { getRequestOrganizationId } from "../tenantContext";
import { registerVendorOperations } from '../services/purchasing/vendorOperations';
import { vendorProfile, purchaseOrderProfile } from '../services/purchasing/detailViews';

function getUserId(user: any): string | undefined {
  return user?.claims?.sub || user?.id;
}

function purchaseOrderActor(req: Request) {
  const user = req.user as { id?: string; email?: string; firstName?: string; lastName?: string } | undefined;
  const userId = getUserId(user);
  if (!userId) throw Object.assign(new Error('Sign in to manage purchase orders.'), { statusCode: 401 });
  return { userId, userName: [user?.firstName, user?.lastName].filter(Boolean).join(' ') || user?.email, ipAddress: req.ip, userAgent: req.get('user-agent') };
}

function purchaseOrderFailure(res: Response, error: unknown) {
  if (error instanceof StaffOperationError) return res.status(error.status).json({success:false,error:error.message});
  if (error instanceof z.ZodError) {
    const issue = error.issues[0];
    return res.status(400).json({ success: false, error: [issue?.path.join('.'), issue?.message].filter(Boolean).join(': ') });
  }
  const failure = error as { statusCode?: number; code?: string; message?: string } | null;
  if (failure?.statusCode) return res.status(failure.statusCode).json({ success: false, code: failure.code, error: failure.message });
  console.error('[PURCHASE ORDER]', error);
  return res.status(500).json({ success: false, error: 'The purchase order operation could not be confirmed. Reload its saved state before retrying.' });
}

export function registerProcurementRoutes(
  app: Express,
  middleware: {
    isAuthenticated: any;
    tenantContext: any;
    isAdminOrOwner: any;
  },
  sendEmail = emailService.sendEmail.bind(emailService),
): void {
  const { isAuthenticated, tenantContext, isAdminOrOwner } = middleware;
  const operations = registerPurchaseOrderOperations(app);
  const checkPreview=registerPurchaseOrderPdfDelivery(operations);
  registerVendorOperations(operations);
  operations.register(vendorProfile);
  operations.register(purchaseOrderProfile);
  registerPurchaseOrderEmail(operations);
  registerVendorDocumentOperation(operations,readCurrentDocumentOriginal);
  const save = (action: string, req: Request, input: unknown) => {
    const actor = {...staffActorFromRequest(req), ...purchaseOrderActor(req)};
    return db.transaction(tx => operations.execute(action, actor, input, tx));
  };
  const summaryPage = (operation:string, req:Request) => {
    const {view: _view,page,limit,isActive,...filters}=req.query;
    return operations.read(operation,staffActorFromRequest(req),{...filters,...(page!==undefined && {page:Number(page)}),
      ...(limit!==undefined && {limit:Number(limit)}),...(isActive!==undefined && {isActive:isActive==='true' ? true : isActive==='false' ? false : isActive})});
  };

  // =============================
  // Vendor Routes
  // =============================
  app.get('/api/vendors', isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ error: 'Missing organization context' });
      const { search, isActive, page, pageSize } = req.query;
      if (req.query.view==='summary') return res.json({success:true,data:await summaryPage('vendors.search',req)});
      const vendors = await operations.read('vendors.list',staffActorFromRequest(req),{
        search: typeof search === 'string' ? search : undefined,
        isActive: typeof isActive === 'string' ? isActive === 'true' : undefined,
        page: page ? Number(page) : undefined,
        pageSize: pageSize ? Number(pageSize) : undefined,
      });
      res.json({ success: true, data: vendors });
    } catch (error) {
      console.error('[VENDORS LIST] Error:', error);
      if (error instanceof StaffOperationError) return purchaseOrderFailure(res,error);
      res.status(500).json({ error: 'Failed to fetch vendors' });
    }
  });

  app.get('/api/vendors/:id', isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ error: 'Missing organization context' });
      const actor = staffActorFromRequest(req);
      const vendor = req.query.view === 'profile' ? await operations.read(vendorProfile.id, actor, { id: req.params.id })
        : await operations.read('vendors.detail', actor, { vendorId: req.params.id });
      if (!vendor) return res.status(404).json({ error: 'Vendor not found' });
      res.json({ success: true, data: vendor });
    } catch (error) {
      console.error('[VENDOR GET] Error:', error);
      res.status(500).json({ error: 'Failed to fetch vendor' });
    }
  });

  app.post('/api/vendors', isAuthenticated, tenantContext, isAdminOrOwner, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ error: 'Missing organization context' });
      const created = await save('vendors.create',req,{body:req.body});
      res.json({ success: true, data: created });
    } catch (error: any) {
      if (error.name === 'ZodError') {
        return res.status(400).json({ error: 'Invalid vendor data', details: error.errors });
      }
      console.error('[VENDOR CREATE] Error:', error);
      if (error instanceof StaffOperationError || error.statusCode) return purchaseOrderFailure(res,error);
      res.status(500).json({ error: 'Failed to create vendor' });
    }
  });

  app.patch('/api/vendors/:id', isAuthenticated, tenantContext, isAdminOrOwner, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ error: 'Missing organization context' });
      const updated = await save('vendors.edit',req,{vendorId:req.params.id,body:req.body});
      res.json({ success: true, data: updated });
    } catch (error: any) {
      if (error.name === 'ZodError') {
        return res.status(400).json({ error: 'Invalid vendor update data', details: error.errors });
      }
      console.error('[VENDOR UPDATE] Error:', error);
      if (error instanceof StaffOperationError || error.statusCode) return purchaseOrderFailure(res,error);
      res.status(500).json({ error: 'Failed to update vendor' });
    }
  });

  app.delete('/api/vendors/:id', isAuthenticated, tenantContext, isAdminOrOwner, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ error: 'Missing organization context' });
      await save('vendors.delete',req,{vendorId:req.params.id});
      res.json({ success: true });
    } catch (error) {
      console.error('[VENDOR DELETE] Error:', error);
      if (error instanceof StaffOperationError || (error as any)?.statusCode) return purchaseOrderFailure(res,error);
      res.status(500).json({ error: 'Failed to delete vendor' });
    }
  });

  // =============================
  // Purchase Order Routes
  // =============================
  app.get('/api/purchase-orders', isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ error: 'Missing organization context' });
      const { vendorId, status, search, startDate, endDate } = req.query;
      if (req.query.view==='summary') return res.json({success:true,data:await summaryPage('purchase_orders.search',req)});
      const pos = await operations.read('purchase_orders.list',staffActorFromRequest(req),{
        vendorId: typeof vendorId === 'string' ? vendorId : undefined,
        status: typeof status === 'string' ? status : undefined,
        search: typeof search === 'string' ? search : undefined,
        startDate: typeof startDate === 'string' ? startDate : undefined,
        endDate: typeof endDate === 'string' ? endDate : undefined,
      });
      res.json({ success: true, data: pos });
    } catch (error) {
      console.error('[PO LIST] Error:', error);
      if (error instanceof StaffOperationError) return purchaseOrderFailure(res,error);
      res.status(500).json({ error: 'Failed to fetch purchase orders' });
    }
  });

  app.get('/api/purchase-orders/related-orders/search', isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ success: false, error: 'Missing organization context' });
      const query = typeof req.query.q === 'string' ? req.query.q : "";
      const limit = req.query.limit ? Number(req.query.limit) : 10;
      const recent = req.query.recent === 'true';
      const results = await operations.read('purchase_orders.related_orders',staffActorFromRequest(req),{query,limit,recent});
      res.json({ success: true, data: results });
    } catch (error) {
      console.error('[PO RELATED ORDER SEARCH] Error:', error);
      res.status(500).json({ success: false, error: 'Failed to search related jobs/orders' });
    }
  });

  app.get('/api/purchase-orders/material-options',isAuthenticated,tenantContext,async(req,res)=>{
    try { const {search,limit,page}=req.query;res.json({success:true,data:await operations.read('purchase_orders.material_options',staffActorFromRequest(req),{search,limit:limit===undefined?undefined:Number(limit),page:page===undefined?undefined:Number(page)})}); }
    catch(error){purchaseOrderFailure(res,error);}
  });
  app.get('/api/purchase-orders/:id', isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ error: 'Missing organization context' });
      const actor = staffActorFromRequest(req);
      const po = req.query.view === 'profile' ? await operations.read(purchaseOrderProfile.id, actor, { id: req.params.id })
        : await operations.read('purchase_orders.detail', actor, { purchaseOrderId: req.params.id });
      if (!po) return res.status(404).json({ error: 'Purchase order not found' });
      res.json({ success: true, data: po });
    } catch (error) {
      console.error('[PO GET] Error:', error);
      res.status(500).json({ error: 'Failed to fetch purchase order' });
    }
  });

  // New editors use distinct write URLs so a frontend-first rollout cannot
  // send versioned edits to an older backend that replaces every PO line.
  app.post(['/api/purchase-orders', '/api/purchase-orders/workflow'], isAuthenticated, tenantContext, isAdminOrOwner, async (req, res) => {
    try {
      const created = await save('purchase_orders.create',req,{body:req.body});
      res.json({ success: true, data: created });
    } catch (error) {
      purchaseOrderFailure(res, error);
    }
  });

  app.post('/api/purchase-orders/vendor-documents/stage',isAuthenticated,tenantContext,isAdminOrOwner,async(req,res)=>{
    try {
      const actor=staffActorFromRequest(req);
      const {original}=await parseVendorDocumentUpload(req,true);
      res.set('Cache-Control','private, no-store').json({success:true,data:await stageProcurementOriginal(actor,original)});
    } catch(error) {purchaseOrderFailure(res,error);}
  });
  app.post(['/api/purchase-orders/vendor-documents','/api/purchase-orders/vendor-documents/separate'], isAuthenticated, tenantContext, isAdminOrOwner, async (req, res) => {
    try {
      const actor=staffActorFromRequest(req);
      const upload=req.is('multipart/form-data') ? await parseVendorDocumentUpload(req) : null;
      const data=await db.transaction(async tx=>{
        const op=req.path.endsWith('/separate')?'purchase_orders.separate_vendor_draft':'purchase_orders.apply_vendor_document';
        const human={humanChallenge:req.get('x-purchase-confirmation')};
        if (!upload) return operations.execute(op,actor,req.body,tx,human);
        const {original,...review}=upload;
        const {sourceId}=await stageProcurementOriginal(actor,original,tx);
        return operations.execute(op,actor,{sourceId,...JSON.parse(JSON.stringify(review))},tx,human);
      });
      res.json({success:true,data});
    } catch (error) { purchaseOrderFailure(res, error); }
  });

  app.get('/api/purchase-orders/:id/vendor-documents', isAuthenticated, tenantContext, isAdminOrOwner, async (req, res) => {
    try {
      res.json({success: true, data: await operations.read('purchase_orders.vendor_documents',staffActorFromRequest(req),{purchaseOrderId:req.params.id})});
    } catch (error) { purchaseOrderFailure(res, error); }
  });

  app.get('/api/purchase-orders/:id/vendor-documents/:documentId/original', isAuthenticated, tenantContext, isAdminOrOwner, async (req, res) => {
    try {
      await operations.read('purchase_orders.document_original',staffActorFromRequest(req),{purchaseOrderId:req.params.id,documentId:req.params.documentId});
      const row = await readVendorDocumentOriginal(getRequestOrganizationId(req)!, req.params.id, req.params.documentId);
      if (!row) { res.sendStatus(404); return; }
      res.set({'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff'}).attachment(row.fileName).type('application/octet-stream').send(row.originalBytes);
    } catch (error) { purchaseOrderFailure(res, error); }
  });

  app.patch(['/api/purchase-orders/:id', '/api/purchase-orders/:id/workflow'], isAuthenticated, tenantContext, isAdminOrOwner, async (req, res) => {
    try {
      const updated = await save('purchase_orders.edit',req,{purchaseOrderId:req.params.id, body:req.body});
      res.json({ success: true, data: updated });
    } catch (error) {
      purchaseOrderFailure(res, error);
    }
  });

  app.delete('/api/purchase-orders/:id', isAuthenticated, tenantContext, isAdminOrOwner, async (req, res) => {
    try {
      await save('purchase_orders.delete',req,{purchaseOrderId:req.params.id});
      res.json({ success: true });
    } catch (error) {
      purchaseOrderFailure(res, error);
    }
  });

  // The established /send action issues the agreement. Vendor email is a separate action.
  app.post(['/api/purchase-orders/:id/send', '/api/purchase-orders/:id/issue'], isAuthenticated, tenantContext, isAdminOrOwner, async (req, res) => {
    try {
      const updated = await save('purchase_orders.issue',req,{purchaseOrderId:req.params.id, body:req.body});
      res.json({ success: true, data: updated });
    } catch (error) {
      purchaseOrderFailure(res, error);
    }
  });

  app.post(['/api/purchase-orders/:id/receive', '/api/purchase-orders/:id/receipts'], isAuthenticated, tenantContext, isAdminOrOwner, async (req, res) => {
    try {
      const updated = await save('purchase_orders.receive',req,{purchaseOrderId:req.params.id, body:req.body});
      res.json({ success: true, data: updated });
    } catch (error) {
      purchaseOrderFailure(res, error);
    }
  });

  app.patch('/api/purchase-orders/:id/receipts/:receiptEventId/date', isAuthenticated, tenantContext, isAdminOrOwner, async (req, res) => {
    try {
      const updated = await save('purchase_orders.correct_receipt_date',req,
        {purchaseOrderId:req.params.id,receiptEventId:req.params.receiptEventId,body:req.body});
      res.json({success:true,data:updated});
    } catch (error) {
      purchaseOrderFailure(res,error);
    }
  });

  app.get('/api/purchase-orders/:id/payments', isAuthenticated, tenantContext, async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    try {
      const data = await operations.read('purchase_orders.payments',staffActorFromRequest(req),{purchaseOrderId:req.params.id});
      res.json({ success: true, data });
    } catch (error) {
      purchaseOrderFailure(res, error);
    }
  });

  app.post('/api/purchase-orders/:id/payments', isAuthenticated, tenantContext, isAdminOrOwner, async (req, res) => {
    try {
      const data = await save('purchase_orders.record_payment',req,{purchaseOrderId:req.params.id, body:req.body});
      res.json({ success: true, data });
    } catch (error) {
      purchaseOrderFailure(res, error);
    }
  });

  app.post('/api/purchase-orders/:id/payments/:paymentId/void', isAuthenticated, tenantContext, isAdminOrOwner, async (req, res) => {
    try {
      const data = await save('purchase_orders.void_payment',req,{purchaseOrderId:req.params.id,paymentId:req.params.paymentId,body:req.body});
      res.json({ success: true, data });
    } catch (error) {
      purchaseOrderFailure(res, error);
    }
  });

  app.post('/api/purchase-orders/:id/actual-costs', isAuthenticated, tenantContext, isAdminOrOwner, async (req, res) => {
    try {
      const updated = await save('purchase_orders.actual_cost',req,{purchaseOrderId:req.params.id, body:req.body});
      res.json({ success: true, data: updated });
    } catch (error) {
      purchaseOrderFailure(res, error);
    }
  });

  app.post('/api/purchase-orders/:id/archive-current', isAuthenticated, tenantContext, isAdminOrOwner, async (req, res) => {
    try {
      const updated = await save('purchase_orders.archive',req,{purchaseOrderId:req.params.id, body:req.body});
      res.json({ success: true, data: updated });
    } catch (error) {
      purchaseOrderFailure(res, error);
    }
  });

  app.post('/api/purchase-orders/:id/acknowledge', isAuthenticated, tenantContext, isAdminOrOwner, async (req, res) => {
    try {
      await save('purchase_orders.acknowledge',req,{purchaseOrderId:req.params.id, body:req.body});
      res.json({ success: true });
    } catch (error) {
      purchaseOrderFailure(res, error);
    }
  });

  app.post('/api/purchase-orders/:id/check-pdf', isAuthenticated, tenantContext, isAdminOrOwner, async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    try {
      const result=await operations.read('purchase_orders.check_pdf',staffActorFromRequest(req),{purchaseOrderId:req.params.id,body:req.body});
      const pdf=await renderNativePurchasePdf(result);
      res.set({ 'Content-Type': 'application/pdf', 'Content-Disposition': 'inline; filename="' + pdf.filename + '"' }).send(pdf.bytes);
    } catch (error) {
      if (error instanceof VendorCheckLayoutError) return res.status(422).json({ error: error.message });
      return purchaseOrderFailure(res, error);
    }
  });

  app.get('/api/purchase-orders/:id/check-pdf/:previewId',isAuthenticated,tenantContext,isAdminOrOwner,async(req,res)=>{
    res.set('Cache-Control','private, no-store');
    try {const pdf=await checkPreview(staffActorFromRequest(req),req.params.id,req.params.previewId);
      res.set({'Content-Type':'application/pdf','Content-Disposition':'inline; filename="'+pdf.filename+'"'}).send(pdf.bytes);
    }catch(error){purchaseOrderFailure(res,error);}
  });

  app.get('/api/purchase-orders/:id/pdf', isAuthenticated, tenantContext, async (req, res) => {
    try {
      const result=await operations.read('purchase_orders.pdf',staffActorFromRequest(req),{purchaseOrderId:req.params.id});
      const saved=await renderNativePurchasePdf(result);
      const disposition = req.query.download === '1' ? 'attachment' : 'inline';
      res.set({
        'Content-Type': 'application/pdf',
        'Content-Disposition': disposition + '; filename="' + saved.filename + '"',
        'Cache-Control': 'private, no-store',
      }).send(saved.bytes);
    } catch (error) {
      purchaseOrderFailure(res, error);
    }
  });

  app.get('/api/purchase-orders/:id/revisions/:revision/pdf', isAuthenticated, tenantContext, async (req, res) => {
    try {
      const revision = z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().safe()).parse(req.params.revision);
      await operations.read('purchase_orders.revision_pdf',staffActorFromRequest(req),{purchaseOrderId:req.params.id,revision});
      const saved = await storage.getPurchaseOrderRevision(getRequestOrganizationId(req)!, req.params.id, revision);
      res.set({
        'Content-Type': 'application/pdf',
        'Content-Disposition': 'inline; filename="' + purchaseOrderPdfFilename(saved.po.poNumber, revision) + '"',
        'Cache-Control': 'private, no-store',
      }).send(saved.revision.pdfBytes);
    } catch (error) {
      purchaseOrderFailure(res, error);
    }
  });

  app.post('/api/purchase-orders/:id/email', isAuthenticated, tenantContext, isAdminOrOwner, async (req, res) => {
    try {
      const queued=await save('purchase_orders.email',req,{purchaseOrderId:req.params.id,requestKey:req.get('Idempotency-Key'),body:req.body}) as {jobId?:string;providerMessageId?:string};
      const result=queued.jobId ? await deliverQueuedPurchaseOrderEmail(queued.jobId,sendEmail) : queued;
      if(!result) return res.status(409).json({error:'Already claimed for delivery. Check the timeline.'});
      res.json({success:true,data:result});
    } catch (error) {
      purchaseOrderFailure(res, error);
    }
  });
}
