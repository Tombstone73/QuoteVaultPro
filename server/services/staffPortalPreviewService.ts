import type { Request } from "express";
import { randomUUID } from 'node:crypto';
import { and, eq, sql } from "drizzle-orm";

import { db } from "../db";
import { auditLogs, customers, organizations, userOrganizations, users } from "@shared/schema";
import { isPortalCustomerIdentity } from "./customerPortalAccessService";

export const STAFF_PORTAL_PREVIEW_TTL_MS = 30 * 60 * 1000;
/** V1 grants this narrowly scoped capability through the explicit platform-developer profile flag. */
export const PORTAL_PREVIEW_PAYMENT_EXECUTE = "portal.preview.payment.execute";

export type StaffPortalPreviewSessionState = "ACTIVE";

export type StaffPortalPreviewSession = {
  instanceId?: string; // Older, still-active browser previews have only their start/expiry pair.
  state: StaffPortalPreviewSessionState;
  actorUserId: string;
  organizationId: string;
  customerId: string;
  customerName: string;
  startedAt: string;
  expiresAt: string;
  returnTo: string;
};

export type StaffPortalPreviewCustomer = Pick<
  typeof customers.$inferSelect,
  "id" | "organizationId" | "companyName" | "email" | "productVisibilityMode" |
  "pricingTier" | "defaultDiscountPercent" | "defaultMarkupPercent" | "defaultMarginPercent"
>;

declare module "express-session" {
  interface SessionData {
    staffPortalPreview?: StaffPortalPreviewSession;
  }
}

export function canStartStaffPortalPreview(user: unknown): boolean {
  const candidate = user as { id?: string } | null | undefined;
  return Boolean(candidate?.id) && !isPortalCustomerIdentity(user);
}

export function isStaffPortalPreviewExpired(
  preview: StaffPortalPreviewSession | null | undefined,
  now: Date = new Date(),
): boolean {
  if (!preview || preview.state !== "ACTIVE") return true;
  const expiresAt = new Date(preview.expiresAt).getTime();
  return !Number.isFinite(expiresAt) || expiresAt <= now.getTime();
}

export function isCustomerInPreviewOrganization(
  customer: Pick<StaffPortalPreviewCustomer, "organizationId"> | null | undefined,
  organizationId: string,
): boolean {
  return Boolean(customer?.organizationId && customer.organizationId === organizationId);
}

export function isStaffPortalPreviewReadMethod(method: string): boolean {
  const normalized = method.toUpperCase();
  return normalized === "GET" || normalized === "HEAD";
}

export function isStaffPortalPreviewPaymentActor(input: {
  preview: StaffPortalPreviewSession | null | undefined;
  user: unknown;
  organizationId: string | undefined;
  customerId: string | undefined;
  isPlatformDeveloper: boolean;
  hasActiveOrganizationMembership: boolean;
}): boolean {
  const user = input.user as { id?: string } | null | undefined;
  const preview = input.preview;
  return Boolean(
    preview && !isStaffPortalPreviewExpired(preview) && canStartStaffPortalPreview(user) &&
    user?.id === preview.actorUserId && input.organizationId === preview.organizationId &&
    input.customerId === preview.customerId && input.isPlatformDeveloper &&
    input.hasActiveOrganizationMembership,
  );
}

/** Read without reloading or saving the browser request: another tab can end or replace its preview. */
export async function currentStoredPreview(req: Request, expected: StaffPortalPreviewSession, requireLogin = false) {
  if (!req.sessionID || !req.sessionStore || isStaffPortalPreviewExpired(expected)) return null;
  const session = await new Promise<import('express-session').SessionData | null | undefined>((resolve,reject) =>
    req.sessionStore.get(req.sessionID,(err,value) => err ? reject(err) : resolve(value)));
  const current = session?.staffPortalPreview;
  if (requireLogin) {
    const login = (session as {passport?: {user?: string | {id?: string; claims?: {sub?: string}}}} | null)?.passport?.user;
    const id = typeof login === 'string' ? login : login?.id ?? login?.claims?.sub;
    if (id !== expected.actorUserId || (typeof login === 'object' && login?.claims?.sub && login.claims.sub !== id)) return null;
  }
  return current && !session?.developerPortalImpersonation && !isStaffPortalPreviewExpired(current) &&
    current.actorUserId === expected.actorUserId && current.organizationId === expected.organizationId && current.customerId === expected.customerId &&
    current.instanceId === expected.instanceId && current.startedAt === expected.startedAt && current.expiresAt === expected.expiresAt ? current : null;
}

