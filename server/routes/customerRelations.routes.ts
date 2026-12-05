/**
 * customerRelations.routes.ts
 *
 * Customer Contacts, Customer Notes, and Customer Credit Transactions routes
 * extracted from server/routes.ts.
 *
 * Routes:
 *   GET    /api/customers/:customerId/contacts
 *   GET    /api/contacts
 *   GET    /api/contacts/:id
 *   POST   /api/customers/:customerId/contacts
 *   POST   /api/customers/:customerId/contacts/:contactId/link
 *   POST   /api/customer-contacts/:id/set-primary
 *   PATCH  /api/customer-contacts/:id
 *   DELETE /api/customer-contacts/:id
 *
 *   GET    /api/customers/:customerId/notes
 *   POST   /api/customers/:customerId/notes
 *   PATCH  /api/customer-notes/:id
 *   DELETE /api/customer-notes/:id
 *
 *   GET    /api/customers/:customerId/credit-transactions
 *   POST   /api/customers/:customerId/credit-transactions
 *   PATCH  /api/customer-credit-transactions/:id
 *   POST   /api/customers/:customerId/apply-credit
 *
 * Placement: server/routes/customerRelations.routes.ts
 * Registered by: server/routes.ts via registerCustomerRelationsRoutes
 */

import type { Express } from "express";
import { z } from "zod";
import { fromZodError } from "zod-validation-error";
import { eq, desc, and, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { db } from "../db";
import { auditLogs, orders, quotes, invoices, payments, customerCreditTransactions, customerAccountCredits, customerAccountCreditApplications, customers, customerContacts } from "@shared/schema";
import { resolveDocumentDisplayNumber } from "@shared/documentNumbering";
import {
  insertCustomerContactSchema,
  updateCustomerContactSchema,
  insertCustomerNoteSchema,
  updateCustomerNoteSchema,
  insertCustomerCreditTransactionSchema,
  updateCustomerCreditTransactionSchema,
} from "@shared/schema";
import { storage } from "../storage";
import { staffOperationsFor, staffActorFromRequest, StaffOperationError, defineStaffRead } from '../operations';
import { issue,record,issueFunds,recordFunds,reverseLot,reverseAllocation } from '../operations/customerFunds';
import { createContact, basicContactCreate, linkContact, setPrimaryContact, legacyPrimary, unlinkContact, relationshipStatus, addNote, editNote, addLedger, editLedger, adjustBalance } from '../operations/customerMaintenance';
import { customerContactsList, customerAccountCredit, contactProfile, contactFields, contactArchive, contactDetail, contactsDirectory, customerCreditHistory, customerNotesList, customerNoteDelete } from '../operations/customers';
import { getRequestOrganizationId } from "../tenantContext";
import { PORTAL_ROLES } from "@shared/portalPermissions";
import { hasAdminOrOwnerOperationalRole } from "@shared/roleAccess";
import { readPaymentReceiptHistory } from "../services/paymentReceiptHistoryService";
import type { PaymentReceipt } from "@shared/paymentReceiptHistory";
import { canonicalInvoiceCustomerId } from "../services/invoiceCustomerProjection";
import { approvedImportedArSql, importedHistoricalInvoiceSql } from "../lib/historicalArAuthoritySql";
import {
  CanonicalCustomerContactError,
  canonicalCustomerContactOperations,
} from "../services/customers/canonicalCustomerContactOperations";
import {
  safeIso as stmtSafeIso,
  normaliseDateTo,
  orderEffectiveDate,
  isOpenOrder,
  isCompletedOrder,
  filterOrderByStatus,
  filterOrderByDate,
  filterOrderBySearch,
  filterInvoiceBySearch,
  filterQuoteBySearch,
  buildStatementSummary,
} from "../lib/customerStatementHelpers";
import { getCustomerAccountCreditSummary, issueCustomerCredit, recordCustomerAdvance, reverseCustomerCredit, reverseCustomerCreditApplication } from "../services/billing/customerAccountCreditOperations";

const customerSafeInvoiceBalanceSql = sql<string>`case
  when ${importedHistoricalInvoiceSql} then case when ${approvedImportedArSql}
    then (${invoices.historicalArSourceBalanceCents}::numeric / 100)::text else '0' end
  else coalesce(${invoices.balanceDue}, '0')::text end`;

const linkExistingContactSchema = z.object({
  setPrimary: z.boolean().optional().default(false),
  confirmMove: z.boolean().optional().default(false),
});

const createCustomerContactRequestSchema = insertCustomerContactSchema.extend({
  isBilling: z.boolean().optional(),
  portalAccessRole: z.enum(PORTAL_ROLES).optional(),
});

const updateCustomerContactRequestSchema = updateCustomerContactSchema.extend({
  relationshipCustomerId: z.string().trim().min(1).optional(),
  isBilling: z.boolean().optional(),
});

function customerLinkContext(customer: { id: string; companyName?: string | null } | null | undefined) {
  if (!customer) return null;
  return {
    id: customer.id,
    companyName: customer.companyName || "Unknown company",
  };
}

export function contactLinkRequiresMoveConfirmation(contactCustomerId: string | null | undefined, targetCustomerId: string) {
  return Boolean(contactCustomerId && contactCustomerId !== targetCustomerId);
}

function getUserId(user: any): string | undefined {
  return user?.claims?.sub || user?.id;
}

function jsonError(res: any, status: number, message: string) {
  return res.status(status).json({ success: false, message });
}

export function registerCustomerRelationsRoutes(
  app: Express,
  middleware: {
    isAuthenticated: any;
    tenantContext: any;
    isAdmin: any;
  },
): void {
  const { isAuthenticated, tenantContext, isAdmin } = middleware;
  const operations = staffOperationsFor(app);
  for(const op of [legacyPrimary,addLedger,editLedger,adjustBalance,issue,record,reverseLot,reverseAllocation]) operations.register(op);
  for (const operation of [customerContactsList, customerAccountCredit, contactProfile, contactArchive, contactDetail, contactsDirectory, customerCreditHistory, customerNotesList, customerNoteDelete, createContact, linkContact, setPrimaryContact, unlinkContact, relationshipStatus, addNote, editNote]) operations.register(operation);
  const accountCreditInput = z.object({ amountCents: z.coerce.number().int().positive(), receivedMethod: z.string().max(50).optional(), receivedAt: z.string().optional(), reference: z.string().max(255).optional(), reason: z.string().max(100).optional(), notes: z.string().max(5000).optional(), sourceInvoiceId: z.string().optional().nullable() });

  app.get("/api/customers/:customerId/account-credit", isAuthenticated, tenantContext, async (req: any, res) => {
    try { const organizationId = getRequestOrganizationId(req); if (!organizationId) return jsonError(res, 500, "Missing organization context"); return res.json(await operations.read(customerAccountCredit.id, staffActorFromRequest(req), { customerId: req.params.customerId })); }
    catch (error: any) { return res.status(error?.statusCode || error?.status || 500).json({ message: error?.message || "Unable to load customer account credit.", code: error?.code }); }
  });
  app.post("/api/customers/:customerId/account-credit/advance", isAuthenticated, tenantContext, isAdmin, async (req: any, res) => {
    try { const organizationId = getRequestOrganizationId(req); const actorUserId = getUserId(req.user); if (!organizationId || !actorUserId) return jsonError(res, 401, "Missing organization or user context"); const body = accountCreditInput.parse(req.body || {}); const receivedAt = body.receivedAt ? new Date(body.receivedAt) : new Date(); if (Number.isNaN(receivedAt.getTime())) return jsonError(res, 400, "Invalid received date"); const key = String(req.headers['idempotency-key'] || '').trim(); if (!key) return res.status(400).json({ message: "Idempotency-Key header is required", code: "IDEMPOTENCY_KEY_REQUIRED" }); return res.json(await db.transaction(tx=>recordFunds(staffActorFromRequest(req),{customerId:req.params.customerId,amountCents:body.amountCents,receivedMethod:body.receivedMethod,receivedAt:receivedAt.toISOString(),reference:body.reference,notes:body.notes},tx,`ui:${key}`))); }
    catch (error: any) { return res.status(error?.statusCode || (error instanceof z.ZodError ? 400 : 500)).json({ message: error?.message || "Unable to record customer funds.", code: error?.code }); }
  });
  app.post("/api/customers/:customerId/account-credit/issue", isAuthenticated, tenantContext, isAdmin, async (req: any, res) => {
    try { const organizationId = getRequestOrganizationId(req); const actorUserId = getUserId(req.user); if (!organizationId || !actorUserId) return jsonError(res, 401, "Missing organization or user context"); const body = accountCreditInput.extend({ reason: z.string().min(1).max(100) }).parse(req.body || {}); const key = String(req.headers['idempotency-key'] || '').trim(); if (!key) return res.status(400).json({ message: "Idempotency-Key header is required", code: "IDEMPOTENCY_KEY_REQUIRED" }); return res.json(await db.transaction(tx=>issueFunds(staffActorFromRequest(req),{customerId:req.params.customerId,amountCents:body.amountCents,reason:body.reason,notes:body.notes,reference:body.reference,sourceInvoiceId:body.sourceInvoiceId},tx,`ui:${key}`))); }
    catch (error: any) { return res.status(error?.statusCode || (error instanceof z.ZodError ? 400 : 500)).json({ message: error?.message || "Unable to issue customer credit.", code: error?.code }); }
  });
  app.post("/api/customers/:customerId/account-credit/:creditId/reverse", isAuthenticated, tenantContext, isAdmin, async (req: any, res) => {
    try { const organizationId = getRequestOrganizationId(req); const actorUserId = getUserId(req.user); if (!organizationId || !actorUserId) return jsonError(res, 401, "Missing organization or user context"); const body = z.object({ reason: z.string().min(1).max(5000) }).parse(req.body || {}); return res.json(await reverseCustomerCredit({ organizationId, customerId: req.params.customerId, creditId: req.params.creditId, actorUserId, reason: body.reason })); }
    catch (error: any) { return res.status(error?.statusCode || (error instanceof z.ZodError ? 400 : 500)).json({ message: error?.message || "Unable to reverse customer credit.", code: error?.code }); }
  });
  app.post("/api/customers/:customerId/account-credit-applications/:applicationId/reverse", isAuthenticated, tenantContext, isAdmin, async (req: any, res) => {
    try { const organizationId = getRequestOrganizationId(req); const actorUserId = getUserId(req.user); if (!organizationId || !actorUserId) return jsonError(res, 401, "Missing organization or user context"); const body = z.object({ reason: z.string().min(1).max(5000) }).parse(req.body || {}); return res.json(await reverseCustomerCreditApplication({ organizationId, customerId: req.params.customerId, applicationId: req.params.applicationId, actorUserId, reason: body.reason })); }
    catch (error: any) { return res.status(error?.statusCode || (error instanceof z.ZodError ? 400 : 500)).json({ message: error?.message || "Unable to reverse credit application.", code: error?.code }); }
  });

  // ============================================================
  // CUSTOMER CONTACTS
  // ============================================================

  app.get("/api/customers/:customerId/contacts", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return jsonError(res, 500, "Missing organization context");
      res.json(await operations.read(customerContactsList.id, staffActorFromRequest(req), { customerId: req.params.customerId }));
    } catch (error) {
      if (error instanceof StaffOperationError) return jsonError(res, error.status, error.message);
      console.error("Error fetching customer contacts:", error);
      jsonError(res, 500, "Failed to fetch customer contacts");
    }
  });

  // Global contacts list with search and pagination
  app.get("/api/contacts", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return jsonError(res, 500, "Missing organization context");
      const search = req.query.search as string | undefined;
      const page = req.query.page ? parseInt(req.query.page as string) : 1;
      const pageSize = Math.min(200, req.query.pageSize ? parseInt(req.query.pageSize as string) : 50);
      const sortBy = req.query.sortBy as string | undefined;
      const sortDir = req.query.sortDir as string | undefined;
      const filter = req.query.filter as string | undefined;
      const customerId = typeof req.query.customerId === "string" && req.query.customerId.trim()
        ? req.query.customerId.trim()
        : undefined;

      res.json(await operations.read(contactsDirectory.id, staffActorFromRequest(req), { search, page, pageSize, sortBy, sortDir, filter, customerId }));
    } catch (error) {
      if (error instanceof StaffOperationError) return jsonError(res, error.status, error.message);
      console.error("Error fetching contacts:", error);
      jsonError(res, 500, "Failed to fetch contacts");
    }
  });

  // Contact detail with relations
  app.get("/api/contacts/:id", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return jsonError(res, 500, "Missing organization context");
      res.json(await operations.read(contactDetail.id, staffActorFromRequest(req), { contactId: req.params.id }));
    } catch (error) {
      if (error instanceof StaffOperationError) return jsonError(res, error.status, error.message);
      console.error("Error fetching contact detail:", error);
      jsonError(res, 500, "Failed to fetch contact detail");
    }
  });

  app.post("/api/customers/:customerId/contacts", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return jsonError(res, 500, "Missing organization context");
      const contactData = createCustomerContactRequestSchema.parse({
        ...req.body,
        organizationId,
        customerId: req.params.customerId,
      });
      const { organizationId: _ignoredOrganizationId, customerId, isBilling, portalAccessRole, ...contactFields } = contactData;
      if (!customerId) return jsonError(res, 400, "Customer is required");
      if (portalAccessRole && !hasAdminOrOwnerOperationalRole(String(req.actorOrgRole ?? req.orgRole ?? ""))) {
        return jsonError(res, 403, "Organization Owner or Admin permission is required to select a portal role.");
      }
      const actorUserId = getUserId(req.user);
      if (!actorUserId) return jsonError(res, 401, "Authenticated user is required");
      const basic = basicContactCreate.safeParse({ customerId, contact: contactFields, isBilling, portalAccessRole });
      const contact = basic.success ? await db.transaction(tx => operations.execute(createContact.id, staffActorFromRequest(req), basic.data, tx)) : await canonicalCustomerContactOperations.createContact({
        organizationId,
        actorUserId,
        customerId,
        contact: contactFields,
        isBilling,
        portalAccessRole,
      });
      res.json(contact);
    } catch (error) {
      if (error instanceof z.ZodError) {
        return jsonError(res, 400, fromZodError(error).message);
      }
      if (error instanceof Error && error.message === "Customer not found") {
        return jsonError(res, 404, error.message);
      }
      if (error instanceof CanonicalCustomerContactError) return jsonError(res, error.statusCode, error.message);
      console.error("Error creating customer contact:", error);
      jsonError(res, 500, "Failed to create customer contact");
    }
  });

  app.post("/api/contacts", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return jsonError(res, 500, "Missing organization context");
      const contactData = createCustomerContactRequestSchema.parse({
        ...req.body,
        organizationId,
        customerId: req.body?.customerId ?? null,
        isPrimary: false,
      });
      const { organizationId: _ignoredOrganizationId, customerId, isBilling: _isBilling, portalAccessRole, ...contactFields } = contactData;
      if (portalAccessRole && !customerId) return jsonError(res, 400, "Select a company before selecting a portal role.");
      if (portalAccessRole && !hasAdminOrOwnerOperationalRole(String(req.actorOrgRole ?? req.orgRole ?? ""))) {
        return jsonError(res, 403, "Organization Owner or Admin permission is required to select a portal role.");
      }
      const actorUserId = getUserId(req.user);
      if (!actorUserId) return jsonError(res, 401, "Authenticated user is required");
      const basic = basicContactCreate.safeParse({ customerId, contact: contactFields, portalAccessRole });
      const contact = basic.success ? await db.transaction(tx => operations.execute(createContact.id, staffActorFromRequest(req), basic.data, tx)) : await canonicalCustomerContactOperations.createContact({
        organizationId,
        actorUserId,
        customerId,
        contact: contactFields,
        portalAccessRole,
      });
      res.json(contact);
    } catch (error) {
      if (error instanceof z.ZodError) {
        return jsonError(res, 400, fromZodError(error).message);
      }
      if (error instanceof Error && error.message === "Customer not found") {
        return jsonError(res, 404, error.message);
      }
      if (error instanceof CanonicalCustomerContactError) return jsonError(res, error.statusCode, error.message);
      console.error("Error creating contact:", error);
      jsonError(res, 500, "Failed to create contact");
    }
  });

  app.post("/api/customers/:customerId/contacts/:contactId/link", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return jsonError(res, 500, "Missing organization context");

      const customerId = String(req.params.customerId || "").trim();
      const contactId = String(req.params.contactId || "").trim();
      const { setPrimary } = linkExistingContactSchema.parse(req.body || {});

      const targetCustomer = await storage.getCustomerById(organizationId, customerId);
      if (!targetCustomer) return jsonError(res, 404, "Customer not found");

      const existingContact = await storage.getContactWithRelations(contactId, organizationId);
      if (!existingContact) return jsonError(res, 404, "Contact not found");

      const fromCustomer = customerLinkContext(existingContact.customer);
      const toCustomer = customerLinkContext(targetCustomer);

      const linkedContact = await db.transaction(tx=>operations.execute(linkContact.id,staffActorFromRequest(req),{customerId,contactId,setPrimary},tx));

      res.json({
        contact: linkedContact,
        fromCustomer,
        toCustomer,
        moved: false,
        requiresMoveConfirmation: false,
        setPrimary,
      });
    } catch (error) {
      if (error instanceof z.ZodError) {
        return jsonError(res, 400, fromZodError(error).message);
      }
      if (error instanceof Error && (error.message === "Customer contact not found" || error.message === "Customer not found")) {
        return jsonError(res, 404, error.message);
      }
      console.error("Error linking customer contact:", error);
      if(error instanceof StaffOperationError)return jsonError(res,error.status,error.message);
      jsonError(res, 500, "Failed to link contact");
    }
  });

  app.delete("/api/customers/:customerId/contacts/:contactId", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return jsonError(res, 500, "Missing organization context");

      res.json(await db.transaction(tx => operations.execute(unlinkContact.id, staffActorFromRequest(req), req.params, tx)));
    } catch (error) {
      console.error("Error unlinking customer contact:", error);
      jsonError(res, 500, "Failed to unlink contact");
    }
  });

  app.post("/api/customers/:customerId/contacts/:contactId/status", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return jsonError(res, 500, "Missing organization context");
      const status = z.enum(["active", "former", "removed"]).parse(req.body?.status);

      const link = await db.transaction(tx => operations.execute(relationshipStatus.id, staffActorFromRequest(req), { ...req.params, status }, tx));
      res.json(link);
    } catch (error) {
      if (error instanceof z.ZodError) return jsonError(res, 400, fromZodError(error).message);
      if (error instanceof Error && error.message === "Customer contact link not found") return jsonError(res, 404, error.message);
      console.error("Error updating customer contact relationship:", error);
      jsonError(res, 500, "Failed to update contact relationship");
    }
  });

  app.post("/api/customers/:customerId/contacts/:contactId/set-primary", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return jsonError(res, 500, "Missing organization context");

      const contact = await db.transaction(tx=>operations.execute(setPrimaryContact.id,staffActorFromRequest(req),req.params,tx));

      res.json(contact);
    } catch (error) {
      if (error instanceof Error && (error.message === "Customer contact not found" || error.message === "Customer not found")) {
        return jsonError(res, 404, error.message);
      }
      console.error("Error setting primary contact:", error);
      jsonError(res, 500, "Failed to set primary contact");
    }
  });

  app.post("/api/customer-contacts/:id/set-primary", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return jsonError(res, 500, "Missing organization context");

      const contactWithCustomer = await storage.getContactWithRelations(req.params.id, organizationId);
      if (!contactWithCustomer) return jsonError(res, 404, "Contact not found");

      const contact = await db.transaction(tx=>operations.execute(legacyPrimary.id,staffActorFromRequest(req),{contactId:req.params.id},tx));

      res.json(contact);
    } catch (error) {
      if (error instanceof Error && (error.message === "Customer contact not found" || error.message === "Customer not found")) {
        return jsonError(res, 404, error.message);
      }
      console.error("Error setting primary contact:", error);
      jsonError(res, 500, "Failed to set primary contact");
    }
  });

  app.patch("/api/customer-contacts/:id", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return jsonError(res, 500, "Missing organization context");
      const contactData = updateCustomerContactRequestSchema.parse(req.body);
      const { relationshipCustomerId, isBilling, ...contactPatch } = contactData;
      const actorUserId = getUserId(req.user);
      if (!actorUserId) return jsonError(res, 401, "Authenticated user is required");
      const contact = !relationshipCustomerId && isBilling === undefined && contactFields.safeParse(contactPatch).success
        ? await db.transaction(tx => operations.execute(contactProfile.id, staffActorFromRequest(req), { contactId: req.params.id, patch: contactPatch }, tx))
        : await canonicalCustomerContactOperations.updateContact({
        organizationId,
        actorUserId,
        contactId: req.params.id,
        patch: contactPatch,
        customerId: relationshipCustomerId,
        isBilling,
      });
      res.json(contact);
    } catch (error) {
      if (error instanceof z.ZodError) {
        return jsonError(res, 400, fromZodError(error).message);
      }
      if (error instanceof Error && (error.message === "Customer contact not found" || error.message === "Customer not found")) {
        return jsonError(res, 404, error.message);
      }
      if (error instanceof CanonicalCustomerContactError) return jsonError(res, error.statusCode, error.message);
      console.error("Error updating customer contact:", error);
      if (error instanceof StaffOperationError) return jsonError(res, error.status, error.message);
      jsonError(res, 500, "Failed to update customer contact");
    }
  });

  app.delete("/api/customer-contacts/:id", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return jsonError(res, 500, "Missing organization context");
      const contactId = req.params.id;

      res.json(await db.transaction(tx => operations.execute(contactArchive.id, staffActorFromRequest(req), { contactId }, tx)));
    } catch (error) {
      if (error instanceof StaffOperationError) return jsonError(res, error.status, error.message);
      console.error("Error deleting customer contact:", error);
      jsonError(res, 500, "Failed to delete customer contact");
    }
  });

  // ============================================================
  // CUSTOMER NOTES
  // ============================================================

  app.get("/api/customers/:customerId/notes", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return jsonError(res, 500, "Missing organization context");
      const filters = {
        noteType: req.query.noteType as string | undefined,
        assignedTo: req.query.assignedTo as string | undefined,
      };
      res.json(await operations.read(customerNotesList.id, staffActorFromRequest(req), { customerId: req.params.customerId, ...filters }));
    } catch (error) {
      if (error instanceof StaffOperationError) return jsonError(res, error.status, error.message);
      console.error("Error fetching customer notes:", error);
      res.status(500).json({ message: "Failed to fetch customer notes" });
    }
  });

  app.post("/api/customers/:customerId/notes", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return jsonError(res, 500, "Missing organization context");
      const userId = getUserId(req.user);
      const noteData = insertCustomerNoteSchema.parse({
        ...req.body,
        customerId: req.params.customerId,
        userId,
      });
      const note = await db.transaction(tx => operations.execute(addNote.id, staffActorFromRequest(req), {customerId:req.params.customerId,note:noteData.note,isInternal:noteData.isInternal}, tx));
      res.json(note);
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ message: fromZodError(error).message });
      }
      console.error("Error creating customer note:", error);
      if (error instanceof StaffOperationError) return jsonError(res,error.status,error.message);
      res.status(500).json({ message: "Failed to create customer note" });
    }
  });

  app.patch("/api/customer-notes/:id", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return jsonError(res, 500, "Missing organization context");
      const noteData = updateCustomerNoteSchema.parse(req.body);
      const args={noteId:req.params.id,patch:noteData};
      const note = editNote.input.safeParse(args).success ? await db.transaction(tx=>operations.execute(editNote.id,staffActorFromRequest(req),args,tx)) : await storage.updateCustomerNoteForOrganization(organizationId, req.params.id, noteData);
      if (!note) return jsonError(res, 404, "Customer note not found");
      res.json(note);
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ message: fromZodError(error).message });
      }
      console.error("Error updating customer note:", error);
      if (error instanceof StaffOperationError) return jsonError(res,error.status,error.message);
      res.status(500).json({ message: "Failed to update customer note" });
    }
  });

  app.delete("/api/customer-notes/:id", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return jsonError(res, 500, "Missing organization context");
      res.json(await db.transaction(tx => operations.execute(customerNoteDelete.id, staffActorFromRequest(req), { noteId: req.params.id }, tx)));
    } catch (error) {
      if (error instanceof StaffOperationError) return jsonError(res, error.status, error.message);
      console.error("Error deleting customer note:", error);
      res.status(500).json({ message: "Failed to delete customer note" });
    }
  });

  // ============================================================
  // CUSTOMER CREDIT TRANSACTIONS
  // ============================================================

  app.get("/api/customers/:customerId/credit-transactions", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return jsonError(res, 500, "Missing organization context");
      res.json(await operations.read(customerCreditHistory.id, staffActorFromRequest(req), { customerId: req.params.customerId }));
    } catch (error) {
      if (error instanceof StaffOperationError) return jsonError(res, error.status, error.message);
      console.error("Error fetching customer credit transactions:", error);
      res.status(500).json({ message: "Failed to fetch customer credit transactions" });
    }
  });

  app.post("/api/customers/:customerId/credit-transactions", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return jsonError(res, 500, "Missing organization context");
      const userId = getUserId(req.user);
      const transactionData = insertCustomerCreditTransactionSchema.parse({
        ...req.body,
        customerId: req.params.customerId,
        userId,
      });
      const {userId:_user,customerId,...transactionFields}=transactionData;
      const args={customerId,transaction:transactionFields};
      const transaction = addLedger.input.safeParse(args).success ? await db.transaction(tx=>operations.execute(addLedger.id,staffActorFromRequest(req),args,tx)) : await storage.createCustomerCreditTransactionForOrganization(
        organizationId,
        req.params.customerId,
        transactionData,
      );
      if (!transaction) return jsonError(res, 404, "Customer not found");
      res.json(transaction);
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ message: fromZodError(error).message });
      }
      console.error("Error creating customer credit transaction:", error);
      if(error instanceof StaffOperationError)return jsonError(res,error.status,error.message);
      res.status(500).json({ message: "Failed to create customer credit transaction" });
    }
  });

  app.patch("/api/customer-credit-transactions/:id", isAuthenticated, tenantContext, isAdmin, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return jsonError(res, 500, "Missing organization context");
      const transactionData = updateCustomerCreditTransactionSchema.parse(req.body);
      const args={transactionId:req.params.id,patch:transactionData};
      const transaction = editLedger.input.safeParse(args).success ? await db.transaction(tx=>operations.execute(editLedger.id,staffActorFromRequest(req),args,tx)) : await storage.updateCustomerCreditTransactionForOrganization(
        organizationId,
        req.params.id,
        transactionData,
      );
      if (!transaction) return jsonError(res, 404, "Customer credit transaction not found");
      res.json(transaction);
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ message: fromZodError(error).message });
      }
      console.error("Error updating customer credit transaction:", error);
      res.status(500).json({ message: "Failed to update customer credit transaction" });
    }
  });

  app.post("/api/customers/:customerId/apply-credit", isAuthenticated, tenantContext, isAdmin, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ message: "Missing organization context" });
      const userId = getUserId(req.user);
      const { amount, type, reason } = req.body;

      if (!amount || !type || !reason) {
        return res.status(400).json({ message: "Amount, type, and reason are required" });
      }

      const args={customerId:req.params.customerId,amount:parseFloat(amount),type,reason};
      const customer = adjustBalance.input.safeParse(args).success ? await db.transaction(tx=>operations.execute(adjustBalance.id,staffActorFromRequest(req),args,tx)) : await storage.updateCustomerBalance(
        organizationId,
        req.params.customerId,
        parseFloat(amount),
        type,
        reason,
        userId!
      );
      res.json(customer);
    } catch (error) {
      console.error("Error applying credit to customer:", error);
      res.status(500).json({ message: "Failed to apply credit to customer" });
    }
  });

  // ============================================================
  // CUSTOMER TRANSACTION REPORT
  // GET /api/customers/:id/transactions
  //
  // Query params:
  //   dateFrom   ISO date or datetime string (optional â€” inclusive)
  //   dateTo     ISO date or datetime string (optional â€” inclusive, end-of-day if date-only)
  //   search     string (optional â€” searches ref#, PO#, description)
  //   type       comma-separated: quote,order,invoice,payment,refund,credit,adjustment,charge
  //   sort       "asc" | "desc"  (default "desc")
  //   page       integer (default 1)
  //   pageSize   integer (default 50, max 100)
  //
  // Response:
  //   { rows, summary: { invoicedTotal, paidTotal, refundedTotal, openBalance, creditsTotal }, pagination }
  //
  // Date selection per source:
  //   quotes    â†’ createdAt
  //   orders    â†’ createdAt
  //   invoices  â†’ issueDate  (canonical document date, NOT createdAt)
  //   payments  â†’ paidAt ?? succeededAt ?? appliedAt ?? createdAt
  //   refunds   â†’ refundedAt ?? createdAt
  //   credits   â†’ createdAt
  //
  // Sort stability: primary = date desc/asc, secondary = id asc (deterministic tiebreaker)
  // ============================================================

  const transactionQuery = z.object({ customerId: z.string().min(1), dateFrom: z.string().optional(), dateTo: z.string().optional(), search: z.string().optional(),
    type: z.string().optional(), sort: z.string().optional(), page: z.string().optional(), pageSize: z.string().optional() }).strict();
  const transactions = defineStaffRead({ id: 'customers.transactions', description: 'Read filtered customer transactions and totals.', input: transactionQuery,
    transports: [{ method: 'GET', path: '/api/customers/:id/transactions' }], available: () => true, authorize: () => {},
    async read({ organizationId }, { customerId, ...query }) {

      // Validate customer belongs to this org
      const customer = await storage.getCustomerById(organizationId, customerId);
      if (!customer) {
        throw new StaffOperationError(404, 'Customer not found');
      }

      // â”€â”€ Parse & normalise filters â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

      const rawDateFrom = query.dateFrom || null;
      const rawDateTo   = query.dateTo || null;

      // Ensure dateTo is end-of-day when a date-only string (10 chars) is given,
      // so that records from that calendar day are included.
      const dateFrom = rawDateFrom || null;
      const dateTo   = rawDateTo
        ? rawDateTo.length === 10
          ? `${rawDateTo}T23:59:59.999Z`
          : rawDateTo
        : null;

      const search    = (query.search || "").toLowerCase().trim();
      const typeFilter: string[] | null = query.type
        ? query.type.split(",").map((t) => t.trim()).filter(Boolean)
        : null;
      const sort      = query.sort === "asc" ? "asc" : "desc";
      const page      = Math.max(1, parseInt(query.page || "1", 10));
      const pageSize  = Math.min(100, Math.max(1, parseInt(query.pageSize || "50", 10)));

      // â”€â”€ Types â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

      // Canonical transaction type enum used throughout this endpoint.
      // credit-transaction table values are remapped:
      //   "payment"    â†’ "credit"      (manual credit applied to account)
      //   "charge"     â†’ "charge"      (debit/charge added to account)
      //   "adjustment" â†’ "adjustment"  (balance correction)
      type TxType = "quote" | "order" | "invoice" | "payment" | "refund" | "credit" | "adjustment" | "charge";

      type TxRow = {
        id: string;
        date: string;           // ISO 8601 UTC
        type: TxType;
        referenceNumber: string;
        description: string;
        status: string;
        amount: string;         // always positive absolute value
        balanceImpact: string | null;  // negative = reduces balance; positive = increases balance
        method: string | null;
        linkType: "quote" | "order" | "invoice" | null;
        linkId: string | null;
        receipt?: PaymentReceipt;
      };

      // â”€â”€ Date helpers â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

      /** Convert any Date | string | null/undefined to a safe ISO string. */
      const safeIso = (val: Date | string | null | undefined): string => {
        if (val == null) return "1970-01-01T00:00:00.000Z";
        const d = new Date(val as any);
        return isNaN(d.getTime()) ? "1970-01-01T00:00:00.000Z" : d.toISOString();
      };

      /** Choose the best available semantic date for a payment row. */
      const paymentEffectiveDate = (row: {
        paidAt: Date | null;
        succeededAt: Date | null;
        appliedAt: Date;
        createdAt: Date;
      }): string => {
        return safeIso(row.paidAt ?? row.succeededAt ?? row.appliedAt ?? row.createdAt);
      };

      const rows: TxRow[] = [];

      // â”€â”€ Fetch credit transactions once (no orgId column â€” validate via customer check above) â”€â”€
      const allCreditTx = await storage.getCustomerCreditTransactions(customerId);

      // â”€â”€ QUOTES â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
      if (!typeFilter || typeFilter.includes("quote")) {
        const dateFilters: SQL<unknown>[] = [];
        if (dateFrom) dateFilters.push(sql`${quotes.createdAt} >= ${dateFrom}`);
        if (dateTo)   dateFilters.push(sql`${quotes.createdAt} <= ${dateTo}`);

        const quoteRows = await db
          .select({
            id: quotes.id,
            createdAt: quotes.createdAt,
            quoteNumber: quotes.quoteNumber,
            displayNumber: quotes.displayNumber,
            numberCore: quotes.numberCore,
            label: quotes.label,
            status: quotes.status,
            totalPrice: quotes.totalPrice,
          })
          .from(quotes)
          .where(and(eq(quotes.organizationId, organizationId), eq(quotes.customerId, customerId), ...dateFilters));

        for (const q of quoteRows) {
          const refNum = resolveDocumentDisplayNumber({
            displayNumber: q.displayNumber,
            numberCore: q.numberCore,
            legacyNumber: q.quoteNumber,
          }) || "—";
          const descText = q.label || "Quote";
          if (search) {
            const s = search;
            if (!refNum.toLowerCase().includes(s) && !descText.toLowerCase().includes(s)) continue;
          }
          rows.push({
            id: `quote-${q.id}`,
            date: safeIso(q.createdAt),
            type: "quote",
            referenceNumber: refNum,
            description: descText,
            status: (q.status as string) || "active",
            amount: q.totalPrice || "0",
            balanceImpact: null,
            method: null,
            linkType: "quote",
            linkId: q.id,
          });
        }
      }

      // â”€â”€ ORDERS â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
      if (!typeFilter || typeFilter.includes("order")) {
        const dateFilters: SQL<unknown>[] = [];
        if (dateFrom) dateFilters.push(sql`${orders.createdAt} >= ${dateFrom}`);
        if (dateTo)   dateFilters.push(sql`${orders.createdAt} <= ${dateTo}`);

        const orderRows = await db
          .select({
            id: orders.id,
            createdAt: orders.createdAt,   // string (mode:"string")
            orderNumber: orders.orderNumber,
            displayNumber: orders.displayNumber,
            numberCore: orders.numberCore,
            poNumber: orders.poNumber,
            label: orders.label,
            status: orders.status,
            total: orders.total,
          })
          .from(orders)
          .where(and(eq(orders.organizationId, organizationId), eq(orders.customerId, customerId), ...dateFilters));

        for (const o of orderRows) {
          const refNum = resolveDocumentDisplayNumber({
            displayNumber: o.displayNumber,
            numberCore: o.numberCore,
            legacyNumber: o.orderNumber,
          }) || "—";
          const descText = o.label || "Order";
          if (search) {
            const s = search;
            const poNum = (o.poNumber || "").toLowerCase();
            if (
              !refNum.toLowerCase().includes(s) &&
              !descText.toLowerCase().includes(s) &&
              !poNum.includes(s)
            ) continue;
          }
          rows.push({
            id: `order-${o.id}`,
            date: safeIso(o.createdAt),
            type: "order",
            referenceNumber: refNum,
            description: o.poNumber ? `${descText} (PO: ${o.poNumber})` : descText,
            status: o.status || "new",
            amount: o.total || "0",
            balanceImpact: null,
            method: null,
            linkType: "order",
            linkId: o.id,
          });
        }
      }

      // â”€â”€ INVOICES â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
      // Uses issueDate (document date) not createdAt for chronological accuracy.
      if (!typeFilter || typeFilter.includes("invoice")) {
        const dateFilters: SQL<unknown>[] = [];
        if (dateFrom) dateFilters.push(sql`${invoices.issueDate} >= ${dateFrom}`);
        if (dateTo)   dateFilters.push(sql`${invoices.issueDate} <= ${dateTo}`);

        const invoiceRows = await db
          .select({
            id: invoices.id,
            issueDate: invoices.issueDate,
            invoiceNumber: invoices.invoiceNumber,
            displayNumber: invoices.displayNumber,
            numberCore: invoices.numberCore,
            customerPoNumber: invoices.customerPoNumber,
            status: invoices.status,
            total: invoices.total,
            balanceDue: customerSafeInvoiceBalanceSql,
            notesPublic: invoices.notesPublic,
          })
          .from(invoices)
          .leftJoin(orders, and(eq(orders.id, invoices.orderId), eq(orders.organizationId, organizationId)))
          .where(and(eq(invoices.organizationId, organizationId), eq(canonicalInvoiceCustomerId, customerId), ...dateFilters));

        for (const inv of invoiceRows) {
          const refNum = resolveDocumentDisplayNumber({
            displayNumber: inv.displayNumber,
            numberCore: inv.numberCore,
            legacyNumber: inv.invoiceNumber,
          }) || "—";
          const poNum    = (inv.customerPoNumber || "").toLowerCase();
          const descText = inv.notesPublic || (inv.customerPoNumber ? `Invoice (PO: ${inv.customerPoNumber})` : "Invoice");
          if (search) {
            const s = search;
            if (
              !refNum.toLowerCase().includes(s) &&
              !descText.toLowerCase().includes(s) &&
              !poNum.includes(s)
            ) continue;
          }
          rows.push({
            id: `invoice-${inv.id}`,
            date: safeIso(inv.issueDate),
            type: "invoice",
            referenceNumber: refNum,
            description: descText,
            status: inv.status || "draft",
            amount: inv.total || "0",
            balanceImpact: inv.balanceDue || "0",
            method: null,
            linkType: "invoice",
            linkId: inv.id,
          });
        }
      }

      // â”€â”€ PAYMENTS & REFUNDS (via invoice join for customerId scope) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
      const wantPayment = !typeFilter || typeFilter.includes("payment");
      const wantRefund = !typeFilter || typeFilter.includes("refund");
      const displayedAdvanceIds = new Set<string>();
      if (wantPayment || wantRefund) {
        const history = await readPaymentReceiptHistory({ organizationId, customerId, search, pageSize: null,
          from: dateFrom ? new Date(dateFrom) : undefined,
          until: dateTo ? new Date(new Date(dateTo).getTime() + 1) : undefined });
        for (const receipt of history.rows) {
          const isRefund = receipt.status === "refunded";
          if (isRefund ? !wantRefund : !wantPayment && !(wantRefund && receipt.refundedCents > 0)) continue;
          if (receipt.creditId) displayedAdvanceIds.add(receipt.creditId);
          const invoiceCount = new Set(receipt.allocations.map(row => row.invoiceId)).size;
          const allocation = invoiceCount === 1 ? receipt.allocations[0] : null;
          rows.push({ id: receipt.id, date: receipt.appliedAt, type: isRefund ? "refund" : "payment",
            referenceNumber: receipt.reference || receipt.batchId || receipt.creditId || receipt.paymentId || receipt.id,
            description: (receipt.notes || (receipt.creditId ? "Customer advance" : receipt.batchId ? `Payment · ${invoiceCount} invoice allocations` : "Invoice payment")) + (receipt.refundedCents > 0 && !isRefund ? " · Includes refunds" : ""),
            status: receipt.status, amount: (receipt.amountCents / 100).toFixed(2),
            balanceImpact: ((receipt.refundedCents - receipt.allocatedCents) / 100).toFixed(2), method: receipt.method,
            linkType: allocation ? "invoice" : null, linkId: allocation?.invoiceId ?? null, receipt });
        }
      }

      // â”€â”€ CREDIT / ADJUSTMENT / CHARGE TRANSACTIONS â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
      // Remap transactionType values to canonical TxType:
      //   "payment"    â†’ "credit"       (manual credit applied to customer account)
      //   "charge"     â†’ "charge"
      //   "adjustment" â†’ "adjustment"
      const creditTypeWanted = !typeFilter || typeFilter.some((t) =>
        ["credit", "adjustment", "charge"].includes(t)
      );

      if (creditTypeWanted) {
        const accountCredits = await db.select().from(customerAccountCredits).where(and(eq(customerAccountCredits.organizationId, organizationId), eq(customerAccountCredits.customerId, customerId)));
        for (const credit of accountCredits) {
          if (displayedAdvanceIds.has(credit.id)) continue;
          const date = safeIso(credit.receivedAt ?? credit.createdAt); const description = credit.sourceType === "customer_advance" ? `Customer Advance${credit.reference ? ` — ${credit.reference}` : ""}` : `Issued Credit${credit.reason ? ` — ${credit.reason}` : ""}`;
          if (search && !description.toLowerCase().includes(search)) continue;
          rows.push({ id: `account-credit-${credit.id}`, date, type: "credit", referenceNumber: credit.reference || "Account Credit", description, status: credit.status, amount: (Number(credit.originalAmountCents) / 100).toFixed(2), balanceImpact: `+${(Number(credit.originalAmountCents) / 100).toFixed(2)}`, method: credit.receivedMethod || null, linkType: credit.sourceInvoiceId ? "invoice" : null, linkId: credit.sourceInvoiceId || null });
        }
        const accountApplications = await db.select({ application: customerAccountCreditApplications, invoiceNumber: invoices.invoiceNumber, invoiceDisplayNumber: invoices.displayNumber, invoiceNumberCore: invoices.numberCore }).from(customerAccountCreditApplications).innerJoin(invoices, eq(customerAccountCreditApplications.invoiceId, invoices.id)).where(and(eq(customerAccountCreditApplications.organizationId, organizationId), eq(customerAccountCreditApplications.customerId, customerId)));
        for (const row of accountApplications) { if (displayedAdvanceIds.has(row.application.customerAccountCreditId)) continue; const invoiceNumber = resolveDocumentDisplayNumber({ displayNumber: row.invoiceDisplayNumber, numberCore: row.invoiceNumberCore, legacyNumber: row.invoiceNumber }); const description = `Credit Applied${invoiceNumber ? ` — Invoice #${invoiceNumber}` : ""}`; if (search && !description.toLowerCase().includes(search)) continue; rows.push({ id: `account-credit-application-${row.application.id}`, date: safeIso(row.application.appliedAt), type: "credit", referenceNumber: invoiceNumber ? `CR-${invoiceNumber}` : "Credit Applied", description, status: row.application.status, amount: (Number(row.application.amountCents) / 100).toFixed(2), balanceImpact: `-${(Number(row.application.amountCents) / 100).toFixed(2)}`, method: "customer_account_credit", linkType: "invoice", linkId: row.application.invoiceId }); }
        for (const ct of allCreditTx) {
          // Remap type to canonical enum
          const rawType = ct.transactionType || "adjustment";
          const txType: TxType =
            rawType === "payment"    ? "credit"     :
            rawType === "charge"     ? "charge"     :
            rawType === "adjustment" ? "adjustment" :
            "adjustment";

          // Apply type filter
          if (typeFilter && !typeFilter.includes(txType)) continue;

          // In-memory date filter (no orgId column on this table)
          const ctDate = new Date(ct.createdAt as any);
          if (dateFrom && ctDate < new Date(dateFrom)) continue;
          if (dateTo   && ctDate > new Date(dateTo))   continue;

          const refNum   = ct.referenceNumber || "â€”";
          const descText = ct.description || rawType;

          if (search) {
            const s = search;
            if (!refNum.toLowerCase().includes(s) && !descText.toLowerCase().includes(s)) continue;
          }

          rows.push({
            id: `credit-${ct.id}`,
            date: safeIso(ct.createdAt),
            type: txType,
            referenceNumber: refNum,
            description: descText,
            status: "applied",
            // credits/adjustments reduce balance; charges increase it
            amount: Math.abs(parseFloat(ct.amount || "0")).toFixed(2),
            balanceImpact: txType === "charge" ? ct.amount || "0" : `-${Math.abs(parseFloat(ct.amount || "0")).toFixed(2)}`,
            method: null,
            linkType: null,
            linkId: null,
          });
        }
      }

      // â”€â”€ Sort: primary = date, secondary = id (stable tiebreaker) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
      rows.sort((a, b) => {
        const timeDiff = new Date(a.date).getTime() - new Date(b.date).getTime();
        if (timeDiff !== 0) return sort === "desc" ? -timeDiff : timeDiff;
        // Stable tiebreaker: lexicographic id comparison
        return sort === "desc"
          ? b.id.localeCompare(a.id)
          : a.id.localeCompare(b.id);
      });

      // â”€â”€ SUMMARY TOTALS (always from full unfiltered dataset) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
      const allInvoicesForSummary = await db
        .select({ total: invoices.total, balanceDue: customerSafeInvoiceBalanceSql, status: invoices.status })
        .from(invoices)
        .leftJoin(orders, and(eq(orders.id, invoices.orderId), eq(orders.organizationId, organizationId)))
        .where(and(eq(invoices.organizationId, organizationId), eq(canonicalInvoiceCustomerId, customerId)));

      const allPaymentsForSummary = await db
        .select({ amount: payments.amount, status: payments.status })
        .from(payments)
        .innerJoin(invoices, eq(payments.invoiceId, invoices.id))
        .leftJoin(orders, and(eq(orders.id, invoices.orderId), eq(orders.organizationId, organizationId)))
        .where(
          and(
            eq(payments.organizationId, organizationId),
            eq(canonicalInvoiceCustomerId, customerId),
            sql`${payments.status} IN ('succeeded', 'refunded')`,
          ),
        );

      // invoicedTotal: exclude void invoices (they were cancelled â€” don't count as revenue)
      const invoicedTotal = allInvoicesForSummary
        .filter((inv) => inv.status !== "void")
        .reduce((s, inv) => s + parseFloat(inv.total || "0"), 0);

      const paidTotal = allPaymentsForSummary
        .filter((p) => p.status === "succeeded")
        .reduce((s, p) => s + parseFloat(p.amount || "0"), 0);

      const refundedTotal = allPaymentsForSummary
        .filter((p) => p.status === "refunded")
        .reduce((s, p) => s + parseFloat(p.amount || "0"), 0);

      // openBalance: sum of balanceDue on non-void, non-paid invoices
      const openBalance = allInvoicesForSummary.reduce((s, inv) => {
        if (inv.status === "paid" || inv.status === "void") return s;
        return s + parseFloat(inv.balanceDue || "0");
      }, 0);

      // creditsTotal: sum of credits/adjustments from credit transaction table
      const creditsTotal = allCreditTx
        .filter((ct) => ct.transactionType === "payment" || ct.transactionType === "credit")
        .reduce((s, ct) => s + parseFloat(ct.amount || "0"), 0);

      // â”€â”€ Paginate â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
      const total        = rows.length;
      const totalPages   = Math.max(1, Math.ceil(total / pageSize));
      const paginatedRows = rows.slice((page - 1) * pageSize, page * pageSize);

      return {
        rows: paginatedRows,
        summary: {
          invoicedTotal:  invoicedTotal.toFixed(2),
          paidTotal:      paidTotal.toFixed(2),
          refundedTotal:  refundedTotal.toFixed(2),
          openBalance:    openBalance.toFixed(2),
          creditsTotal:   creditsTotal.toFixed(2),
        },
        pagination: {
          total,
          page,
          pageSize,
          totalPages,
          hasNextPage:     page < totalPages,
          hasPreviousPage: page > 1,
        },
      };
    } });
  operations.register(transactions);
  app.get("/api/customers/:id/transactions", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      res.json(await operations.read(transactions.id, staffActorFromRequest(req), transactionQuery.strip().parse({ ...req.query, customerId: req.params.id })));
    } catch (error) {
      if (error instanceof StaffOperationError) return res.status(error.status).json({ message: error.message });
      console.error("Error fetching customer transactions:", error);
      res.status(500).json({ message: "Failed to fetch customer transactions" });
    }
  });

  // ============================================================
  // CUSTOMER STATEMENT
  // GET /api/customers/:id/statement
  //
  // Query params:
  //   dateFrom        ISO date/datetime (optional, inclusive)
  // ============================================================
  // CUSTOMER ACTIVITY SUMMARY
  // Lightweight aggregate endpoint: open order count, overdue invoice count,
  // last order date, last invoice date, last payment date.
  // Uses 3 cheap aggregate queries against existing tables.
  // ============================================================

  const activity = defineStaffRead({ id: 'customers.activity', description: 'Read customer order, invoice, payment and portal activity summary.', input: z.object({customerId:z.string().min(1)}).strict(),
    transports: [{ method: 'GET', path: '/api/customers/:id/activity' }], available: () => true, authorize: () => {}, async read({organizationId}, {customerId}) {

      // Verify customer belongs to this org
      const [customerRow] = await db
        .select({ id: customers.id })
        .from(customers)
        .where(and(eq(customers.organizationId, organizationId), eq(customers.id, customerId)))
        .limit(1);
      if (!customerRow) throw new StaffOperationError(404, 'Customer not found');

      // 1. Orders: open count + last order date
      const [orderAgg] = await db
        .select({
          openOrderCount: sql<number>`COUNT(*) FILTER (WHERE ${orders.state} IN ('open','production_complete'))`,
          lastOrderDate:  sql<string | null>`MAX(${orders.createdAt})`,
        })
        .from(orders)
        .where(
          and(
            eq(orders.organizationId, organizationId),
            eq(orders.customerId, customerId),
            sql`${orders.state} != 'canceled'`,
          ),
        );

      // 2. Invoices: overdue count + last invoice date
      const [invoiceAgg] = await db
        .select({
          overdueInvoiceCount: sql<number>`COUNT(*) FILTER (WHERE ${invoices.status} = 'overdue')`,
          lastInvoiceDate:     sql<string | null>`MAX(${invoices.issueDate})`,
        })
        .from(invoices)
        .leftJoin(orders, and(eq(orders.id, invoices.orderId), eq(orders.organizationId, organizationId)))
        .where(
          and(
            eq(invoices.organizationId, organizationId),
            eq(canonicalInvoiceCustomerId, customerId),
          ),
        );

      // 3. Payments: last successful payment date
      const [paymentAgg] = await db
        .select({
          lastPaymentDate: sql<string | null>`MAX(COALESCE(${payments.paidAt}, ${payments.appliedAt}))`,
        })
        .from(payments)
        .innerJoin(invoices, eq(payments.invoiceId, invoices.id))
        .leftJoin(orders, and(eq(orders.id, invoices.orderId), eq(orders.organizationId, organizationId)))
        .where(
          and(
            eq(payments.organizationId, organizationId),
            eq(canonicalInvoiceCustomerId, customerId),
            sql`${payments.status} != 'refunded'`,
          ),
        );

      const [latestPortalProfileUpdate] = await db
        .select({
          createdAt: auditLogs.createdAt,
          userName: auditLogs.userName,
          newValues: auditLogs.newValues,
        })
        .from(auditLogs)
        .where(
          and(
            eq(auditLogs.organizationId, organizationId),
            eq(auditLogs.entityType, "customer"),
            eq(auditLogs.entityId, customerId),
            eq(auditLogs.actionType, "CUSTOMER_PORTAL_PROFILE_UPDATE"),
          ),
        )
        .orderBy(desc(auditLogs.createdAt))
        .limit(1);

      const portalProfileFields = (latestPortalProfileUpdate?.newValues as any)?.fields;

      return {
        openOrderCount:      Number(orderAgg?.openOrderCount   ?? 0),
        lastOrderDate:       orderAgg?.lastOrderDate            ?? null,
        overdueInvoiceCount: Number(invoiceAgg?.overdueInvoiceCount ?? 0),
        lastInvoiceDate:     invoiceAgg?.lastInvoiceDate         ?? null,
        lastPaymentDate:     paymentAgg?.lastPaymentDate          ?? null,
        recentPortalProfileUpdate: latestPortalProfileUpdate
          ? {
              updatedAt: latestPortalProfileUpdate.createdAt,
              updatedBy: latestPortalProfileUpdate.userName ?? null,
              fieldCount: portalProfileFields && typeof portalProfileFields === "object" ? Object.keys(portalProfileFields).length : 0,
            }
          : null,
      };
    } });
  operations.register(activity);
  app.get("/api/customers/:id/activity", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      res.json(await operations.read(activity.id, staffActorFromRequest(req), {customerId:req.params.id}));
    } catch (error) {
      if (error instanceof StaffOperationError) return res.status(error.status).json({ message: error.message });
      console.error("Error fetching customer activity:", error);
      return res.status(500).json({ message: "Failed to fetch customer activity" });
    }
  });

  //   dateTo          ISO date/datetime (optional, inclusive, end-of-day if date-only)
  //   status          "open" | "completed" | "all"  (default: "all")
  //   search          string (optional)
  //   includeInvoices boolean (default: true)
  //   includeQuotes   boolean (default: false)
  //
  // Response sections:
  //   openOrders, completedOrders, invoices, quotes (null when excluded)
  //
  // Rules:
  //   - Org scoping enforced on every query
  //   - Summary totals computed from full unfiltered customer dataset
  //   - Sections reflect applied filters (date, status, search)
  //   - includeInvoices=false â†’ sections.invoices = null
  //   - includeQuotes=false   â†’ sections.quotes = null
  //   - Canceled orders are excluded from all sections
  //   - Void invoices are excluded from invoicedTotal / paidTotal
  //   - Optional date fields (dueDate, closedAt) safely return null when absent
  // ============================================================

  const statementQuery = z.object({customerId: z.string().min(1), dateFrom: z.string().optional(), dateTo: z.string().optional(), status: z.enum(['open','completed','all']).default('all'),
    search: z.string().optional(), includeInvoices: z.boolean().default(true), includeQuotes: z.boolean().default(false)}).strict();
  const statement = defineStaffRead({id:'customers.statement', description:'Read the filtered customer statement with unfiltered summary totals.', input:statementQuery,
    transports:[{method:'GET',path:'/api/customers/:id/statement'}], available:()=>true, authorize:()=>{}, async read({organizationId}, {customerId, status:statusFilter, includeInvoices, includeQuotes, ...query}) {

      // â”€â”€ Validate customer belongs to this org â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
      const customer = await storage.getCustomerById(organizationId, customerId);
      if (!customer) throw new StaffOperationError(404, 'Customer not found');

      // â”€â”€ Parse filters â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
      const dateFrom = query.dateFrom || null;
      const dateTo = normaliseDateTo(query.dateTo || null);
      const search = (query.search || '').toLowerCase().trim();

      // â”€â”€ Customer identity block â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
      const primaryContact = ((customer as any).contacts || [])
        .find((c: any) => c.isPrimary) || null;

      const billingAddress = (
        customer.billingStreet1 ||
        customer.billingCity   ||
        customer.billingState
      ) ? {
        street1:    customer.billingStreet1    || null,
        street2:    customer.billingStreet2    || null,
        city:       customer.billingCity       || null,
        state:      customer.billingState      || null,
        postalCode: customer.billingPostalCode || null,
        country:    customer.billingCountry    || null,
      } : null;

      const shippingAddress = (
        customer.shippingStreet1 ||
        customer.shippingCity    ||
        customer.shippingState
      ) ? {
        street1:    customer.shippingStreet1    || null,
        street2:    customer.shippingStreet2    || null,
        city:       customer.shippingCity       || null,
        state:      customer.shippingState      || null,
        postalCode: customer.shippingPostalCode || null,
        country:    customer.shippingCountry    || null,
      } : null;

      const customerIdentity = {
        customerId:     customer.id,
        companyName:    customer.companyName,
        primaryContact: primaryContact ? {
          firstName: primaryContact.firstName,
          lastName:  primaryContact.lastName,
          email:     primaryContact.email  || null,
          phone:     primaryContact.phone  || null,
        } : null,
        email:           customer.email   || null,
        phone:           customer.phone   || null,
        billingAddress,
        shippingAddress,
      };

      // â”€â”€ FETCH: all non-canceled orders (one query) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
      const allOrderRows = await db
        .select({
          id:          orders.id,
          orderNumber: orders.orderNumber,
          displayNumber: orders.displayNumber,
          numberCore: orders.numberCore,
          poNumber:    orders.poNumber,
          label:       orders.label,
          status:      orders.status,
          state:       orders.state,
          dueDate:     orders.dueDate,
          closedAt:    orders.closedAt,
          shippedAt:   orders.shippedAt,
          total:       orders.total,
          createdAt:   orders.createdAt,
        })
        .from(orders)
        .where(
          and(
            eq(orders.organizationId, organizationId),
            eq(orders.customerId, customerId),
            sql`${orders.state} != 'canceled'`,
          ),
        );

      // â”€â”€ FETCH: all invoices for this customer (one query) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
      const allInvoiceRows = includeInvoices ? await db
        .select({
          id:                invoices.id,
          invoiceNumber:     invoices.invoiceNumber,
          displayNumber:     invoices.displayNumber,
          numberCore:        invoices.numberCore,
          orderId:           invoices.orderId,
          sourceOrderNumber: invoices.sourceOrderNumber,
          issueDate:         invoices.issueDate,
          dueDate:           invoices.dueDate,
          status:            invoices.status,
          total:             invoices.total,
          amountPaid:        invoices.amountPaid,
          balanceDue:        customerSafeInvoiceBalanceSql,
          customerPoNumber:  invoices.customerPoNumber,
          notesPublic:       invoices.notesPublic,
        })
        .from(invoices)
        .leftJoin(orders, and(eq(orders.id, invoices.orderId), eq(orders.organizationId, organizationId)))
        .where(
          and(
            eq(invoices.organizationId, organizationId),
            eq(canonicalInvoiceCustomerId, customerId),
          ),
        ) : [];

      // â”€â”€ FETCH: quotes (one query, only when requested) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
      const allQuoteRows = includeQuotes ? await db
        .select({
          id:          quotes.id,
          quoteNumber: quotes.quoteNumber,
          displayNumber: quotes.displayNumber,
          numberCore: quotes.numberCore,
          label:       quotes.label,
          status:      quotes.status,
          totalPrice:  quotes.totalPrice,
          createdAt:   quotes.createdAt,
        })
        .from(quotes)
        .where(
          and(
            eq(quotes.organizationId, organizationId),
            eq(quotes.customerId, customerId),
          ),
        ) : [];

      // â”€â”€ FETCH: credit transactions once (reuse for summary) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
      const allCreditTx = await storage.getCustomerCreditTransactions(customerId);

      // â”€â”€ FETCH: refund total from payments (single aggregate) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
      const [refundRow] = await db
        .select({ total: sql<string>`COALESCE(SUM(${payments.amount}::numeric),'0')` })
        .from(payments)
        .innerJoin(invoices, eq(payments.invoiceId, invoices.id))
        .leftJoin(orders, and(eq(orders.id, invoices.orderId), eq(orders.organizationId, organizationId)))
        .where(
          and(
            eq(payments.organizationId, organizationId),
            eq(canonicalInvoiceCustomerId, customerId),
            eq(payments.status, "refunded"),
          ),
        );
      const refundTotal = parseFloat(refundRow?.total || "0");

      // â”€â”€ Build invoice lookup map (orderId â†’ best invoice summary) â”€â”€â”€â”€â”€â”€â”€â”€â”€
      // Used to annotate order rows with invoice status without N+1 queries.
      // If an order has multiple invoices, prefer non-draft / non-void, most recent by issueDate.
      const invoiceByOrderId = new Map<
        string,
        { status: string; balanceDue: string; invoiceNumber: number; invoiceDisplayNumber: string }
      >();
      if (includeInvoices) {
        // Sort so latest invoice wins (issueDate descending)
        const sorted = [...allInvoiceRows].sort(
          (a, b) => new Date(b.issueDate as any).getTime() - new Date(a.issueDate as any).getTime(),
        );
        for (const inv of sorted) {
          if (!inv.orderId) continue;
          if (inv.status === "void") continue;  // Ignore void invoices for order annotation
          if (!invoiceByOrderId.has(inv.orderId)) {
            invoiceByOrderId.set(inv.orderId, {
              status:        inv.status,
              balanceDue:    inv.balanceDue || "0",
              invoiceNumber: inv.invoiceNumber,
              invoiceDisplayNumber: resolveDocumentDisplayNumber({
                displayNumber: inv.displayNumber,
                numberCore: inv.numberCore,
                legacyNumber: inv.invoiceNumber,
              }),
            });
          }
        }
      }

      // â”€â”€ SECTIONS: filter, classify, map orders â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
      const openOrderSection: any[]      = [];
      const completedOrderSection: any[] = [];

      for (const o of allOrderRows) {
        // Status section filter first
        if (!filterOrderByStatus(o, statusFilter)) continue;

        // Date range filter (uses orderEffectiveDate)
        if (!filterOrderByDate(o, dateFrom, dateTo)) continue;

        // Search filter
        if (!filterOrderBySearch(o, search)) continue;

        const linkedInvoice = invoiceByOrderId.get(o.id) || null;

        const row = {
          orderId:       o.id,
          orderNumber:   o.orderNumber,
          displayNumber:  resolveDocumentDisplayNumber({
            displayNumber: o.displayNumber,
            numberCore: o.numberCore,
            legacyNumber: o.orderNumber,
          }),
          numberCore:     o.numberCore,
          poNumber:      o.poNumber    || null,
          date:          stmtSafeIso(o.createdAt),
          dueDate:       o.dueDate     ? stmtSafeIso(o.dueDate)   : null,
          completedAt:   o.closedAt    ? stmtSafeIso(o.closedAt)  : null,
          shippedAt:     o.shippedAt   ? stmtSafeIso(o.shippedAt) : null,
          status:        o.state,      // canonical state
          legacyStatus:  o.status,     // deprecated status field (for display compat)
          description:   o.label      || null,
          total:         o.total       || "0",
          invoiceStatus: linkedInvoice?.status        || null,
          invoiceNumber: linkedInvoice?.invoiceNumber ?? null,
          invoiceDisplayNumber: linkedInvoice?.invoiceDisplayNumber ?? null,
          balanceDue:    linkedInvoice?.balanceDue    ?? null,
          linkId:        o.id,
        };

        if (isOpenOrder(o.state)) {
          openOrderSection.push(row);
        } else if (isCompletedOrder(o.state)) {
          completedOrderSection.push(row);
        }
        // other non-canceled states (e.g. production_complete is already open)
      }

      // Sort open orders by dueDate asc (soonest first), then createdAt asc
      openOrderSection.sort((a, b) => {
        const da = a.dueDate ? new Date(a.dueDate).getTime() : Infinity;
        const db_ = b.dueDate ? new Date(b.dueDate).getTime() : Infinity;
        if (da !== db_) return da - db_;
        return new Date(a.date).getTime() - new Date(b.date).getTime();
      });

      // Sort completed orders by completedAt desc (most recent first)
      completedOrderSection.sort((a, b) => {
        const da = a.completedAt ? new Date(a.completedAt).getTime() : 0;
        const db_ = b.completedAt ? new Date(b.completedAt).getTime() : 0;
        return db_ - da;
      });

      // â”€â”€ SECTIONS: filter, map invoices â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
      let invoiceSection: any[] | null = null;
      if (includeInvoices) {
        invoiceSection = [];
        for (const inv of allInvoiceRows) {
          // Date filter on issueDate
          const invDateMs = new Date(inv.issueDate as any).getTime();
          if (dateFrom && invDateMs < new Date(dateFrom).getTime()) continue;
          if (dateTo   && invDateMs > new Date(dateTo).getTime())   continue;

          // Search filter
          if (!filterInvoiceBySearch(inv, search)) continue;

          invoiceSection.push({
            invoiceId:          inv.id,
            invoiceNumber:      inv.invoiceNumber,
            displayNumber:      resolveDocumentDisplayNumber({
              displayNumber: inv.displayNumber,
              numberCore: inv.numberCore,
              legacyNumber: inv.invoiceNumber,
            }),
            issueDate:          stmtSafeIso(inv.issueDate as any),
            dueDate:            inv.dueDate ? stmtSafeIso(inv.dueDate as any) : null,
            status:             inv.status,
            total:              inv.total     || "0",
            amountPaid:         inv.amountPaid || "0",
            balanceDue:         inv.balanceDue || "0",
            customerPoNumber:   inv.customerPoNumber   || null,
            relatedOrderNumber: inv.sourceOrderNumber  ?? null,
            orderId:            inv.orderId             || null,
            linkId:             inv.id,
          });
        }
        // Sort by issueDate desc
        invoiceSection.sort(
          (a, b) => new Date(b.issueDate).getTime() - new Date(a.issueDate).getTime(),
        );
      }

      // â”€â”€ SECTIONS: filter, map quotes â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
      let quoteSection: any[] | null = null;
      if (includeQuotes) {
        quoteSection = [];
        for (const q of allQuoteRows) {
          // Date filter on createdAt
          const qDateMs = new Date(q.createdAt as any).getTime();
          if (dateFrom && qDateMs < new Date(dateFrom).getTime()) continue;
          if (dateTo   && qDateMs > new Date(dateTo).getTime())   continue;

          // Search filter
          if (!filterQuoteBySearch(q, search)) continue;

          quoteSection.push({
            quoteId:     q.id,
            quoteNumber: q.quoteNumber  ?? null,
            displayNumber: resolveDocumentDisplayNumber({
              displayNumber: q.displayNumber,
              numberCore: q.numberCore,
              legacyNumber: q.quoteNumber,
            }),
            createdAt:   stmtSafeIso(q.createdAt as any),
            status:      q.status        || "draft",
            total:       q.totalPrice    || "0",
            description: q.label         || null,
            linkId:      q.id,
          });
        }
        // Sort by createdAt desc
        quoteSection.sort(
          (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
        );
      }

      // â”€â”€ Summary (from FULL unfiltered dataset) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
      const summary = buildStatementSummary(
        allOrderRows,
        allInvoiceRows,
        allCreditTx,
        refundTotal,
      );

      // â”€â”€ Response â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
      return {
        customer: customerIdentity,
        filtersEcho: {
          dateFrom,
          dateTo,
          status:          statusFilter,
          search,
          includeInvoices,
          includeQuotes,
        },
        sections: {
          openOrders:      openOrderSection,
          completedOrders: completedOrderSection,
          invoices:        invoiceSection,   // null when includeInvoices=false
          quotes:          quoteSection,     // null when includeQuotes=false
        },
        summary,
      };
    } });
  operations.register(statement);
  app.get("/api/customers/:id/statement", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      res.json(await operations.read(statement.id, staffActorFromRequest(req), {customerId:req.params.id, dateFrom:req.query.dateFrom, dateTo:req.query.dateTo,
        search:req.query.search, status:['open','completed'].includes(req.query.status) ? req.query.status : 'all', includeInvoices:req.query.includeInvoices !== 'false', includeQuotes:req.query.includeQuotes === 'true'}));
    } catch (error) {
      if (error instanceof StaffOperationError) return res.status(error.status).json({ message: error.message });
      console.error("Error fetching customer statement:", error);
      res.status(500).json({ message: "Failed to fetch customer statement" });
    }
  });

}
