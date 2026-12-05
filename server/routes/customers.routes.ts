/**
 * customers.routes.ts
 *
 * Customer CRUD, detail, CSV import/export, and production folder reference routes
 * extracted from server/routes.ts.
 *
 * Routes:
 *   GET    /api/customers
 *   POST   /api/customers
 *   PATCH  /api/customers/:id
 *   DELETE /api/customers/:id
 *   GET    /api/customers/:id
 *   GET    /api/customers/csv-template
 *   GET    /api/customers/export
 *   POST   /api/customers/import
 *   GET    /api/customers/:id/production-folder-reference
 *   PATCH  /api/customers/:id/production-folder-reference
 *
 * Placement: server/routes/customers.routes.ts
 * Registered by: server/routes.ts via registerCustomerRoutes
 */

import type { Express } from "express";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { fromZodError } from "zod-validation-error";
import Papa from "papaparse";
import { storage } from "../storage";
import { db } from "../db";
import { auditLogs, customers } from "@shared/schema";
import { getRequestOrganizationId } from "../tenantContext";
import {
  insertCustomerSchema,
  insertCustomerSchemaRefined,
  updateCustomerSchema,
  updateCustomerProductionFolderReferenceSchema,
} from "@shared/schema";
import { CustomerProductionFolderReferenceRepository, customerProductionFolderReferenceRepository } from "../storage/customerProductionFolderReference.repo";
import { mergeSelectableFields } from '../services/customerCanonicalIdentityService';
import {
  CustomerIdentityConflictError,
  getCustomerMergePreview,
  mergeCustomers,
  mergeDuplicateCustomers,
} from "../services/customerCanonicalIdentityService";
import {
  CanonicalCustomerContactError,
  canonicalCustomerContactOperations,
} from "../services/customers/canonicalCustomerContactOperations";
import { customerList, customerDetail, customerProfile, profileFields, authorizeProfileReferences, customerCommercial, customerFolder } from '../operations/customers';
import { staffOperationsFor, staffActorFromRequest, StaffOperationError, defineStaffProtected, defineStaffRead, type StaffOperationTransaction } from '../operations';
import { CustomersRepository } from '../storage/customers.repo';
import { createHash } from 'node:crypto';
import { createCustomer, basicCustomerCreate, mergePreview, mergeDuplicate, mergeSelected, deleteCustomer, deleteImpact } from '../operations/customerMaintenance';
import { withOperationalEventScope } from '../services/operationalDependencyEvents';
import { canManageCustomerCommercialConfiguration as canManageCustomerCommercialConfigurationAccess } from "../services/customerCommercialConfigurationAccess";
import {
  CustomerBulkCommercialConfigurationError,
} from "../services/customerBulkCommercialConfiguration.service";
import { bulkCustomerCommercialConfigurationSchema } from "@shared/customerCommercialConfiguration";
import { parseCustomerListCommercialFilters } from "./customerListCommercialFilters";
import { PORTAL_ROLES } from "@shared/portalPermissions";
import { hasAdminOrOwnerOperationalRole } from "@shared/roleAccess";

function getUserId(user: any): string | undefined {
  return user?.claims?.sub || user?.id;
}

export function canManageCustomerCredit(role: unknown): boolean {
  return canManageCustomerCommercialConfigurationAccess(role);
}

// Terms and credit limits are commercial configuration. Keep the list projection
// and the mutation boundary aligned so a lower-privilege client cannot obtain or
// change a value simply by bypassing the Customer List UI.
export const canManageCustomerCommercialConfiguration = canManageCustomerCredit;

// =============================
// Customer Production Folder Helpers
// =============================

const resolveProductionFolderReferenceDraft = (rawPath: string | null | undefined) => {
  const trimmed = typeof rawPath === "string" ? rawPath.trim() : "";

  if (!trimmed) {
    return {
      pathOrUri: "",
      status: "disabled" as const,
      validationError: null,
    };
  }

  if (/[\u0000-\u001f]/.test(trimmed)) {
    return {
      pathOrUri: trimmed,
      status: "invalid" as const,
      validationError: "Folder reference contains unsupported control characters.",
    };
  }

  const looksValid =
    /^\\\\[^\\]+\\[^\\]+/.test(trimmed) ||
    /^[A-Za-z]:\\/.test(trimmed) ||
    /^\//.test(trimmed) ||
    /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed);

  return {
    pathOrUri: trimmed,
    status: looksValid ? ("configured" as const) : ("invalid" as const),
    validationError: looksValid
      ? null
      : "Enter a valid UNC path, drive path, absolute path, or URI.",
  };
};

const saveCustomerProductionFolderReference = async (args: {
  organizationId: string;
  customerId: string;
  companyName: string;
  pathOrUri: string | null | undefined;
}, writer = customerProductionFolderReferenceRepository) => {
  const draft = resolveProductionFolderReferenceDraft(args.pathOrUri);
  return writer.upsertForCustomer(args.organizationId, args.customerId, {
    label: `${args.companyName} Production Folder`,
    folderType: "production_destination",
    pathOrUri: draft.pathOrUri,
    status: draft.status,
    validationError: draft.validationError,
  });
};