/** Fresh DB authority: a tenant admin label or session-cached developer flag is insufficient. */
export async function canExecuteStaffPortalPreviewPayment(req: Request): Promise<boolean> {
  const preview = req.staffPortalPreview;
  const user = req.user as { id?: string } | undefined;
  if (!preview || !user?.id || !req.organizationId || !req.portalCustomerId || !await currentStoredPreview(req, preview, true)) return false;
  const [authority] = await db.select({
    isPlatformDeveloper: users.isPlatformDeveloper,
    accountType: users.accountType,
    role: users.role,
    membershipActive: sql<boolean>`user_organizations.is_active`,
    deleteState: organizations.deleteState,
    isArchived: organizations.isArchived,
  }).from(users)
    .innerJoin(userOrganizations, and(
      eq(userOrganizations.userId, users.id),
      eq(userOrganizations.organizationId, preview.organizationId),
    ))
    .innerJoin(organizations, eq(organizations.id, userOrganizations.organizationId))
    .where(eq(users.id, user.id)).limit(1);
  return isStaffPortalPreviewPaymentActor({
    preview, user, organizationId: req.organizationId, customerId: req.portalCustomerId,
    isPlatformDeveloper: authority?.isPlatformDeveloper === true && !isPortalCustomerIdentity(authority),
    hasActiveOrganizationMembership: authority?.membershipActive === true && authority?.deleteState === "active" && authority?.isArchived === false,
  });
}

export function sanitizeStaffPortalPreviewReturnTo(value: unknown, customerId: string): string {
  const fallback = `/customers/${encodeURIComponent(customerId)}`;
  const candidate = typeof value === "string" ? value.trim() : "";
  if (!candidate || !candidate.startsWith("/") || candidate.startsWith("//") || /[\\\x00-\x1f\x7f]/.test(candidate)) return fallback;
  if (candidate.startsWith("/portal")) return fallback;
  return candidate;
}

export function buildStaffPortalPreviewSession(input: {
  actorUserId: string;
  organizationId: string;
  customerId: string;
  customerName: string;
  returnTo?: string | null;
  now?: Date;
}): StaffPortalPreviewSession {
  const now = input.now ?? new Date();
  const expiresAt = new Date(now.getTime() + STAFF_PORTAL_PREVIEW_TTL_MS);

  return {
    instanceId: randomUUID(),
    state: "ACTIVE",
    actorUserId: input.actorUserId,
    organizationId: input.organizationId,
    customerId: input.customerId,
    customerName: input.customerName,
    startedAt: now.toISOString(),
    expiresAt: expiresAt.toISOString(),
    returnTo: sanitizeStaffPortalPreviewReturnTo(input.returnTo, input.customerId),
  };
}

export async function loadCustomerForStaffPortalPreview(
  organizationId: string,
  customerId: string,
  actorUserId: string,
  store: Pick<typeof db, 'select'> = db,
): Promise<StaffPortalPreviewCustomer | null> {
  const [customer] = await store
    .select({
      id: customers.id,
      organizationId: customers.organizationId,
      companyName: customers.companyName,
        email: customers.email,
        productVisibilityMode: customers.productVisibilityMode,
        pricingTier: customers.pricingTier,
        defaultDiscountPercent: customers.defaultDiscountPercent,
        defaultMarkupPercent: customers.defaultMarkupPercent,
        defaultMarginPercent: customers.defaultMarginPercent,
    })
    .from(customers)
    .innerJoin(userOrganizations, eq(userOrganizations.organizationId, customers.organizationId))
    .innerJoin(organizations, eq(organizations.id, customers.organizationId))
    .where(and(eq(customers.id, customerId), eq(customers.organizationId, organizationId),
      eq(userOrganizations.userId, actorUserId), sql`user_organizations.is_active = true`,
      eq(organizations.deleteState, 'active'), eq(organizations.isArchived, false)))
    .limit(1);

  return customer ?? null;
}

