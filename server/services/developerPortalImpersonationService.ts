import type { Request } from "express";
import { createHash } from "node:crypto";
import { and, desc, eq, sql } from "drizzle-orm";
import { db } from "../db";
import { auditLogs, customerContactLinks, customerContacts, customerPortalAccess, customers, organizations, userOrganizations, users } from "@shared/schema";
import { getActivePortalContext, isPortalCustomerIdentity } from "./customerPortalAccessService";

function safeReturnTo(value: string | null | undefined, customerId: string): string {
  const fallback = `/customers/${encodeURIComponent(customerId)}`;
  const candidate = value?.trim() ?? "";
  return candidate === fallback || candidate.startsWith(`${fallback}?`) ? candidate : fallback;
}

async function saveRequestSession(req: Request): Promise<void> {
  await new Promise<void>((resolve, reject) => req.session.save((error) => error ? reject(error) : resolve()));
}

export const DEVELOPER_PORTAL_IMPERSONATION_TTL_MS = 15 * 60 * 1000;

export type DeveloperPortalImpersonation = {
  actorUserId: string;
  organizationId: string;
  customerId: string;
  accessId: string;
  targetUserId: string;
  roleAtStart: string;
  targetEmail: string;
  targetContactId: string;
  startedAt: string;
  expiresAt: string;
  returnTo: string;
};

declare module "express-session" {
  interface SessionData {
    developerPortalImpersonation?: DeveloperPortalImpersonation;
  }
}

export class DeveloperPortalImpersonationError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}

function denied(code: string, message: string, status = 403): never {
  throw new DeveloperPortalImpersonationError(status, code, message);
}

export async function auditDeveloperPortalImpersonation(req: Request, marker: DeveloperPortalImpersonation, actionType: string, details: Record<string, unknown> = {}): Promise<void> {
  await db.insert(auditLogs).values({
    organizationId: marker.organizationId,
    userId: marker.actorUserId,
    actionType,
    entityType: "customer_portal_impersonation",
    entityId: marker.accessId,
    description: `Developer portal diagnostic ${actionType.toLowerCase().replaceAll("_", " ")}`,
    newValues: {
      customerId: marker.customerId,
      portalAccessId: marker.accessId,
      targetUserId: marker.targetUserId,
      startedAt: marker.startedAt,
      expiresAt: marker.expiresAt,
      ...details,
    },
    ipAddress: req.ip,
    userAgent: req.get?.("user-agent"),
  });
}

export async function developerMembershipRole(actorUserId: string, organizationId: string) {
  const [row] = await db.select({
    accountType: users.accountType,
    isPlatformDeveloper: users.isPlatformDeveloper,
    userRole: users.role,
    membershipRole: userOrganizations.role,
    status: organizations.status,
    membershipActive: sql<boolean>`user_organizations.is_active`,
    deleteState: organizations.deleteState,
    isArchived: organizations.isArchived,
  }).from(users)
    .innerJoin(userOrganizations, and(eq(userOrganizations.userId, users.id), eq(userOrganizations.organizationId, organizationId)))
    .innerJoin(organizations, eq(organizations.id, userOrganizations.organizationId))
    .where(eq(users.id, actorUserId)).limit(1);
  return row?.accountType === "INTERNAL_USER" && row.userRole !== 'customer' && row.isPlatformDeveloper === true && row.membershipActive === true && row.deleteState === "active" && row.isArchived === false && ['active', 'trial'].includes(row.status) ? row.membershipRole : null;
}

export async function activeDeveloperMembership(actorUserId: string, organizationId: string) {
  return !!await developerMembershipRole(actorUserId, organizationId);
}

type Selection = Pick<typeof customerPortalAccess.$inferSelect, 'id'|'userId'|'email'|'contactId'|'status'|'accessRole'|'customerId'|'organizationId'>;
export function diagnosticSelectionRevision(actorId: string, row: Selection) {
  return createHash('sha256').update(JSON.stringify([actorId, row.organizationId, row.customerId, row.id, row.contactId, row.userId, row.email, row.accessRole, row.status])).digest('hex');
}