export function registerCustomerRoutes(
  app: Express,
  middleware: {
    isAuthenticated: any;
    tenantContext: any;
    isAdmin: any;
  },
): void {
  const { isAuthenticated, tenantContext, isAdmin } = middleware;
  const operations = staffOperationsFor(app);
  for (const operation of [customerList, customerDetail, customerProfile, customerCommercial, customerFolder, createCustomer, mergePreview, mergeDuplicate, mergeSelected, deleteCustomer]) operations.register(operation);

  app.get("/api/customers", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ message: "Missing organization context" });

      const commercialFilters = parseCustomerListCommercialFilters(req.actorOrgRole ?? req.orgRole, req.query);
      if (!commercialFilters.ok) return res.status(commercialFilters.status).json({ message: commercialFilters.message });

      const filters = {
        search: req.query.search as string | undefined,
        status: req.query.status as string | undefined,
        customerType: (req.query.customerType || req.query.type) as string | undefined,
        assignedTo: req.query.assignedTo as string | undefined,
        ...commercialFilters.filters,
      };

      res.json(await operations.read(customerList.id, staffActorFromRequest(req), {
        ...filters, sortBy: req.query.sortBy, sortDir: req.query.sortDir,
        page: req.query.page === undefined ? undefined : parseInt(req.query.page) || 1,
        pageSize: req.query.pageSize === undefined ? undefined : Math.min(200, parseInt(req.query.pageSize) || 50),
      }));
    } catch (error) {
      if (error instanceof StaffOperationError) return res.status(error.status).json({ message: error.message });
      console.error("Error fetching customers:", error);
      res.status(500).json({ message: "Failed to fetch customers" });
    }
  });

  app.post("/api/customers", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ message: "Missing organization context" });
      const primaryContactInputSchema = z.object({
        firstName: z.string().min(1),
        lastName: z.string().min(1),
        email: z.string().email(),
        phone: z.string().optional(),
        title: z.string().optional(),
        isPrimary: z.boolean().optional(),
        portalAccessRole: z.enum(PORTAL_ROLES).optional(),
      });

      const createCustomerWithContactSchema = insertCustomerSchema.extend({
        primaryContact: primaryContactInputSchema.optional(),
      });

      const requestedCreditLimit = Object.prototype.hasOwnProperty.call(req.body ?? {}, "creditLimit")
        ? req.body.creditLimit
        : undefined;
      const requestedPaymentTerms = Object.prototype.hasOwnProperty.call(req.body ?? {}, "paymentTerms")
        ? req.body.paymentTerms
        : undefined;
      if (requestedCreditLimit !== undefined && !canManageCustomerCredit(req.actorOrgRole ?? req.orgRole)) {
        return res.status(403).json({ message: "Organization Owner or Admin permission is required to set a customer credit limit.", code: "CUSTOMER_CREDIT_LIMIT_FORBIDDEN" });
      }
      if (requestedPaymentTerms !== undefined && !canManageCustomerCommercialConfiguration(req.actorOrgRole ?? req.orgRole)) {
        return res.status(403).json({ message: "Organization Owner or Admin permission is required to change customer payment terms.", code: "CUSTOMER_PAYMENT_TERMS_FORBIDDEN" });
      }
      const createPayload = { ...(req.body ?? {}) };
      delete createPayload.creditLimit;
      const parsed = createCustomerWithContactSchema.parse(createPayload);
      const { primaryContact, ...customerData } = parsed;
      if (primaryContact?.portalAccessRole && !hasAdminOrOwnerOperationalRole(String(req.actorOrgRole ?? req.orgRole ?? ""))) {
        return res.status(403).json({ message: "Organization Owner or Admin permission is required to select a portal role." });
      }

      const actorUserId = getUserId(req.user);
      if (!actorUserId) return res.status(401).json({ message: "Authenticated user is required" });
      const basic = basicCustomerCreate.safeParse(req.body);
      const result = basic.success ? await db.transaction(tx => operations.execute(createCustomer.id, staffActorFromRequest(req), basic.data, tx)) as Awaited<ReturnType<typeof canonicalCustomerContactOperations.createCustomer>> : await canonicalCustomerContactOperations.createCustomer({
        organizationId,
        actorUserId,
        customer: customerData,
        primaryContact: primaryContact || null,
        portalAccessRole: primaryContact?.portalAccessRole,
      });

      if (requestedCreditLimit !== undefined) {
        const creditLimit = z.coerce.number().finite().min(0).parse(requestedCreditLimit);
        await db.transaction(async (tx) => {
          const [updated] = await tx.update(customers).set({
            creditLimit: creditLimit.toFixed(2),
            creditLimitConfiguredAt: new Date(),
            updatedAt: new Date(),
          }).where(and(eq(customers.organizationId, organizationId), eq(customers.id, result.customer.id))).returning();
          if (!updated) return;
          await tx.insert(auditLogs).values({
            organizationId,
            userId: actorUserId,
            actionType: "customer_credit_limit_updated",
            entityType: "customer",
            entityId: updated.id,
            entityName: updated.companyName,
            description: "Set customer credit limit during customer creation.",
            oldValues: { creditLimit: null, creditLimitConfiguredAt: null } as any,
            newValues: { creditLimit: updated.creditLimit, creditLimitConfiguredAt: updated.creditLimitConfiguredAt } as any,
          } as any);
        });
      }

      res.json((await storage.getCustomerById(organizationId, result.customer.id)) ?? result.customer);
    } catch (error) {
      if (error instanceof z.ZodError) {
        console.error("Zod validation error:", error.errors);
        return res.status(400).json({ message: fromZodError(error).message });
      }
      if (error instanceof CanonicalCustomerContactError) {
        return res.status(error.statusCode).json({ message: error.message, code: error.code });
      }
      console.error("Error creating customer:", error);
      res.status(500).json({ message: "Failed to create customer" });
    }
  });

  app.post("/api/customers/bulk-commercial-configuration", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      const actorUserId = getUserId(req.user);
      if (!organizationId) return res.status(500).json({ success: false, error: { code: "MISSING_ORGANIZATION_CONTEXT", message: "Missing organization context" } });
      if (!actorUserId) return res.status(401).json({ success: false, error: { code: "ACTOR_REQUIRED", message: "Authenticated user is required" } });
      if (!canManageCustomerCommercialConfiguration(req.actorOrgRole ?? req.orgRole)) {
        return res.status(403).json({ success: false, error: { code: "CUSTOMER_COMMERCIAL_CONFIGURATION_FORBIDDEN", message: "Organization Owner or Admin permission is required to change customer terms, credit limits, or tax status." } });
      }
      const update = bulkCustomerCommercialConfigurationSchema.parse(req.body ?? {});
      const result = await db.transaction(tx => operations.execute(customerCommercial.id, staffActorFromRequest(req), { update }, tx));
      return res.json({ success: true, data: result });
    } catch (error) {
      if (error instanceof z.ZodError) return res.status(400).json({ success: false, error: { code: "VALIDATION_ERROR", message: fromZodError(error).message } });
      if (error instanceof CustomerBulkCommercialConfigurationError) return res.status(error.statusCode).json({ success: false, error: { code: error.code, message: error.message } });
      if (error instanceof StaffOperationError) return res.status(error.status).json({ success: false, error: { code: 'CUSTOMER_CONFIGURATION_UNAVAILABLE', message: error.message } });
      console.error("Error applying bulk customer commercial configuration:", error);
      return res.status(500).json({ success: false, error: { code: "CUSTOMER_BULK_COMMERCIAL_UPDATE_FAILED", message: "Unable to update the selected customers." } });
    }
  });

  app.patch("/api/customers/:id", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ message: "Missing organization context" });
      const payload = { ...(req.body || {}) };
      const requestedCreditLimit = Object.prototype.hasOwnProperty.call(payload, "creditLimit")
        ? payload.creditLimit
        : undefined;
      const requestedPaymentTerms = Object.prototype.hasOwnProperty.call(payload, "paymentTerms")
        ? payload.paymentTerms
        : undefined;
      if (requestedCreditLimit !== undefined && !canManageCustomerCredit(req.actorOrgRole ?? req.orgRole)) {
        return res.status(403).json({ message: "Organization Owner or Admin permission is required to change a customer credit limit.", code: "CUSTOMER_CREDIT_LIMIT_FORBIDDEN" });
      }
      if (requestedPaymentTerms !== undefined && !canManageCustomerCommercialConfiguration(req.actorOrgRole ?? req.orgRole)) {
        return res.status(403).json({ message: "Organization Owner or Admin permission is required to change customer payment terms.", code: "CUSTOMER_PAYMENT_TERMS_FORBIDDEN" });
      }
      const localCompanyFolderPath =
        payload.localCompanyFolderPath === null || typeof payload.localCompanyFolderPath === "string"
          ? payload.localCompanyFolderPath
          : undefined;

      delete payload.localCompanyFolderPath;
      delete payload.customerProductionFolderReference;
      delete payload.creditLimit;

      const customerData = updateCustomerSchema.parse(payload);
      const {paymentTerms,...profile}=customerData;
      const compound={customerId:req.params.id,...(Object.keys(profile).length?{profile}:{}),paymentTerms,creditLimit:requestedCreditLimit===undefined?undefined:z.coerce.number().finite().min(0).parse(requestedCreditLimit),localCompanyFolderPath};
      if ((paymentTerms!==undefined||requestedCreditLimit!==undefined||localCompanyFolderPath!==undefined)&&editForm.input.safeParse(compound).success) {
        await db.transaction(tx=>operations.execute(editForm.id,staffActorFromRequest(req),compound,tx));
        return res.json(await storage.getCustomerById(organizationId,req.params.id));
      }
      const currentCustomer = await storage.getCustomerById(organizationId, req.params.id);
      if (!currentCustomer) {
        return res.status(404).json({ message: "Customer not found" });
      }

      if (Object.keys(customerData).length > 0) {
        const actorUserId = getUserId(req.user);
        if (!actorUserId) return res.status(401).json({ message: "Authenticated user is required" });
        if (profileFields.safeParse(customerData).success) {
          await db.transaction(tx => operations.execute(customerProfile.id, staffActorFromRequest(req), { customerId: req.params.id, patch: customerData }, tx));
        } else await canonicalCustomerContactOperations.updateCustomer({
          organizationId,
          actorUserId,
          customerId: req.params.id,
          patch: customerData,
        });
      }

      if (localCompanyFolderPath !== undefined) {
        await saveCustomerProductionFolderReference({
          organizationId,
          customerId: req.params.id,
          companyName: currentCustomer.companyName,
          pathOrUri: localCompanyFolderPath,
        });
      }

      if (requestedCreditLimit !== undefined) {
        const actorUserId = getUserId(req.user);
        if (!actorUserId) return res.status(401).json({ message: "Authenticated user is required" });
        const creditLimit = z.coerce.number().finite().min(0).parse(requestedCreditLimit);
        const [updated] = await db.transaction(async (tx) => {
          const [row] = await tx.update(customers).set({
            creditLimit: creditLimit.toFixed(2),
            creditLimitConfiguredAt: new Date(),
            updatedAt: new Date(),
          }).where(and(eq(customers.organizationId, organizationId), eq(customers.id, req.params.id)))
            .returning();
          if (!row) return [] as any[];
          await tx.insert(auditLogs).values({
            organizationId,
            userId: actorUserId,
            actionType: "customer_credit_limit_updated",
            entityType: "customer",
            entityId: row.id,
            entityName: row.companyName,
            description: "Updated customer credit limit.",
            oldValues: { creditLimit: currentCustomer.creditLimit, creditLimitConfiguredAt: (currentCustomer as any).creditLimitConfiguredAt ?? null } as any,
            newValues: { creditLimit: row.creditLimit, creditLimitConfiguredAt: row.creditLimitConfiguredAt } as any,
          } as any);
          return [row];
        });
        if (!updated) return res.status(404).json({ message: "Customer not found" });
      }

      const hydratedCustomer = await storage.getCustomerById(organizationId, req.params.id);
      res.json(hydratedCustomer ?? currentCustomer);
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ message: fromZodError(error).message });
      }

      if (error instanceof CanonicalCustomerContactError) {
        return res.status(error.statusCode).json({ message: error.message, code: error.code });
      }
      console.error("Error updating customer:", error);
      if (error instanceof StaffOperationError) return res.status(error.status).json({ message: error.message });
      res.status(500).json({ message: "Failed to update customer" });
    }
  });

  operations.register(deleteImpact);
  app.get('/api/customers/:id/delete-impact',isAuthenticated,tenantContext,isAdmin,async(req:any,res)=>{
    try {return res.json(await operations.read(deleteImpact.id,staffActorFromRequest(req),{customerId:req.params.id,page:Number(req.query.page??1),manifest:req.query.manifest}));}
    catch(e){return res.status(e instanceof StaffOperationError?e.status:500).json({message:e instanceof StaffOperationError?e.message:'Unable to review customer deletion'});}
  });
  app.delete("/api/customers/:id", isAuthenticated, tenantContext, isAdmin, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ message: "Missing organization context" });
      res.json(await db.transaction(tx=>operations.execute(deleteCustomer.id,staffActorFromRequest(req),{customerId:req.params.id,manifest:req.body?.manifest},tx)));
    } catch (error) {
      console.error("Error deleting customer:", error);
      if(error instanceof StaffOperationError)return res.status(error.status).json({message:error.message});
      res.status(500).json({ message: "Failed to delete customer" });
    }
  });

  const customerMergePreviewSchema = z.object({
    customerIds: z.array(z.string().trim().min(1)).min(2).max(20),
  }).strict();
  const customerMergeSchema = z.object({
    survivorCustomerId: z.string().trim().min(1),
    sourceCustomerIds: z.array(z.string().trim().min(1)).min(1).max(19),
    fieldChoices: z.record(z.string().trim().min(1)).default({}),
    primaryContactId: z.string().trim().min(1).optional().nullable(),
    reviewed: z.literal(true),
    reason: z.string().trim().max(500).optional().nullable(),
  }).strict();

  app.post("/api/customers/merge/preview", isAuthenticated, tenantContext, isAdmin, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ success: false, error: { code: "MISSING_ORGANIZATION_CONTEXT", message: "Missing organization context" } });
      const input = customerMergePreviewSchema.parse(req.body ?? {});
      return res.json({ success: true, data: await operations.read(mergePreview.id, staffActorFromRequest(req), input) });
    } catch (error) {
      if (error instanceof z.ZodError) return res.status(400).json({ success: false, error: { code: "VALIDATION_ERROR", message: fromZodError(error).message } });
      if (error instanceof CustomerIdentityConflictError) return res.status(409).json({ success: false, error: { code: error.code, message: error.message, details: error.details } });
      console.error("Error preparing customer merge:", error);
      return res.status(500).json({ success: false, error: { code: "CUSTOMER_MERGE_PREVIEW_FAILED", message: "Failed to prepare customer merge" } });
    }
  });

  app.post("/api/customers/merge", isAuthenticated, tenantContext, isAdmin, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      const actorUserId = getUserId(req.user);
      if (!organizationId) return res.status(500).json({ success: false, error: { code: "MISSING_ORGANIZATION_CONTEXT", message: "Missing organization context" } });
      if (!actorUserId) return res.status(401).json({ success: false, error: { code: "ACTOR_REQUIRED", message: "Authenticated user is required" } });
      const input = customerMergeSchema.parse(req.body ?? {});
      const {reviewed,...args}=input;
      // Native merge ignores unselectable fields rather than accepting arbitrary DB columns.
      args.fieldChoices=Object.fromEntries(Object.entries(args.fieldChoices).filter(([key])=>(mergeSelectableFields as readonly string[]).includes(key)));
      const result = await withOperationalEventScope(()=>db.transaction(tx=>operations.execute(mergeSelected.id,staffActorFromRequest(req),args,tx)),{origin:'staff'});
      return res.json({ success: true, data: result });
    } catch (error) {
      if (error instanceof z.ZodError) return res.status(400).json({ success: false, error: { code: "VALIDATION_ERROR", message: fromZodError(error).message } });
      if (error instanceof CustomerIdentityConflictError) return res.status(409).json({ success: false, error: { code: error.code, message: error.message, details: error.details } });
      console.error("Error merging customers:", error);
      return res.status(500).json({ success: false, error: { code: "CUSTOMER_MERGE_FAILED", message: "Failed to merge customers" } });
    }
  });

  app.post("/api/customers/:survivorId/merge-duplicate", isAuthenticated, tenantContext, isAdmin, async (req: any, res) => {
    const mergeSchema = z.object({
      duplicateCustomerId: z.string().trim().min(1),
      reviewed: z.boolean().optional().default(false),
      reason: z.string().trim().max(500).optional().nullable(),
    });

    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) {
        return res.status(500).json({
          success: false,
          error: { code: "MISSING_ORGANIZATION_CONTEXT", message: "Missing organization context" },
        });
      }

      const input = mergeSchema.parse(req.body || {});
      const result = await withOperationalEventScope(()=>db.transaction(tx=>operations.execute(mergeDuplicate.id,staffActorFromRequest(req),{survivorCustomerId:req.params.survivorId,...input},tx)),{origin:'staff'});

      return res.json({ success: true, data: result });
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({
          success: false,
          error: { code: "VALIDATION_ERROR", message: fromZodError(error).message },
        });
      }
      if (error instanceof CustomerIdentityConflictError) {
        const status = error.code === "CUSTOMER_NOT_FOUND" ? 404 : 409;
        return res.status(status).json({
          success: false,
          error: {
            code: error.code,
            message: error.message,
            details: error.details,
          },
        });
      }
      console.error("Error merging duplicate customers:", error);
      return res.status(500).json({
        success: false,
        error: { code: "CUSTOMER_MERGE_FAILED", message: "Failed to merge duplicate customers" },
      });
    }
  });

  // =============================
  // Customer CSV Import/Export
  // =============================
  const csvReadPolicy={input:z.object({}).strict(),available:(a:{organizationRole:string|null})=>canManageCustomerCommercialConfiguration(a.organizationRole),authorize:()=>{}};
  const csvTemplate=defineStaffRead({...csvReadPolicy,id:'customers.csv_template',description:'Read the customer import template.',transports:[{method:'GET',path:'/api/customers/csv-template'}],read(){
      const templateData = [
        {
          'Customer ID': '',
          'Company Name': 'Acme Printing',
          'Customer Type': 'business',
          Email: 'billing@acme.com',
          Phone: '555-555-5555',
          Website: 'https://acme.com',
          'Billing Street 1': '123 Main St',
          'Billing Street 2': '',
          'Billing City': 'Dallas',
          'Billing State': 'TX',
          'Billing Postal Code': '75001',
          'Billing Country': 'US',
          'Shipping Street 1': '123 Main St',
          'Shipping Street 2': '',
          'Shipping City': 'Dallas',
          'Shipping State': 'TX',
          'Shipping Postal Code': '75001',
          'Shipping Country': 'US',
          'Tax ID': '',
          'Credit Limit': '0',
          'Pricing Tier': 'default',
          'Default Discount %': '',
          'Default Markup %': '',
          'Default Margin %': '',
          'Product Visibility Mode': 'default',
          'Is Tax Exempt': 'false',
          'Tax Rate Override': '',
          'Tax Exempt Reason': '',
          'Tax Exempt Certificate Ref': '',
          'Is Active': 'true',
          Status: 'active',
          Notes: '',
          'External Accounting ID': '',
        },
      ];

      return Papa.unparse(templateData);
  }});operations.register(csvTemplate);
  app.get("/api/customers/csv-template", isAuthenticated, tenantContext, isAdmin, async (req: any, res) => {
    try {
      const csv=await operations.read(csvTemplate.id,staffActorFromRequest(req),{});
      res.setHeader('Content-Type', 'text/csv');
      res.setHeader('Content-Disposition', 'attachment; filename="customer-import-template.csv"');
      res.send(csv);
    } catch (error) {
      console.error('Error generating customer CSV template:', error);
      res.status(500).json({ message: 'Failed to generate CSV template' });
    }
  });

  const csvExport=defineStaffRead({...csvReadPolicy,id:'customers.export_csv',description:'Export customer CSV using the native admin export fields.',transports:[{method:'GET',path:'/api/customers/export'}],async read({organizationId}){
      const customers = await storage.getAllCustomers(organizationId, {});

      const exportData = customers.map((customer: any) => ({
        'Customer ID': customer.id,
        'Company Name': customer.companyName || '',
        'Customer Type': customer.customerType || '',
        Email: customer.email || '',
        Phone: customer.phone || '',
        Website: customer.website || '',
        'Billing Street 1': customer.billingStreet1 || '',
        'Billing Street 2': customer.billingStreet2 || '',
        'Billing City': customer.billingCity || '',
        'Billing State': customer.billingState || '',
        'Billing Postal Code': customer.billingPostalCode || '',
        'Billing Country': customer.billingCountry || '',
        'Shipping Street 1': customer.shippingStreet1 || '',
        'Shipping Street 2': customer.shippingStreet2 || '',
        'Shipping City': customer.shippingCity || '',
        'Shipping State': customer.shippingState || '',
        'Shipping Postal Code': customer.shippingPostalCode || '',
        'Shipping Country': customer.shippingCountry || '',
        'Tax ID': customer.taxId || '',
        'Credit Limit': customer.creditLimit ?? '',
        'Pricing Tier': customer.pricingTier || 'default',
        'Default Discount %': customer.defaultDiscountPercent ?? '',
        'Default Markup %': customer.defaultMarkupPercent ?? '',
        'Default Margin %': customer.defaultMarginPercent ?? '',
        'Product Visibility Mode': customer.productVisibilityMode || 'default',
        'Is Tax Exempt': customer.isTaxExempt ? 'true' : 'false',
        'Tax Rate Override': customer.taxRateOverride ?? '',
        'Tax Exempt Reason': customer.taxExemptReason || '',
        'Tax Exempt Certificate Ref': customer.taxExemptCertificateRef || '',
        'Is Active': customer.isActive === false ? 'false' : 'true',
        Status: customer.status || '',
        Notes: customer.notes || '',
        'External Accounting ID': customer.externalAccountingId || '',
      }));

      return Papa.unparse(exportData);
  }});operations.register(csvExport);
  app.get("/api/customers/export", isAuthenticated, tenantContext, isAdmin, async (req: any, res) => {
    try {
      const csv=await operations.read(csvExport.id,staffActorFromRequest(req),{});
      res.setHeader('Content-Type', 'text/csv');
      res.setHeader('Content-Disposition', 'attachment; filename="customers.csv"');
      res.send(csv);
    } catch (error) {
      console.error('Error exporting customers:', error);
      res.status(500).json({ message: 'Failed to export customers' });
    }
  });

  app.get("/api/customers/:id", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ message: "Missing organization context" });
      res.json(await operations.read(customerDetail.id, staffActorFromRequest(req), { customerId: req.params.id }));
    } catch (error) {
      if (error instanceof StaffOperationError) return res.status(error.status).json({ message: error.message });
      console.error("Error fetching customer:", error);
      res.status(500).json({ message: "Failed to fetch customer" });
    }
  });

  app.get("/api/customers/:id/production-folder-reference", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ message: "Missing organization context" });

      return res.json(await operations.read(customerFolder.id, staffActorFromRequest(req), { customerId: req.params.id }));
    } catch (error) {
      if (error instanceof StaffOperationError) return res.status(error.status).json({ error: error.message });
      console.error("Error fetching customer production folder reference:", error);
      return res.status(500).json({ error: "Failed to fetch customer production folder reference" });
    }
  });

  const setFolder=defineStaffProtected({id:'customers.set_production_folder',description:'Configure or disable the production folder reference. Does not access the filesystem.',version:'1',
    input:z.object({customerId:z.string().min(1),pathOrUri:z.string().max(2048).nullable().optional()}).strict(),available:()=>true,authorize:()=>{},
    transports:[{method:'PATCH',path:'/api/customers/:id/production-folder-reference'}],effects:['Save the reviewed folder reference and validation status.'],
    async preview(a,i,tx){const runner=tx??db;const q=runner.select({name:customers.companyName}).from(customers).where(and(eq(customers.organizationId,a.organizationId),eq(customers.id,i.customerId)));
      const [row]=await(tx?q.for('update'):q);if(!row)throw new StaffOperationError(404,'Customer not found');const repo=tx?new CustomerProductionFolderReferenceRepository(tx as any):customerProductionFolderReferenceRepository;
      const before=await repo.getForCustomer(a.organizationId,i.customerId);const details={customerId:i.customerId,companyName:row.name,before:before??null,after:resolveProductionFolderReferenceDraft(i.pathOrUri)};
      return {summary:`Set folder reference for ${row.name}`,revision:createHash('sha256').update(JSON.stringify(details)).digest('hex'),details};},
    async execute(a,i,tx){const [row]=await tx.select({name:customers.companyName}).from(customers).where(and(eq(customers.organizationId,a.organizationId),eq(customers.id,i.customerId))).for('update');if(!row)throw new StaffOperationError(404,'Customer not found');
      return saveCustomerProductionFolderReference({organizationId:a.organizationId,customerId:i.customerId,companyName:row.name,pathOrUri:i.pathOrUri},new CustomerProductionFolderReferenceRepository(tx as any));}});
  operations.register(setFolder);
  const formInput=z.object({customerId:z.string().min(1),profile:profileFields.optional(),paymentTerms:z.enum(['due_on_receipt','net_15','net_30','net_45','custom']).optional(),creditLimit:z.number().finite().min(0).optional(),localCompanyFolderPath:z.string().max(2048).nullable().optional()}).strict();
  const editForm=defineStaffProtected({id:'customers.edit_form',version:'1',description:'Save customer profile, folder reference and optional commercial changes together.',
    transports:[{method:'PATCH',path:'/api/customers/:id'}],available:()=>true,input:formInput,effects:['Apply selected profile and payment terms with the profile audit, save selected production reference, and record any credit-limit change with its own audit.'],
    async authorize(a,i,tx){if(i.profile)await authorizeProfileReferences(a,i.profile,tx);if(i.profile===undefined&&i.paymentTerms===undefined&&i.localCompanyFolderPath===undefined&&i.creditLimit===undefined)throw new StaffOperationError(400,'Provide a customer change.');
      if((i.paymentTerms!==undefined||i.creditLimit!==undefined)&&!canManageCustomerCommercialConfiguration(a.organizationRole))throw new StaffOperationError(403,'Owner or Admin required for commercial configuration.');},
    async preview(a,i,tx){const q=(tx??db).select().from(customers).where(and(eq(customers.organizationId,a.organizationId),eq(customers.id,i.customerId)));const [row]=await(tx?q.for('update'):q);if(!row)throw new StaffOperationError(404,'Customer not found');
      const patch={...i.profile,...(i.paymentTerms===undefined?{}:{paymentTerms:i.paymentTerms})};const before=Object.fromEntries(Object.keys(patch).map(k=>[k,row[k as keyof typeof row]]));const folder=i.localCompanyFolderPath===undefined?null:await setFolder.preview(a,{customerId:i.customerId,pathOrUri:i.localCompanyFolderPath},tx);
      return {summary:`Save changes to ${row.companyName}`,revision:createHash('sha256').update(JSON.stringify([row,folder])).digest('hex'),details:{before,patch,folder:folder?.details??null,credit:i.creditLimit===undefined?null:{before:row.creditLimit,after:i.creditLimit.toFixed(2),markConfigured:true}}};},
    async execute(a,i,tx){const where=and(eq(customers.organizationId,a.organizationId),eq(customers.id,i.customerId));const [row]=await tx.select().from(customers).where(where).for('update');if(!row)throw new StaffOperationError(404,'Customer not found');const patch={...i.profile,...(i.paymentTerms===undefined?{}:{paymentTerms:i.paymentTerms})};
      if(Object.keys(patch).length)await canonicalCustomerContactOperations.updateCustomerInTransaction(tx,{organizationId:a.organizationId,actorUserId:a.userId,customerId:i.customerId,patch});
      if(i.localCompanyFolderPath!==undefined)await saveCustomerProductionFolderReference({organizationId:a.organizationId,customerId:i.customerId,companyName:row.companyName,pathOrUri:i.localCompanyFolderPath},new CustomerProductionFolderReferenceRepository(tx as any));
      if(i.creditLimit!==undefined){const now=new Date();const [updated]=await tx.update(customers).set({creditLimit:i.creditLimit.toFixed(2),creditLimitConfiguredAt:now,updatedAt:now}).where(where).returning();await tx.insert(auditLogs).values({organizationId:a.organizationId,userId:a.userId,actionType:'customer_credit_limit_updated',entityType:'customer',entityId:i.customerId,entityName:updated.companyName,description:'Updated customer credit limit.',oldValues:{creditLimit:row.creditLimit,creditLimitConfiguredAt:row.creditLimitConfiguredAt},newValues:{creditLimit:updated.creditLimit,creditLimitConfiguredAt:now}});}
      return {customerId:i.customerId};}});operations.register(editForm);
  app.patch("/api/customers/:id/production-folder-reference", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ message: "Missing organization context" });

      const customer = await storage.getCustomerById(organizationId, req.params.id);
      if (!customer) {
        return res.status(404).json({ error: "Customer not found" });
      }

      const input = updateCustomerProductionFolderReferenceSchema
        .extend({
          pathOrUri: z.string().max(2048).nullable().optional(),
          disable: z.boolean().optional(),
        })
        .parse(req.body || {});

      const nextPath = input.disable ? "" : input.pathOrUri;
      const saved = await db.transaction(tx=>operations.execute(setFolder.id,staffActorFromRequest(req),{customerId:req.params.id,pathOrUri:nextPath},tx));

      return res.json({ success: true, data: saved });
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ error: fromZodError(error).message });
      }
      console.error("Error updating customer production folder reference:", error);
      return res.status(500).json({ error: "Failed to update customer production folder reference" });
    }
  });

  function parseCustomerCsv(csvData: string) {
      const parseResult = Papa.parse(csvData, {
        header: true,
        skipEmptyLines: true,
        transformHeader: (header: string) => header.trim(),
      });

      if (parseResult.errors.length > 0) {
        console.error('Customer CSV parsing errors:', parseResult.errors);
        throw Object.assign(new StaffOperationError(400, 'CSV parsing failed'), { errors: parseResult.errors.map(e=>e.message) });
      }

      const rows = parseResult.data as Record<string, string>[];
      if (rows.length === 0) {
        throw new StaffOperationError(400, 'CSV must contain at least one data row');
      }

      const parseBool = (v: unknown) => {
        if (v == null) return undefined;
        const s = String(v).trim().toLowerCase();
        if (s === '') return undefined;
        if (['true', '1', 'yes', 'y'].includes(s)) return true;
        if (['false', '0', 'no', 'n'].includes(s)) return false;
        return undefined;
      };

      const parseNum = (v: unknown) => {
        if (v == null) return undefined;
        const s = String(v).trim();
        if (s === '') return undefined;
        const n = Number(s);
        return Number.isFinite(n) ? n : undefined;
      };

      const parseTaxRateOverride = (v: unknown) => {
        const n = parseNum(v);
        if (n == null) return undefined;
        // Allow 8.25 to mean 8.25%.
        if (n > 1) return n / 100;
        return n;
      };

      const changes: Array<{row:number, customerId:string, update:z.output<typeof updateCustomerSchema>} | {row:number, create:z.output<typeof insertCustomerSchemaRefined>}> = [];
      let skipped = 0;
      const rowErrors: Array<{ row: number; message: string }> = [];

      for (let i = 0; i < rows.length; i++) {
        const row = rows[i];

        const customerId = (row['Customer ID'] || row['ID'] || '').trim();
        const companyName = (row['Company Name'] || '').trim();
        if (!companyName) {
          skipped++;
          continue;
        }

        const payload: any = {
          companyName,
          customerType: (row['Customer Type'] || '').trim() || undefined,
          email: (row['Email'] || row['email'] || '').trim() || undefined,
          phone: (row['Phone'] || '').trim() || undefined,
          website: (row['Website'] || '').trim() || undefined,

          billingStreet1: (row['Billing Street 1'] || '').trim() || undefined,
          billingStreet2: (row['Billing Street 2'] || '').trim() || undefined,
          billingCity: (row['Billing City'] || '').trim() || undefined,
          billingState: (row['Billing State'] || '').trim() || undefined,
          billingPostalCode: (row['Billing Postal Code'] || '').trim() || undefined,
          billingCountry: (row['Billing Country'] || '').trim() || undefined,

          shippingStreet1: (row['Shipping Street 1'] || '').trim() || undefined,
          shippingStreet2: (row['Shipping Street 2'] || '').trim() || undefined,
          shippingCity: (row['Shipping City'] || '').trim() || undefined,
          shippingState: (row['Shipping State'] || '').trim() || undefined,
          shippingPostalCode: (row['Shipping Postal Code'] || '').trim() || undefined,
          shippingCountry: (row['Shipping Country'] || '').trim() || undefined,

          taxId: (row['Tax ID'] || '').trim() || undefined,
          creditLimit: parseNum(row['Credit Limit']),
          pricingTier: (row['Pricing Tier'] || '').trim() || undefined,
          defaultDiscountPercent: parseNum(row['Default Discount %']),
          defaultMarkupPercent: parseNum(row['Default Markup %']),
          defaultMarginPercent: parseNum(row['Default Margin %']),
          productVisibilityMode: (row['Product Visibility Mode'] || '').trim() || undefined,

          isTaxExempt: parseBool(row['Is Tax Exempt']),
          taxRateOverride: parseTaxRateOverride(row['Tax Rate Override']),
          taxExemptReason: (row['Tax Exempt Reason'] || '').trim() || undefined,
          taxExemptCertificateRef: (row['Tax Exempt Certificate Ref'] || '').trim() || undefined,

          isActive: parseBool(row['Is Active']),
          status: (row['Status'] || '').trim() || undefined,
          notes: (row['Notes'] || '').trim() || undefined,

          externalAccountingId: (row['External Accounting ID'] || '').trim() || undefined,
        };

        try {
          if (customerId) {
            // Update
            const parsedUpdate = updateCustomerSchema.parse(payload);
            if (parsedUpdate.isTaxExempt && !parsedUpdate.taxExemptReason) {
              throw new Error('Tax exempt reason is required when marking customer as tax exempt');
            }
            changes.push({row:i+2, customerId, update:parsedUpdate});
          } else {
            // Create
            const parsedCreate = insertCustomerSchemaRefined.parse(payload);
            changes.push({row:i+2,create:parsedCreate});
          }
        } catch (err: any) {
          const message = err instanceof z.ZodError ? fromZodError(err).message : (err?.message || 'Unknown error');
          rowErrors.push({ row: i + 2, message }); // +2 because header row is 1
        }
      }

      return {changes,skipped,rowErrors};
  }

  async function applyCsv(organizationId:string,csvData:string,dryRun:boolean,tx?:StaffOperationTransaction) {
    const {changes,skipped,rowErrors}=parseCustomerCsv(csvData);
    let created=0,updated=0;
    for(const change of changes){
      try {
        if(!dryRun){if(!tx)throw new Error('Customer CSV execution requires a transaction');await tx.transaction(async rowTx=>{const writer=new CustomersRepository(rowTx as any);
          if('update' in change)await writer.updateCustomer(organizationId,change.customerId,change.update);else await writer.createCustomerWithPrimaryContact(organizationId,{customer:change.create,primaryContact:null});});}
        if('update' in change)updated++;else created++;
      } catch(error:any) {rowErrors.push({row:change.row,message:error.message||'Unknown error'});}
    }
    return {message:dryRun?'Customer import validated':'Customers imported successfully',imported:{created,updated,skipped},errors:rowErrors.sort((a,b)=>a.row-b.row)};
  }
  const csvInput=z.object({csvData:z.string().min(1)}).strict();
  const csvPolicy={input:csvInput,transports:[{method:'POST',path:'/api/customers/import'}] as const,
    available:(a:{organizationRole:string|null})=>canManageCustomerCommercialConfiguration(a.organizationRole),authorize:()=>{}};
  const csvValidate=defineStaffRead({...csvPolicy,id:'customers.validate_csv',description:'Validate a customer CSV without applying changes.', read:(a,i)=>applyCsv(a.organizationId,i.csvData,true)});
  const csvApply=defineStaffProtected({...csvPolicy,id:'customers.import_csv',description:'Apply a reviewed customer CSV batch.',version:'1',effects:['Create or update each customer shown in the review.'],
    async preview(a,i,tx){const {changes,skipped,rowErrors}=parseCustomerCsv(i.csvData);
      if(rowErrors.length || !changes.length || changes.length>50)throw new StaffOperationError(400,'Review requires 1 to 50 valid customer rows.');
      const seen=new Set<string>();const rows=[];
      for(const change of changes){if(!('update' in change)){rows.push(change);continue;}
        if(seen.has(change.customerId))throw new StaffOperationError(400,'Repeated customer in CSV');seen.add(change.customerId);
        const q=(tx??db).select().from(customers).where(and(eq(customers.organizationId,a.organizationId),eq(customers.id,change.customerId)));
        const [before]=await(tx?q.for('update'):q);if(!before)throw new StaffOperationError(404,'CSV customer not found');
        const fields=Object.keys(change.update).filter(k=>change.update[k as keyof typeof change.update]!==undefined);
        rows.push({row:change.row,customerId:change.customerId,updatedAt:before.updatedAt.toISOString(),before:Object.fromEntries(fields.map(k=>[k,before[k as keyof typeof before]])),update:Object.fromEntries(fields.map(k=>[k,change.update[k as keyof typeof change.update]]))});
      }
      const details=JSON.parse(JSON.stringify({rows,skipped}));return {summary:`Import ${rows.length} customer rows`,revision:createHash('sha256').update(JSON.stringify(details)).digest('hex'),details};},
    execute:(a,i,tx)=>applyCsv(a.organizationId,i.csvData,false,tx)});
  operations.register(csvValidate);operations.register(csvApply);
  app.post("/api/customers/import", isAuthenticated, tenantContext, isAdmin, async (req: any, res) => {
    try {
      const organizationId=getRequestOrganizationId(req);if(!organizationId)return res.status(500).json({message:'Missing organization context'});
      const {csvData,dryRun}=req.body??{};if(typeof csvData!=='string'||!csvData)return res.status(400).json({message:'CSV data is required'});
      res.json(dryRun ? await operations.read(csvValidate.id,staffActorFromRequest(req),{csvData}) : await db.transaction(tx=>operations.execute(csvApply.id,staffActorFromRequest(req),{csvData},tx)));
    } catch (error) {
      if(error instanceof StaffOperationError)return res.status(error.status).json({message:error.message,...('errors' in error?{errors:error.errors}:{})});
      console.error('Error importing customers:', error);
      res.status(500).json({ message: 'Failed to import customers' });
    }
  });
}
