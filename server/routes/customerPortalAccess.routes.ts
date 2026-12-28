import { withOperationalEventScope } from '../services/operationalDependencyEvents';
import type { Express, Request, RequestHandler } from "express";
import { registerCustomerPortalOperations } from '../operations/customerPortal';
import { registerPortalMailOperations } from '../services/portalMailSubmissions';
import { staffOperationsFor, staffActorFromRequest } from '../operations';
import { z } from "zod";
import { portalShippingChargeChangeSchema } from '@shared/portalStorefrontFulfillment';
import { and, eq } from "drizzle-orm";
import rateLimit, { ipKeyGenerator } from "express-rate-limit";
import { db } from "../db";
import { customerContacts, customers } from "../../shared/schema";
import { sha256Hex } from "../lib/tokenHash";
import { DEFAULT_ORGANIZATION_ID } from "../tenantContext";
import { PORTAL_ROLES } from "../../shared/portalPermissions";
import {
  assertStage18PDevFixtureAccess,
  isStage18PDevFixtureCustomer,
} from "../lib/stage18pDevFixtureAccess";
import {
  acceptCustomerPortalInvite,
  createCustomerPortalAccess,
  normalizePortalEmail,
  previewCustomerPortalInvite,
  requestCustomerPortalAccess,
} from "../services/customerPortalAccessService";
import { sanitizePortalReturnTarget } from "../../shared/portalReturnTarget";
import {
  type PortalOnboardingCompanyRow,
  portalOnboardingRowsToCsv,
} from "../services/customerPortalOnboardingService";

type AdminRouteDeps = {
  isAuthenticated: RequestHandler;
  tenantContext: RequestHandler;
  requireOrgOwnerAdmin: RequestHandler;
};

const portalOnboardingActionSchema = z.object({
  action: z.enum([
    "enable_companies",
    "invite_selected_contacts",
    "invite_all_eligible_contacts",
    "resend_expired_invitations",
    "suspend_portal_users",
  ]),
  customerIds: z.array(z.string().min(1).max(128)).max(500).optional(),
  contactIds: z.array(z.string().min(1).max(128)).max(500).optional(),
  accessIds: z.array(z.string().min(1).max(128)).max(500).optional(),
  requestKey: z.string().uuid().optional(),
  accessRoles: z.record(z.enum(["COMPANY_ADMIN", "BUYER", "BILLING", "VIEWER"])).optional(),
}).strict();

const GENERIC_PORTAL_ACCESS_RESPONSE = {
  success: true,
  message: "If this email is associated with a customer account, we'll send an access link.",
};

// The public V1 portal hostname is tenant-bound to its configured organization.
// Do not infer a tenant by globally searching contact email addresses.
const PUBLIC_PORTAL_ORGANIZATION_ID = process.env.PORTAL_PUBLIC_ORGANIZATION_ID || DEFAULT_ORGANIZATION_ID;

const portalAccessIpLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => ipKeyGenerator(req.ip ?? "unknown"),
  message: GENERIC_PORTAL_ACCESS_RESPONSE,
});

const portalAccessEmailLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 3,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => sha256Hex(normalizePortalEmail(req.body?.email) ?? "invalid"),
  message: GENERIC_PORTAL_ACCESS_RESPONSE,
});

function getActorUserId(req: any): string {
  const userId = req.user?.claims?.sub || req.user?.id;
  if (!userId) {
    throw Object.assign(new Error("Authenticated user id is required."), { status: 401 });
  }
  return userId;
}

function sendRouteError(res: any, err: unknown) {
  const status = (err as any)?.status || 500;
  const code = (err as any)?.code;
  const message = (err as any)?.message || "Request failed.";
  if (status >= 500) {
    console.error("[CustomerPortalAccessRoutes]", err);
  }
  return res.status(status).json({ success: false, code, message });
}