export async function writeStaffPortalPreviewAudit(input: {
  req?: Request;
  actionType: "STAFF_PORTAL_PREVIEW_STARTED" | "STAFF_PORTAL_PREVIEW_ENDED" | "STAFF_PORTAL_PREVIEW_EXPIRED";
  actorUserId: string;
  organizationId: string;
  customerId: string;
  customerName: string;
  startedAt?: string;
  expiresAt?: string;
}, store: Pick<typeof db,'insert'> = db): Promise<void> {
  const actor = input.req?.user as any;
  const userName = `${actor?.firstName || ""} ${actor?.lastName || ""}`.trim() || actor?.email || null;

  await store.insert(auditLogs).values({
    organizationId: input.organizationId,
    userId: input.actorUserId,
    userName,
    actionType: input.actionType,
    entityType: "staff_portal_preview_session",
    entityId: input.customerId,
    entityName: input.customerName,
    description: `Staff portal preview ${input.actionType.replace("STAFF_PORTAL_PREVIEW_", "").toLowerCase()} for ${input.customerName}`,
    newValues: {
      customerId: input.customerId,
      startedAt: input.startedAt ?? null,
      expiresAt: input.expiresAt ?? null,
    },
    ipAddress: input.req?.ip,
    userAgent: input.req?.get?.("user-agent"),
  });
}

export async function saveRequestSession(req: Request): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    req.session.save((error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

export async function startStaffPortalPreview(input: {
  req: Request;
  actorUserId: string;
  organizationId: string;
  customerId: string;
  returnTo?: string | null;
}): Promise<StaffPortalPreviewSession> {
  const customer = await loadCustomerForStaffPortalPreview(input.organizationId, input.customerId, input.actorUserId);
  if (!customer || !isCustomerInPreviewOrganization(customer, input.organizationId)) {
    throw Object.assign(new Error("Customer is not available in the active organization"), {
      status: 403,
      code: "STAFF_PORTAL_PREVIEW_CUSTOMER_SCOPE_DENIED",
    });
  }

  const preview = buildStaffPortalPreviewSession({
    actorUserId: input.actorUserId,
    organizationId: input.organizationId,
    customerId: customer.id,
    customerName: customer.companyName,
    returnTo: input.returnTo,
  });

  input.req.session.staffPortalPreview = preview;
  await writeStaffPortalPreviewAudit({
    req: input.req,
    actionType: "STAFF_PORTAL_PREVIEW_STARTED",
    actorUserId: input.actorUserId,
    organizationId: input.organizationId,
    customerId: customer.id,
    customerName: customer.companyName,
    startedAt: preview.startedAt,
    expiresAt: preview.expiresAt,
  });
  await saveRequestSession(input.req);

  return preview;
}

export async function endStaffPortalPreview(
  req: Request,
  actionType: "STAFF_PORTAL_PREVIEW_ENDED" | "STAFF_PORTAL_PREVIEW_EXPIRED" = "STAFF_PORTAL_PREVIEW_ENDED",
): Promise<StaffPortalPreviewSession | null> {
  const preview = req.session.staffPortalPreview ?? null;
  if (!preview) return null;

  delete req.session.staffPortalPreview;
  await writeStaffPortalPreviewAudit({
    req,
    actionType,
    actorUserId: preview.actorUserId,
    organizationId: preview.organizationId,
    customerId: preview.customerId,
    customerName: preview.customerName,
    startedAt: preview.startedAt,
    expiresAt: preview.expiresAt,
  });
  await saveRequestSession(req);

  return preview;
}

export async function resolveActiveStaffPortalPreview(req: Request): Promise<{
  preview: StaffPortalPreviewSession;
  customer: StaffPortalPreviewCustomer;
} | null> {
  const user = req.user as any;
  const preview = req.session.staffPortalPreview;

  if (!preview) return null;
  if (!canStartStaffPortalPreview(user) || preview.actorUserId !== user.id) {
    await endStaffPortalPreview(req, "STAFF_PORTAL_PREVIEW_ENDED");
    return null;
  }

  if (isStaffPortalPreviewExpired(preview)) {
    await endStaffPortalPreview(req, "STAFF_PORTAL_PREVIEW_EXPIRED");
    throw Object.assign(new Error("Staff portal preview has expired"), {
      status: 403,
      code: "STAFF_PORTAL_PREVIEW_EXPIRED",
    });
  }

  const customer = await loadCustomerForStaffPortalPreview(preview.organizationId, preview.customerId, user.id);
  if (!customer) {
    await endStaffPortalPreview(req, "STAFF_PORTAL_PREVIEW_ENDED");
    throw Object.assign(new Error("Staff portal preview customer is no longer available"), {
      status: 403,
      code: "STAFF_PORTAL_PREVIEW_CUSTOMER_SCOPE_DENIED",
    });
  }

  return { preview, customer };
}