export async function listDiagnosticSelections(organizationId: string, customerId: string) {
  const rows = await db.select({ access: customerPortalAccess }).from(customerPortalAccess)
    .innerJoin(customers, and(eq(customers.id, customerPortalAccess.customerId), eq(customers.organizationId, organizationId)))
    .where(and(eq(customerPortalAccess.organizationId, organizationId), eq(customerPortalAccess.customerId, customerId)))
    .orderBy(desc(customerPortalAccess.createdAt));
  return rows.map(row => row.access);
}

export function ownsDiagnostic(req: Request, marker: DeveloperPortalImpersonation) {
  const user = req.user as { id?: string; claims?: {sub?: string} } | undefined;
  return !!user?.id && user.id === marker.actorUserId && (!user.claims?.sub || user.claims.sub === user.id) && !isPortalCustomerIdentity(user) && (!req.organizationId || req.organizationId === marker.organizationId);
}

export async function auditDeniedDeveloperPortalImpersonation(req: Request, reason: string): Promise<void> {
  const actorUserId = (req.user as { id?: string } | undefined)?.id;
  if (!actorUserId || !req.organizationId) return;
  await db.insert(auditLogs).values({
    organizationId: req.organizationId,
    userId: actorUserId,
    actionType: "DEVELOPER_PORTAL_IMPERSONATION_DENIED",
    entityType: "customer_portal_impersonation",
    description: "Developer portal diagnostic access denied",
    newValues: { reason },
    ipAddress: req.ip,
    userAgent: req.get?.("user-agent"),
  });
}

// portalContext replaces req.user with the selected portal login after resolution.
// Preserve the authenticated principal independently; never reconstruct it from the marker.
const authenticatedDiagnosticUsers = new WeakMap<Request, NonNullable<Request['user']>>();
export function authenticatedDiagnosticUser(req:Request) { return authenticatedDiagnosticUsers.get(req); }

export async function resolveDeveloperPortalImpersonation(req: Request, marker: DeveloperPortalImpersonation) {
  if (!ownsDiagnostic(req, marker)) denied("IMPERSONATION_ACTOR_DENIED", "Developer session is unavailable.");
  if (!Number.isFinite(Date.parse(marker.expiresAt)) || Date.parse(marker.expiresAt) <= Date.now()) denied("IMPERSONATION_EXPIRED", "Customer diagnostic session expired.");
  if (!await activeDeveloperMembership(marker.actorUserId, marker.organizationId)) denied("IMPERSONATION_ACTOR_DENIED", "Developer access is no longer available.");
  const target = await resolveDiagnosticTarget(marker);
  if (target.access.accessRole !== marker.roleAtStart) denied('IMPERSONATION_SELECTION_CHANGED', 'Review the changed customer login again.', 409);
  authenticatedDiagnosticUsers.set(req,req.user!);
  return target;
}

export async function resolveDiagnosticTarget(marker: Pick<DeveloperPortalImpersonation, 'accessId'|'customerId'|'organizationId'|'targetUserId'|'targetEmail'|'targetContactId'>) {
  const [target] = await db.select({ access: customerPortalAccess, user: {id: users.id, email: users.email, firstName: users.firstName, lastName: users.lastName, role: users.role, accountType: users.accountType}, contact: customerContacts })
    .from(customerPortalAccess)
    .innerJoin(users, eq(users.id, customerPortalAccess.userId))
    .innerJoin(customerContacts, eq(customerContacts.id, customerPortalAccess.contactId))
    .innerJoin(customerContactLinks, and(
      eq(customerContactLinks.organizationId, customerPortalAccess.organizationId),
      eq(customerContactLinks.customerId, customerPortalAccess.customerId),
      eq(customerContactLinks.contactId, customerPortalAccess.contactId),
    ))
    .where(and(
      eq(customerPortalAccess.id, marker.accessId),
      eq(customerPortalAccess.organizationId, marker.organizationId),
      eq(customerPortalAccess.customerId, marker.customerId),
      eq(customerPortalAccess.userId, marker.targetUserId),
      eq(customerPortalAccess.status, "ACTIVE"),
      eq(customerContacts.organizationId, marker.organizationId),
      eq(customerContacts.status, "active"),
      eq(customerContactLinks.status, "active"),
    )).limit(1);
  if (!target || !isPortalCustomerIdentity(target.user) || target.access.contactId !== marker.targetContactId || !marker.targetEmail ||
      [target.access.email, target.contact.email, target.user.email].some(email => email?.trim().toLowerCase() !== marker.targetEmail)) denied("IMPERSONATION_TARGET_INACTIVE", "The selected customer login is no longer active.");
  const canonical = await getActivePortalContext(marker.targetUserId);
  if (!canonical || canonical.access.id !== marker.accessId || canonical.customer.id !== marker.customerId || canonical.customer.organizationId !== marker.organizationId) {
    denied("IMPERSONATION_TARGET_INACTIVE", "The selected customer login is no longer active.");
  }
  return { ...target, customer: canonical.customer, contactName: `${target.contact.firstName} ${target.contact.lastName}`.trim() || target.access.displayName || target.access.email };
}