export function registerCustomerPortalInvitePublicRoutes(app: Express): void {
  app.post("/api/customer-portal/request-access", portalAccessIpLimiter, portalAccessEmailLimiter, async (req, res) => {
    const email = typeof req.body?.email === "string" ? req.body.email : "";

    // Send the identical response before eligibility work so the browser cannot
    // distinguish unknown, disabled, pending, active, or ambiguous records.
    res.status(200).json(GENERIC_PORTAL_ACCESS_RESPONSE);

    setImmediate(() => {
      requestCustomerPortalAccess({
        organizationId: PUBLIC_PORTAL_ORGANIZATION_ID,
        email,
        req,
      }).catch((error) => {
        // Never include a submitted email or a raw token in public-request logs.
        console.error("[CustomerPortalAccessRequest] background processing failed", {
          code: error?.code ?? null,
          message: error instanceof Error ? error.message : String(error),
        });
      });
    });
  });

  app.get("/api/customer-portal/invites/preview", portalAccessIpLimiter, async (req, res) => {
    const parse = z.object({ token: z.string().min(1) }).safeParse(req.query);
    if (!parse.success) {
      return res.status(400).json({ success: false, status: "invalid", message: "Token is required." });
    }

    try {
      const invite = await previewCustomerPortalInvite(parse.data.token);
      return res.json({ success: true, kind: "portal", ...invite });
    } catch (err) {
      return sendRouteError(res, err);
    }
  });

  app.post("/api/customer-portal/invites/accept", portalAccessIpLimiter, async (req, res) => {
    const parse = z
      .object({
        token: z.string().min(1, "Token is required."),
        password: z.string().min(8, "Password must be at least 8 characters."),
        returnTo: z.string().optional(),
      })
      .safeParse(req.body);

    if (!parse.success) {
      return res.status(400).json({ success: false, message: parse.error.issues[0]?.message || "Invalid request." });
    }

    try {
      const result = await acceptCustomerPortalInvite({
        rawToken: parse.data.token,
        password: parse.data.password,
        req,
      });

      if (result.user) {
        await new Promise<void>((resolve, reject) => {
          req.login(result.user!, (err) => (err ? reject(err) : resolve()));
        });
      }

      return res.json({
        success: true,
        kind: "portal",
        redirectTo: sanitizePortalReturnTarget(parse.data.returnTo),
        user: result.user,
      });
    } catch (err) {
      return sendRouteError(res, err);
    }
  });
}

export function registerCustomerPortalAccessAdminRoutes(app: Express, deps: AdminRouteDeps): void {
  const adminGuards = [deps.isAuthenticated, deps.tenantContext, deps.requireOrgOwnerAdmin];
  const operations = staffOperationsFor(app);
  registerCustomerPortalOperations(operations);
  registerPortalMailOperations(operations);
  const execute = (req: Request, operation: string, input: unknown) => {
    const actor = staffActorFromRequest(req);
    return db.transaction(tx => operations.execute(operation, actor, input, tx));
  };
  const submitMail = (req: Request, operation: string, input: Record<string, unknown>) => {
    const requestKey = req.get('Idempotency-Key') ?? req.body?.requestKey;
    if (!z.string().uuid().safeParse(requestKey).success) throw Object.assign(new Error('A portal submission key is required.'), {status:400});
    return withOperationalEventScope(() => execute(req, operation, { ...input, requestKey }));
  };

  app.get("/api/customer-portal-onboarding/companies", ...adminGuards, async (req, res) => {
    try {
      const result = await operations.read('portal.companies', staffActorFromRequest(req), req.query);
      return res.json({ success: true, data: result });
    } catch (err) {
      return sendRouteError(res, err);
    }
  });

  app.get('/api/customer-portal-onboarding/online-ordering', ...adminGuards, async (req, res) => {
    try {
      const data = await operations.read('portal.ordering_settings', staffActorFromRequest(req), {});
      res.json({ success: true, data });
    } catch (err) { return sendRouteError(res, err); }
  });

  const orderingChange = z.object({ enabled: z.boolean(), expectedEnabled: z.boolean() }).strict();
  app.patch('/api/customer-portal-onboarding/online-ordering', ...adminGuards, async (req, res) => {
    const parsed = orderingChange.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ success: false, message: 'Select a valid ordering setting.' });
    try {
      const data = await execute(req, 'portal.set_organization_ordering', parsed.data);
      res.json({ success: true, data });
    } catch (err) { return sendRouteError(res, err); }
  });

  app.patch('/api/customers/:customerId/portal-ordering', ...adminGuards, async (req, res) => {
    const parsed = orderingChange.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ success: false, message: 'Select a valid ordering setting.' });
    try {
      const data = await execute(req, 'portal.set_customer_ordering', { ...parsed.data, customerId: req.params.customerId });
      res.json({ success: true, data });
    } catch (err) { return sendRouteError(res, err); }
  });

  app.patch('/api/customers/:customerId/portal-shipping', ...adminGuards, async (req, res) => {
    const parsed = portalShippingChargeChangeSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ success: false, message: 'Enter a valid USD shipping charge or turn shipping off.' });
    try {
      const data = await execute(req, 'portal.set_customer_shipping_charge', { ...parsed.data, customerId: req.params.customerId });
      res.json({ success: true, data });
    } catch (err) { return sendRouteError(res, err); }
  });

  app.get("/api/customer-portal-onboarding/export.csv", ...adminGuards, async (req, res) => {
    try {
      const result = await operations.read('portal.exportOnboarding', staffActorFromRequest(req), req.query) as { rows: PortalOnboardingCompanyRow[] };
      res.setHeader("Content-Type", "text/csv; charset=utf-8");
      res.setHeader('Cache-Control', 'private, no-store');
      res.setHeader("Content-Disposition", "attachment; filename=\"customer-portal-onboarding-review.csv\"");
      return res.send(portalOnboardingRowsToCsv(result.rows));
    } catch (err) {
      return sendRouteError(res, err);
    }
  });

  app.get("/api/customer-portal-onboarding/batches", ...adminGuards, async (req, res) => {
    try {
      const rows = await operations.read('portal.batches', staffActorFromRequest(req), { ...req.query, limit: Number(req.query.limit ?? 10) });
      return res.json({ success: true, data: rows });
    } catch (err) {
      return sendRouteError(res, err);
    }
  });

  app.post("/api/customer-portal-onboarding/actions", ...adminGuards, async (req, res) => {
    const parsed = portalOnboardingActionSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        success: false,
        code: "INVALID_PORTAL_ONBOARDING_ACTION",
        message: parsed.error.issues[0]?.message ?? "Invalid portal onboarding action.",
      });
    }
    try {
      if (parsed.data.action === 'enable_companies') {
        return res.json({ success: true, data: await execute(req, 'portal.enable_companies', req.body) });
      }
      if (parsed.data.action === 'suspend_portal_users') {
        const { action, contactIds, accessIds } = parsed.data;
        return res.json({ success: true, data: await execute(req, 'portal.suspend_users', { action, contactIds, accessIds }) });
      }
      const { action, customerIds, contactIds, accessRoles } = parsed.data;
      const result = await submitMail(req, 'portal.onboarding_mail', { action, customerIds:action==='invite_all_eligible_contacts'?customerIds:undefined, contactIds:action==='invite_all_eligible_contacts'?undefined:contactIds, roles:Object.entries(accessRoles ?? {}).filter(([id])=>action==='invite_all_eligible_contacts' || contactIds?.includes(id)).map(([contactId,role])=>({contactId,role})) });
      return res.status(202).json({ success: true, data: result });
    } catch (err) {
      return sendRouteError(res, err);
    }
  });

  app.get("/api/customers/:customerId/portal-access", ...adminGuards, async (req, res) => {
    try {
      const rows = await operations.read('portal.access', staffActorFromRequest(req), req.params);
      return res.json({ success: true, data: rows });
    } catch (err) {
      return sendRouteError(res, err);
    }
  });

  app.post('/api/customers/:customerId/portal-access/:accessId/role', ...adminGuards, async (req, res) => {
    const parsed = z.object({ role: z.enum(PORTAL_ROLES), expectedRole: z.enum(PORTAL_ROLES) }).strict().safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ success: false, message: 'Select a valid portal role.' });
    try {
      const data = await execute(req, 'portal.change_role', { ...parsed.data, ...req.params });
      return res.json({ success: true, data });
    } catch (err) { return sendRouteError(res, err); }
  });

  app.post("/api/customers/:customerId/contacts/:contactId/portal-access", ...adminGuards, async (req, res) => {
    try {
      const data = await submitMail(req, 'portal.invite_contact', { ...req.body, ...req.params });
      return res.status(202).json({ success: true, data });
    } catch (err) {
      return sendRouteError(res, err);
    }
  });

  app.post("/api/customers/:customerId/contacts/:contactId/dev-stage18p-portal-setup", ...adminGuards, async (req, res) => {
    const parsed = z.object({ confirmDevFixtureSetup: z.literal(true) }).safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        success: false,
        code: "DEV_STAGE_18P_FIXTURE_CONFIRMATION_REQUIRED",
        message: "confirmDevFixtureSetup: true is required.",
      });
    }

    try {
      assertStage18PDevFixtureAccess({
        requestHost: req.get("host"),
        requestOrigin: req.get("origin"),
      });

      const [fixtureContact] = await db
        .select({
          customerId: customers.id,
          companyName: customers.companyName,
          contactId: customerContacts.id,
          email: customerContacts.email,
        })
        .from(customers)
        .innerJoin(customerContacts, and(eq(customerContacts.customerId, customers.id), eq(customerContacts.organizationId, customers.organizationId)))
        .where(and(
          eq(customers.id, req.params.customerId),
          eq(customers.organizationId, req.organizationId!),
          eq(customerContacts.id, req.params.contactId),
        ))
        .limit(1);

      if (!fixtureContact || !fixtureContact.email || !isStage18PDevFixtureCustomer(fixtureContact.companyName)) {
        return res.status(404).json({
          success: false,
          code: "DEV_STAGE_18P_FIXTURE_NOT_FOUND",
          message: "A labelled DEV Stage 18P fixture customer contact is required.",
        });
      }

      const access = await createCustomerPortalAccess({
        organizationId: req.organizationId!,
        customerId: fixtureContact.customerId,
        contactId: fixtureContact.contactId,
        actorUserId: getActorUserId(req),
        accessRole: "VIEWER",
        sendEmail: false,
        req,
      });

      const portalSetupUrl = (access as { portalSetupUrl?: string }).portalSetupUrl;
      if (!portalSetupUrl) {
        throw Object.assign(new Error("DEV fixture portal setup link was not created."), {
          status: 500,
          code: "DEV_STAGE_18P_FIXTURE_SETUP_FAILED",
        });
      }

      res.setHeader('Cache-Control', 'private, no-store');
      return res.status(201).json({
        success: true,
        data: {
          customerId: fixtureContact.customerId,
          contactId: fixtureContact.contactId,
          accessId: access.id,
          email: fixtureContact.email,
          portalSetupUrl,
        },
      });
    } catch (err) {
      return sendRouteError(res, err);
    }
  });

  app.post("/api/customer-portal-access/:accessId/resend-invite", ...adminGuards, async (req, res) => {
    try {
      const data = await submitMail(req, 'portal.resend_invite', { ...req.body, ...req.params });
      return res.status(202).json({ success: true, data });
    } catch (err) {
      return sendRouteError(res, err);
    }
  });

  app.post("/api/customer-portal-access/:accessId/cancel-invite", ...adminGuards, async (req, res) => {
    try {
      const access = await execute(req, 'portal.cancel-invite', { ...req.body, ...req.params });
      return res.json({ success: true, data: access });
    } catch (err) {
      return sendRouteError(res, err);
    }
  });

  app.post("/api/customer-portal-access/:accessId/suspend", ...adminGuards, async (req, res) => {
    try {
      const access = await execute(req, 'portal.suspend', { ...req.body, ...req.params });
      return res.json({ success: true, data: access });
    } catch (err) {
      return sendRouteError(res, err);
    }
  });

  app.post("/api/customer-portal-access/:accessId/disable", ...adminGuards, async (req, res) => {
    try {
      const access = await execute(req, 'portal.disable', { ...req.body, ...req.params });
      return res.json({ success: true, data: access });
    } catch (err) {
      return sendRouteError(res, err);
    }
  });

  app.post("/api/customer-portal-access/:accessId/activate", ...adminGuards, async (req, res) => {
    try {
      const access = await execute(req, 'portal.activate', { ...req.body, ...req.params });
      return res.json({ success: true, data: access });
    } catch (err) {
      return sendRouteError(res, err);
    }
  });

  app.post("/api/customer-portal-access/:accessId/reset-password", ...adminGuards, async (req, res) => {
    try {
      const data = await submitMail(req, 'portal.reset_password', { ...req.body, ...req.params });
      return res.status(202).json({ success: true, data });
    } catch (err) {
      return sendRouteError(res, err);
    }
  });
}