export async function startDeveloperPortalImpersonation(req: Request, customerId: string, accessId: string, selectionRevision: string, returnTo?: string | null) {
  const actor = req.user as { id?: string } | undefined;
  const organizationId = req.organizationId;
  if (!actor?.id || !organizationId || isPortalCustomerIdentity(actor)) denied("IMPERSONATION_ACTOR_DENIED", "Developer session is unavailable.");
  if (req.session.staffPortalPreview || req.session.developerPortalImpersonation) denied("IMPERSONATION_SESSION_CONFLICT", "Exit the current portal view before logging in as a customer.", 409);
  if (!await activeDeveloperMembership(actor.id, organizationId)) denied("IMPERSONATION_ACTOR_DENIED", "Developer access is required.");
  const marker: DeveloperPortalImpersonation = {
    actorUserId: actor.id, organizationId, customerId, accessId, targetUserId: "", roleAtStart: "", targetEmail: "", targetContactId: "",
    startedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + DEVELOPER_PORTAL_IMPERSONATION_TTL_MS).toISOString(),
    returnTo: safeReturnTo(returnTo, customerId),
  };
  const [access] = await db.select({ access: customerPortalAccess })
    .from(customerPortalAccess).innerJoin(customers, and(eq(customers.id, customerPortalAccess.customerId), eq(customers.organizationId, organizationId)))
    .where(and(eq(customerPortalAccess.id, accessId), eq(customerPortalAccess.customerId, customerId), eq(customerPortalAccess.organizationId, organizationId), eq(customerPortalAccess.status, "ACTIVE"))).limit(1);
  if (!access?.access.userId || !access.access.contactId) denied("IMPERSONATION_TARGET_INACTIVE", "Select an active customer portal login.");
  marker.targetUserId = access.access.userId;
  marker.roleAtStart = access.access.accessRole;
  marker.targetEmail = access.access.email.trim().toLowerCase();
  marker.targetContactId = access.access.contactId;
  const target = await resolveDeveloperPortalImpersonation(req, marker);
  if (selectionRevision !== diagnosticSelectionRevision(actor.id, target.access)) denied('IMPERSONATION_SELECTION_CHANGED', 'Review the selected customer login again.', 409);
  await auditDeveloperPortalImpersonation(req, marker, "DEVELOPER_PORTAL_IMPERSONATION_STARTED");
  req.session.developerPortalImpersonation = marker;
  await saveRequestSession(req);
  return { marker, target };
}

export async function endDeveloperPortalImpersonation(req: Request, reason: "ENDED" | "EXPIRED" | "REVOKED" = "ENDED") {
  const marker = req.session.developerPortalImpersonation;
  if (!marker) return null;
  if (!ownsDiagnostic(req, marker)) denied('IMPERSONATION_ACTOR_DENIED', 'Developer session is unavailable.');
  delete req.session.developerPortalImpersonation;
  await saveRequestSession(req);
  await auditDeveloperPortalImpersonation(req, marker, `DEVELOPER_PORTAL_IMPERSONATION_${reason}`);
  return marker;
}
