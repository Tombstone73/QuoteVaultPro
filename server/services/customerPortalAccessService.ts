import type { Request } from "express";
import bcrypt from "bcryptjs";
import crypto from "crypto";
import { and, desc, eq, isNull, ne, sql } from "drizzle-orm";
import { db } from "../db";
import type { StaffOperationTransaction } from '../operations';
import { emailService } from "../emailService";
import { getPublicWebOrigin } from "../lib/appRuntimeConfig";
import { sha256Hex } from "../lib/tokenHash";
import { sanitizePortalReturnTarget } from "../../shared/portalReturnTarget";
import { defaultPortalRole, isPortalRole, type PortalRole } from "../../shared/portalPermissions";
import {
  auditLogs,
  authIdentities,
  customerContacts,
  customerContactLinks,
  customerPortalAccess,
  customerPortalCompanySettings,
  customerPortalInviteTokens,
  customers,
  passwordResetTokens,
  users,
  userOrganizations,
  type CustomerPortalAccessStatus,
} from "@shared/schema";

/** Canonical lifetime for every customer-portal activation invitation. */
export const PORTAL_INVITE_TTL_HOURS = 7 * 24;
export const PORTAL_INVITE_TTL_MS = PORTAL_INVITE_TTL_HOURS * 60 * 60 * 1000;

export function getPortalInviteExpiry(now = new Date()): Date {
  return new Date(now.getTime() + PORTAL_INVITE_TTL_MS);
}

/** Matches the canonical contact-email normalization used by portal onboarding. */
export function normalizePortalEmail(value: unknown): string | null {
  const email = String(value ?? "").trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : null;
}

const VALID_TRANSITIONS: Record<CustomerPortalAccessStatus, CustomerPortalAccessStatus[]> = {
  DISABLED: ["PENDING_INVITE"],
  PENDING_INVITE: ["ACTIVE", "DISABLED"],
  ACTIVE: ["SUSPENDED", "DISABLED"],
  SUSPENDED: ["ACTIVE"],
};

export function assertCustomerPortalTransition(
  from: CustomerPortalAccessStatus,
  to: CustomerPortalAccessStatus,
): void {
  if (!VALID_TRANSITIONS[from]?.includes(to)) {
    throw Object.assign(new Error(`Invalid portal access transition ${from} -> ${to}`), {
      status: 409,
      code: "INVALID_PORTAL_ACCESS_TRANSITION",
    });
  }
}

export function isPortalCustomerIdentity(user: unknown): boolean {
  const candidate = user as { accountType?: string; role?: string } | null | undefined;
  return candidate?.accountType === "PORTAL_CUSTOMER" || candidate?.role === "customer";
}

export function isAllowedPortalCustomerApiPath(path: string): boolean {
  if (path === "/api/portal/preview" || path.startsWith("/api/portal/preview/")) {
    return false;
  }

  return (
    path === "/api/auth/session" ||
    path === "/api/auth/logout" ||
    path === "/api/auth/forgot-password" ||
    path === "/api/auth/reset-password" ||
    path === "/api/customer-portal/request-access" ||
    path === "/api/customer-portal/invites/preview" ||
    path === "/api/customer-portal/invites/accept" ||
    path === "/api/portal" ||
    path.startsWith("/api/portal/")
  );
}

function makeInviteToken(): string {
  return crypto.randomBytes(32).toString("hex");
}

export function getPortalInviteUrl(rawToken: string, returnTo?: string): string {
  const configuredBaseUrl = getPublicWebOrigin();
  let baseUrl = "https://www.printershero.com";
  try {
    if (configuredBaseUrl && new URL(configuredBaseUrl).protocol === "https:") baseUrl = configuredBaseUrl;
  } catch {
    // Fall back to the known HTTPS production entry point instead of sending
    // a token over a non-secure or malformed configured origin.
  }
  const target = sanitizePortalReturnTarget(returnTo);
  return `${baseUrl.replace(/\/$/, "")}/accept-invite?token=${encodeURIComponent(rawToken)}&kind=portal&returnTo=${encodeURIComponent(target)}`;
}

function getResetUrl(rawToken: string): string {
  const baseUrl = getPublicWebOrigin() || "https://www.printershero.com";
  return `${baseUrl.replace(/\/$/, "")}/reset-password?token=${encodeURIComponent(rawToken)}`;
}

function getActorMeta(req?: Request) {
  return {
    ipAddress: req?.ip,
    userAgent: req?.get?.("user-agent"),
  };
}

async function writePortalAudit(input: {
  organizationId: string;
  actorUserId?: string | null;
  actionType: string;
  description: string;
  accessId?: string | null;
  customerId?: string | null;
  contactId?: string | null;
  targetUserId?: string | null;
  req?: Request;
  metadata?: Record<string, unknown>;
  tx?: StaffOperationTransaction;
  actorMeta?: { ipAddress?: string | null; userAgent?: string | null };
}) {
  await (input.tx ?? db).insert(auditLogs).values({
    organizationId: input.organizationId,
    userId: input.actorUserId ?? null,
    actionType: input.actionType,
    entityType: "customer_portal_access",
    entityId: input.accessId ?? null,
    description: input.description,
    newValues: {
      customerId: input.customerId ?? null,
      contactId: input.contactId ?? null,
      targetUserId: input.targetUserId ?? null,
      ...(input.metadata ?? {}),
    },
    ...(input.actorMeta ?? getActorMeta(input.req)),
  });
}

async function createInviteToken(input: {
  tx?: StaffOperationTransaction;
  accessId: string;
  organizationId: string;
  actorUserId?: string | null;
}) {
  const rawToken = makeInviteToken();
  const expiresAt = getPortalInviteExpiry();

  const store = input.tx ?? db;
  await store
    .update(customerPortalInviteTokens)
    .set({ revokedAt: new Date() })
    .where(
      and(
        eq(customerPortalInviteTokens.accessId, input.accessId),
        isNull(customerPortalInviteTokens.usedAt),
        isNull(customerPortalInviteTokens.revokedAt),
      ),
    );

  const [token] = await store
    .insert(customerPortalInviteTokens)
    .values({
      accessId: input.accessId,
      organizationId: input.organizationId,
      tokenHash: sha256Hex(rawToken),
      expiresAt,
      sentAt: new Date(),
      createdByUserId: input.actorUserId ?? null,
    })
    .returning();

  return { rawToken, token };
}

async function sendPortalInviteEmail(
  access: typeof customerPortalAccess.$inferSelect,
  rawToken: string,
  options: { selfService?: boolean } = {},
) {
  const inviteUrl = getPortalInviteUrl(rawToken);
  await emailService.sendEmail(access.organizationId, {
    to: access.email,
    subject: "Your PrintersHero customer portal invite",
    html: `
      <p>Hello${access.displayName ? ` ${access.displayName}` : ""},</p>
      <p>${options.selfService ? "You requested access to your PrintersHero customer portal." : "You have been invited to access your PrintersHero customer portal."}</p>
      <p><a href="${inviteUrl}">Accept your invite and set your password</a></p>
      <p>This link is valid for 7 days and can only be used once.</p>
      ${options.selfService ? "<p>If you did not request this access link, you can safely ignore this email.</p>" : ""}
    `,
  });
}

async function handlePortalInviteSendFailure(input: {
  access: typeof customerPortalAccess.$inferSelect;
  actorUserId?: string | null;
  req?: Request;
  error: unknown;
}) {
  const now = new Date();
  await db
    .update(customerPortalInviteTokens)
    .set({ revokedAt: now })
    .where(
      and(
        eq(customerPortalInviteTokens.accessId, input.access.id),
        isNull(customerPortalInviteTokens.usedAt),
        isNull(customerPortalInviteTokens.revokedAt),
      ),
    );

  await db
    .update(customerPortalAccess)
    .set({
      status: "DISABLED",
      disabledAt: now,
      updatedAt: now,
      updatedByUserId: input.actorUserId ?? null,
    })
    .where(eq(customerPortalAccess.id, input.access.id));

  await writePortalAudit({
    organizationId: input.access.organizationId,
    actorUserId: input.actorUserId,
    actionType: "PORTAL_INVITE_SEND_FAILED",
    description: `Portal invite delivery failed for ${input.access.email}`,
    accessId: input.access.id,
    customerId: input.access.customerId,
    contactId: input.access.contactId,
    targetUserId: input.access.userId,
    req: input.req,
    metadata: {
      errorMessage: input.error instanceof Error ? input.error.message : String(input.error),
    },
  });

  throw Object.assign(new Error("Portal invite email could not be sent. Portal access was not activated."), {
    status: 502,
    code: "PORTAL_INVITE_EMAIL_FAILED",
    cause: input.error,
  });
}

export async function listCustomerPortalAccess(organizationId: string, customerId: string) {
  return db
    .select()
    .from(customerPortalAccess)
    .where(and(eq(customerPortalAccess.organizationId, organizationId), eq(customerPortalAccess.customerId, customerId)))
    .orderBy(desc(customerPortalAccess.createdAt));
}

export async function changeCustomerPortalRole(input: { organizationId: string; customerId: string; accessId: string; actorUserId: string; role: PortalRole; expectedRole: PortalRole; req?: Request; tx?: StaffOperationTransaction; actorMeta?: { ipAddress?: string | null; userAgent?: string | null } }) {
  if (!isPortalRole(input.role) || !isPortalRole(input.expectedRole)) throw Object.assign(new Error('Invalid portal role.'), { status: 400 });
  const change = async (tx: StaffOperationTransaction) => {
    const [actor] = await tx.select({ role: userOrganizations.role, accountType: users.accountType, userRole: users.role })
      .from(userOrganizations).innerJoin(users, eq(users.id, userOrganizations.userId))
      .where(and(eq(userOrganizations.organizationId, input.organizationId), eq(userOrganizations.userId, input.actorUserId), sql`user_organizations.is_active = true`)).limit(1);
    if (!actor || !['owner', 'admin'].includes(actor.role) || isPortalCustomerIdentity({ accountType: actor.accountType, role: actor.userRole })) {
      throw Object.assign(new Error('Organization Owner or Admin access is required.'), { status: 403 });
    }
    const [access] = await tx.select().from(customerPortalAccess).where(and(
      eq(customerPortalAccess.id, input.accessId), eq(customerPortalAccess.organizationId, input.organizationId), eq(customerPortalAccess.customerId, input.customerId),
    )).for('update');
    if (!access) throw Object.assign(new Error('Portal access not found for this customer.'), { status: 404 });
    if (access.accessRole !== input.expectedRole) throw Object.assign(new Error('The role changed since this dialog opened. Refresh and review the current role.'), { status: 409 });
    if (access.accessRole === input.role) return access;
    const now = new Date();
    const [updated] = await tx.update(customerPortalAccess).set({ accessRole: input.role, updatedAt: now, updatedByUserId: input.actorUserId })
      .where(eq(customerPortalAccess.id, access.id)).returning();
    await tx.insert(auditLogs).values({ organizationId: input.organizationId, userId: input.actorUserId, actionType: 'PORTAL_ACCESS_ROLE_CHANGED',
      entityType: 'customer_portal_access', entityId: access.id, description: 'Customer portal role changed',
       oldValues: { accessRole: access.accessRole }, newValues: { customerId: access.customerId, contactId: access.contactId, targetUserId: access.userId, previousRole: access.accessRole, newRole: input.role, changedAt: now.toISOString() }, ...(input.actorMeta ?? getActorMeta(input.req)) });
    return updated;
  };
  return input.tx ? change(input.tx) : db.transaction(change);
}

export async function loadPortalInviteContact(input: { organizationId: string; customerId: string; contactId: string; tx?: StaffOperationTransaction }) {
  const store = input.tx ?? db;
  const [contact] = await store
    .select({
      id: customerContacts.id,
      customerId: customerContacts.customerId,
      firstName: customerContacts.firstName,
      lastName: customerContacts.lastName,
      email: customerContacts.email,
      organizationId: customers.organizationId,
      customerName: customers.companyName,
      portalAccessRole: customerContactLinks.portalAccessRole,
      hasOtherContacts: sql<boolean>`exists (
        select 1 from customer_contact_links sibling
        join customer_contacts sibling_contact on sibling_contact.id = sibling.contact_id
          and sibling_contact.organization_id = sibling.organization_id
        where sibling.organization_id = ${input.organizationId} and sibling.customer_id = ${input.customerId}
          and sibling.contact_id <> ${input.contactId} and sibling.status <> 'removed'
      )`,
    })
    .from(customerContactLinks)
    .innerJoin(customerContacts, and(eq(customerContacts.id, customerContactLinks.contactId), eq(customerContacts.organizationId, customerContactLinks.organizationId)))
    .innerJoin(customers, and(eq(customers.id, customerContactLinks.customerId), eq(customers.organizationId, customerContactLinks.organizationId)))
    .where(
      and(
        eq(customerContactLinks.contactId, input.contactId),
        eq(customerContactLinks.customerId, input.customerId),
        eq(customerContactLinks.organizationId, input.organizationId),
        ne(customerContactLinks.status, 'removed'),
      ),
    )
    .limit(1);

  if (!contact) {
    throw Object.assign(new Error("Customer contact not found."), { status: 404, code: "CONTACT_NOT_FOUND" });
  }

  if (!contact.email) {
    throw Object.assign(new Error("Contact email is required before portal access can be created."), {
      status: 400,
      code: "CONTACT_EMAIL_REQUIRED",
    });
  }

  return { ...contact, email: contact.email };
}

export async function createCustomerPortalAccess(input: {
  tx?: StaffOperationTransaction;
  organizationId: string;
  customerId: string;
  contactId: string;
  actorUserId?: string | null;
  accessRole?: PortalRole;
  sendEmail?: boolean;
  emailPurpose?: "staff_invite" | "self_service";
  returnTo?: string;
  req?: Request;
}) {
  if (input.accessRole !== undefined && !isPortalRole(input.accessRole)) throw Object.assign(new Error('Select a valid portal role.'), { status: 400, code: 'INVALID_PORTAL_ROLE' });
  const store = input.tx ?? db;
  const contact = await loadPortalInviteContact(input);
  const displayName = [contact.firstName, contact.lastName].filter(Boolean).join(" ").trim() || contact.customerName;
  const now = new Date();
  let access = (await store
    .select()
    .from(customerPortalAccess)
    .where(
      and(
        eq(customerPortalAccess.organizationId, input.organizationId),
        eq(customerPortalAccess.contactId, input.contactId),
      ),
    )
    .limit(1))[0];

  if (access) {
    if (access.customerId !== input.customerId) {
      throw Object.assign(new Error("This contact already has portal access for another company."), { status: 409, code: "PORTAL_ACCESS_CUSTOMER_MISMATCH" });
    }
    // Invoice emails may safely refresh an unaccepted setup token. This keeps
    // the same access record and revokes the older one-time token.
    // A first-time password request may safely resend an unaccepted setup
    // invite. The durable access identity remains the same and the prior
    // single-use token is revoked by createInviteToken below.
    if (access.status !== "PENDING_INVITE") {
      assertCustomerPortalTransition(access.status as CustomerPortalAccessStatus, "PENDING_INVITE");
    }
    [access] = await store
      .update(customerPortalAccess)
      .set({
        status: "PENDING_INVITE",
        email: contact.email,
        displayName,
        inviteSentAt: now,
        disabledAt: null,
        updatedAt: now,
        updatedByUserId: input.actorUserId,
      })
      .where(eq(customerPortalAccess.id, access.id))
      .returning();
  } else {
    [access] = await store
      .insert(customerPortalAccess)
      .values({
        organizationId: input.organizationId,
        customerId: input.customerId,
        contactId: input.contactId,
        status: "PENDING_INVITE",
        email: contact.email,
        displayName,
        accessRole: input.accessRole ?? contact.portalAccessRole ?? defaultPortalRole(contact.hasOtherContacts ? 1 : 0),
        inviteSentAt: now,
        createdByUserId: input.actorUserId,
        updatedByUserId: input.actorUserId,
      })
      .returning();
  }

  const { rawToken } = await createInviteToken({
    tx: input.tx,
    accessId: access.id,
    organizationId: input.organizationId,
    actorUserId: input.actorUserId,
  });

  if (input.sendEmail !== false) {
    try {
      await sendPortalInviteEmail(access, rawToken, { selfService: input.emailPurpose === "self_service" });
    } catch (error) {
      await handlePortalInviteSendFailure({
        access,
        actorUserId: input.actorUserId,
        req: input.req,
        error,
      });
    }
  }

  await writePortalAudit({
    organizationId: input.organizationId,
    actorUserId: input.actorUserId,
    actionType: "PORTAL_ACCESS_CREATED",
    tx: input.tx,
    description: `Portal access created for ${access.email}`,
    accessId: access.id,
    customerId: input.customerId,
    contactId: input.contactId,
    req: input.req,
  });
  if (input.sendEmail !== false) {
    await writePortalAudit({
      organizationId: input.organizationId,
      actorUserId: input.actorUserId,
      actionType: "PORTAL_INVITE_SENT",
      description: `Portal invite sent to ${access.email}`,
      accessId: access.id,
      customerId: input.customerId,
      contactId: input.contactId,
      req: input.req,
    });
  }

  return input.sendEmail === false ? { ...access, portalSetupUrl: getPortalInviteUrl(rawToken, input.returnTo) } : access;
}

/**
 * Prepares a secure setup link for the sole emailed contact of a customer.
 * It deliberately returns null for any ambiguous contact list.
 */
export type InvoiceEmailPortalDestination = {
  kind: "active" | "setup";
  url: string;
};

export async function resolveInvoiceEmailPortalDestination(input: {
  organizationId: string;
  customerId: string;
  recipientEmail: string;
  actorUserId?: string | null;
  returnTo?: string;
  req?: Request;
}): Promise<InvoiceEmailPortalDestination | null> {
  const recipientEmail = input.recipientEmail.trim().toLowerCase();
  if (!recipientEmail) return null;

  const contacts = (await db.select({
    contactId: customerContacts.id,
    email: customerContacts.email,
  })
    .from(customerContactLinks)
    .innerJoin(customerContacts, eq(customerContactLinks.contactId, customerContacts.id))
    .innerJoin(customers, eq(customerContactLinks.customerId, customers.id))
    .where(and(
      eq(customerContactLinks.organizationId, input.organizationId),
      eq(customerContactLinks.customerId, input.customerId),
      eq(customers.organizationId, input.organizationId),
      ne(customerContactLinks.status, "removed"),
    ))).filter((contact) => Boolean(contact.email?.trim()));

  const matchingContacts = contacts.filter((contact) => contact.email!.trim().toLowerCase() === recipientEmail);
  // An already-active portal contact can safely receive a portal link even
  // when the customer has multiple contacts. Automatic provisioning remains
  // deliberately limited to the one unambiguous contact case below.
  if (matchingContacts.length !== 1) return null;

  const [companySetting] = await db.select({ state: customerPortalCompanySettings.state })
    .from(customerPortalCompanySettings)
    .where(and(
      eq(customerPortalCompanySettings.organizationId, input.organizationId),
      eq(customerPortalCompanySettings.customerId, input.customerId),
    ))
    .limit(1);
  if (companySetting?.state === "suspended") return null;

  const [existing] = await db.select().from(customerPortalAccess).where(and(
    eq(customerPortalAccess.organizationId, input.organizationId),
    eq(customerPortalAccess.contactId, matchingContacts[0].contactId),
  )).limit(1);
  if (existing && existing.customerId !== input.customerId) return null;
  if (existing?.status === "ACTIVE") return { kind: "active", url: getPortalLoginUrl() };
  if (existing?.status === "SUSPENDED" || existing?.status === "DISABLED") return null;

  // Default-on access permits every valid canonical contact. The recipient
  // still must map to exactly one contact above; a multi-contact company is
  // not itself an authorization failure.
  const access = await createCustomerPortalAccess({
    organizationId: input.organizationId,
    customerId: input.customerId,
    contactId: matchingContacts[0].contactId,
    actorUserId: input.actorUserId,
    sendEmail: false,
    returnTo: input.returnTo,
    req: input.req,
  });
  const portalSetupUrl = "portalSetupUrl" in access ? access.portalSetupUrl : null;
  if (!portalSetupUrl) return null;

  await writePortalAudit({
    organizationId: input.organizationId,
    actorUserId: input.actorUserId,
    actionType: "PORTAL_ACCESS_PREPARED_FROM_INVOICE",
    description: `Portal setup link prepared for invoice recipient ${access.email}`,
    accessId: access.id,
    customerId: input.customerId,
    contactId: matchingContacts[0].contactId,
    req: input.req,
  });
  return { kind: "setup", url: portalSetupUrl };
}

export async function startDefaultPortalPasswordSetup(input: { email: string; req?: Request }): Promise<boolean> {
  const email = normalizePortalEmail(input.email);
  if (!email) return false;
  const matches = await db.select({
    organizationId: customerContactLinks.organizationId,
    customerId: customerContactLinks.customerId,
    contactId: customerContactLinks.contactId,
    contactStatus: customerContacts.status,
    customerStatus: customers.status,
  }).from(customerContactLinks)
    .innerJoin(customerContacts, eq(customerContactLinks.contactId, customerContacts.id))
    .innerJoin(customers, and(eq(customerContactLinks.customerId, customers.id), eq(customerContactLinks.organizationId, customers.organizationId)))
    .where(and(eq(customerContactLinks.status, "active"), sql`lower(${customerContacts.email}) = ${email}`));
  if (matches.length !== 1 || String(matches[0].contactStatus || "active") !== "active" || String(matches[0].customerStatus || "active") === "archived") return false;
  const match = matches[0];
  const [company] = await db.select({ state: customerPortalCompanySettings.state }).from(customerPortalCompanySettings)
    .where(and(eq(customerPortalCompanySettings.organizationId, match.organizationId), eq(customerPortalCompanySettings.customerId, match.customerId))).limit(1);
  if (company?.state === "suspended") return false;
  const [existing] = await db.select().from(customerPortalAccess).where(and(eq(customerPortalAccess.organizationId, match.organizationId), eq(customerPortalAccess.contactId, match.contactId))).limit(1);
  if (existing && existing.customerId !== match.customerId) return false;
  if (existing?.status === "DISABLED" || existing?.status === "SUSPENDED") return false;
  if (existing?.status === "ACTIVE" || existing?.userId) return false;
  await createCustomerPortalAccess({ organizationId: match.organizationId, customerId: match.customerId, contactId: match.contactId, sendEmail: true, req: input.req });
  return true;
}

/**
 * Public self-service is intentionally scoped to the portal's configured
 * organization. It never searches other tenants to find an email address.
 */
export async function requestCustomerPortalAccess(input: {
  organizationId: string;
  email: string;
  req?: Request;
}): Promise<"issued" | "recovery" | "disabled" | "ineligible" | "ambiguous"> {
  const email = normalizePortalEmail(input.email);
  if (!email) return "ineligible";

  const rawMatches = await db
    .select({
      organizationId: customerContactLinks.organizationId,
      customerId: customerContactLinks.customerId,
      contactId: customerContactLinks.contactId,
      relationshipStatus: customerContactLinks.status,
      contactStatus: customerContacts.status,
      customerStatus: customers.status,
      isPrimary: customerContactLinks.isPrimary,
    })
    .from(customerContactLinks)
    .innerJoin(customerContacts, eq(customerContactLinks.contactId, customerContacts.id))
    .innerJoin(customers, and(
      eq(customerContactLinks.customerId, customers.id),
      eq(customerContactLinks.organizationId, customers.organizationId),
    ))
    .where(and(
      eq(customerContactLinks.organizationId, input.organizationId),
      eq(customerContactLinks.status, "active"),
      sql`lower(${customerContacts.email}) = ${email}`,
    ));

  // A repeated relationship row for the same identity is harmless. Any
  // distinct customer/contact relationship is ambiguous and fails closed.
  const matches = Array.from(new Map(
    rawMatches.map((match) => [`${match.customerId}:${match.contactId}`, match]),
  ).values());
  if (matches.length !== 1) {
    if (matches.length > 1) {
      await writePortalAudit({
        organizationId: input.organizationId,
        actionType: "PORTAL_ACCESS_REQUEST_AMBIGUOUS",
        description: "Ambiguous self-service portal access request.",
        req: input.req,
        metadata: { matchCount: matches.length },
      });
    }
    return matches.length > 1 ? "ambiguous" : "ineligible";
  }

  const match = matches[0];
  if (
    String(match.contactStatus || "active").toLowerCase() !== "active" ||
    String(match.customerStatus || "active").toLowerCase() !== "active"
  ) {
    return "ineligible";
  }

  const [company] = await db
    .select({ state: customerPortalCompanySettings.state })
    .from(customerPortalCompanySettings)
    .where(and(
      eq(customerPortalCompanySettings.organizationId, input.organizationId),
      eq(customerPortalCompanySettings.customerId, match.customerId),
    ))
    .limit(1);
  if (company?.state === "suspended" || company?.state === "disabled") return "ineligible";

  const [existing] = await db
    .select()
    .from(customerPortalAccess)
    .where(and(
      eq(customerPortalAccess.organizationId, input.organizationId),
      eq(customerPortalAccess.contactId, match.contactId),
    ))
    .limit(1);

  if (existing && existing.customerId !== match.customerId) return "ineligible";
  if (existing?.status === "DISABLED" || existing?.status === "SUSPENDED") {
    await writePortalAudit({
      organizationId: input.organizationId,
      actionType: "PORTAL_ACCESS_REQUEST_DISABLED",
      description: "Self-service portal access requested for disabled access.",
      accessId: existing.id,
      customerId: existing.customerId,
      contactId: existing.contactId,
      targetUserId: existing.userId,
      req: input.req,
    });
    return "disabled";
  }

  if (existing?.status === "ACTIVE" || existing?.userId) {
    await issueCustomerPortalPasswordReset({ access: existing, req: input.req, selfService: true });
    await writePortalAudit({
      organizationId: input.organizationId,
      actionType: "PORTAL_ACCESS_REQUEST_RECOVERY",
      description: "Self-service portal account recovery requested.",
      accessId: existing.id,
      customerId: existing.customerId,
      contactId: existing.contactId,
      targetUserId: existing.userId,
      req: input.req,
    });
    return "recovery";
  }

  if (existing?.status === "PENDING_INVITE") {
    await resendCustomerPortalInvite({
      organizationId: input.organizationId,
      accessId: existing.id,
      req: input.req,
      emailPurpose: "self_service",
    });
  } else {
    await createCustomerPortalAccess({
      organizationId: input.organizationId,
      customerId: match.customerId,
      contactId: match.contactId,
      sendEmail: true,
      emailPurpose: "self_service",
      req: input.req,
    });
  }

  await writePortalAudit({
    organizationId: input.organizationId,
    actionType: "PORTAL_ACCESS_REQUEST_ISSUED",
    description: "Self-service portal access invitation issued.",
    accessId: existing?.id,
    customerId: match.customerId,
    contactId: match.contactId,
    req: input.req,
  });
  return "issued";
}

/**
 * Backward-compatible URL-only form for callers that do not need to choose a
 * customer-facing CTA label. New invoice email delivery uses the typed result.
 */
export async function prepareSingleContactPortalAccessForInvoice(input: {
  organizationId: string;
  customerId: string;
  recipientEmail: string;
  actorUserId?: string | null;
  req?: Request;
}): Promise<string | null> {
  return (await resolveInvoiceEmailPortalDestination(input))?.url ?? null;
}

export async function getAccessForAdmin(organizationId: string, accessId: string, tx?: StaffOperationTransaction) {
  const query = (tx ?? db)
    .select()
    .from(customerPortalAccess)
    .where(and(eq(customerPortalAccess.organizationId, organizationId), eq(customerPortalAccess.id, accessId)))
    .limit(1);

  const [access] = await (tx ? query.for('update') : query);

  if (!access) {
    throw Object.assign(new Error("Portal access record not found."), {
      status: 404,
      code: "PORTAL_ACCESS_NOT_FOUND",
    });
  }

  return access;
}

export async function resendCustomerPortalInvite(input: {
  organizationId: string;
  accessId: string;
  actorUserId?: string | null;
  emailPurpose?: "staff_invite" | "self_service";
  req?: Request;
}) {
  const access = await getAccessForAdmin(input.organizationId, input.accessId);
  if (access.status !== "PENDING_INVITE") {
    throw Object.assign(new Error("Only pending invites can be resent."), {
      status: 409,
      code: "PORTAL_INVITE_NOT_PENDING",
    });
  }

  const { rawToken } = await createInviteToken({
    accessId: access.id,
    organizationId: access.organizationId,
    actorUserId: input.actorUserId,
  });
  const [updated] = await db
    .update(customerPortalAccess)
    .set({ inviteSentAt: new Date(), updatedAt: new Date(), updatedByUserId: input.actorUserId })
    .where(eq(customerPortalAccess.id, access.id))
    .returning();

  try {
    await sendPortalInviteEmail(updated, rawToken, { selfService: input.emailPurpose === "self_service" });
  } catch (error) {
    await handlePortalInviteSendFailure({
      access: updated,
      actorUserId: input.actorUserId,
      req: input.req,
      error,
    });
  }

  await writePortalAudit({
    organizationId: access.organizationId,
    actorUserId: input.actorUserId,
    actionType: "PORTAL_INVITE_SENT",
    description: `Portal invite resent to ${access.email}`,
    accessId: access.id,
    customerId: access.customerId,
    contactId: access.contactId,
    req: input.req,
  });

  return updated;
}

export async function cancelCustomerPortalInvite(input: {
  tx?: StaffOperationTransaction;
  actorMeta?: { ipAddress?: string | null; userAgent?: string | null };
  organizationId: string;
  accessId: string;
  actorUserId: string;
  req?: Request;
}) {
  const store = input.tx ?? db;
  const access = await getAccessForAdmin(input.organizationId, input.accessId, input.tx);
  assertCustomerPortalTransition(access.status as CustomerPortalAccessStatus, "DISABLED");

  await store
    .update(customerPortalInviteTokens)
    .set({ revokedAt: new Date() })
    .where(
      and(
        eq(customerPortalInviteTokens.accessId, access.id),
        isNull(customerPortalInviteTokens.usedAt),
        isNull(customerPortalInviteTokens.revokedAt),
      ),
    );

  const [updated] = await store
    .update(customerPortalAccess)
    .set({
      status: "DISABLED",
      disabledAt: new Date(),
      updatedAt: new Date(),
      updatedByUserId: input.actorUserId,
    })
    .where(eq(customerPortalAccess.id, access.id))
    .returning();

  await writePortalAudit({
    organizationId: access.organizationId,
    actorUserId: input.actorUserId,
    actionType: "PORTAL_INVITE_CANCELLED",
    tx: input.tx, actorMeta: input.actorMeta,
    description: `Portal invite cancelled for ${access.email}`,
    accessId: access.id,
    customerId: access.customerId,
    contactId: access.contactId,
    req: input.req,
  });
  return updated;
}

export async function suspendCustomerPortalAccess(input: {
  tx?: StaffOperationTransaction;
  actorMeta?: { ipAddress?: string | null; userAgent?: string | null };
  organizationId: string;
  accessId: string;
  actorUserId: string;
  req?: Request;
}) {
  const access = await getAccessForAdmin(input.organizationId, input.accessId, input.tx);
  assertCustomerPortalTransition(access.status as CustomerPortalAccessStatus, "SUSPENDED");
  const [updated] = await (input.tx ?? db)
    .update(customerPortalAccess)
    .set({
      status: "SUSPENDED",
      suspendedAt: new Date(),
      updatedAt: new Date(),
      updatedByUserId: input.actorUserId,
    })
    .where(eq(customerPortalAccess.id, access.id))
    .returning();
  await writePortalAudit({
    organizationId: access.organizationId,
    actorUserId: input.actorUserId,
    actionType: "PORTAL_ACCESS_SUSPENDED",
    tx: input.tx, actorMeta: input.actorMeta,
    description: `Portal access suspended for ${access.email}`,
    accessId: access.id,
    customerId: access.customerId,
    contactId: access.contactId,
    targetUserId: access.userId,
    req: input.req,
  });
  return updated;
}

export async function disableCustomerPortalAccess(input: {
  tx?: StaffOperationTransaction;
  actorMeta?: { ipAddress?: string | null; userAgent?: string | null };
  organizationId: string;
  accessId: string;
  actorUserId: string;
  req?: Request;
}) {
  const store = input.tx ?? db;
  const access = await getAccessForAdmin(input.organizationId, input.accessId, input.tx);
  assertCustomerPortalTransition(access.status as CustomerPortalAccessStatus, "DISABLED");

  await store
    .update(customerPortalInviteTokens)
    .set({ revokedAt: new Date() })
    .where(
      and(
        eq(customerPortalInviteTokens.accessId, access.id),
        isNull(customerPortalInviteTokens.usedAt),
        isNull(customerPortalInviteTokens.revokedAt),
      ),
    );

  const [updated] = await store
    .update(customerPortalAccess)
    .set({
      status: "DISABLED",
      disabledAt: new Date(),
      updatedAt: new Date(),
      updatedByUserId: input.actorUserId,
    })
    .where(eq(customerPortalAccess.id, access.id))
    .returning();

  await writePortalAudit({
    organizationId: access.organizationId,
    actorUserId: input.actorUserId,
    actionType: "PORTAL_ACCESS_DISABLED",
    tx: input.tx, actorMeta: input.actorMeta,
    description: `Portal access disabled for ${access.email}`,
    accessId: access.id,
    customerId: access.customerId,
    contactId: access.contactId,
    targetUserId: access.userId,
    req: input.req,
  });
  return updated;
}

export async function activateCustomerPortalAccess(input: {
  tx?: StaffOperationTransaction;
  actorMeta?: { ipAddress?: string | null; userAgent?: string | null };
  organizationId: string;
  accessId: string;
  actorUserId: string;
  req?: Request;
}) {
  const access = await getAccessForAdmin(input.organizationId, input.accessId, input.tx);
  assertCustomerPortalTransition(access.status as CustomerPortalAccessStatus, "ACTIVE");
  const [updated] = await (input.tx ?? db)
    .update(customerPortalAccess)
    .set({
      status: "ACTIVE",
      suspendedAt: null,
      disabledAt: null,
      updatedAt: new Date(),
      updatedByUserId: input.actorUserId,
    })
    .where(eq(customerPortalAccess.id, access.id))
    .returning();
  await writePortalAudit({
    organizationId: access.organizationId,
    actorUserId: input.actorUserId,
    actionType: "PORTAL_ACCESS_ACTIVATED",
    tx: input.tx, actorMeta: input.actorMeta,
    description: `Portal access activated for ${access.email}`,
    accessId: access.id,
    customerId: access.customerId,
    contactId: access.contactId,
    targetUserId: access.userId,
    req: input.req,
  });
  return updated;
}

async function issueCustomerPortalPasswordReset(input: {
  access: typeof customerPortalAccess.$inferSelect;
  actorUserId?: string | null;
  req?: Request;
  selfService?: boolean;
}) {
  const access = input.access;
  if (!access.userId || access.status === "DISABLED" || access.status === "PENDING_INVITE") {
    throw Object.assign(new Error("Portal password reset requires an active or suspended portal user."), {
      status: 409,
      code: "PORTAL_USER_NOT_READY",
    });
  }

  const resetToken = makeInviteToken();
  const expiresAt = new Date(Date.now() + 60 * 60 * 1000);
  await db.insert(passwordResetTokens).values({
    userId: access.userId,
    tokenHash: sha256Hex(resetToken),
    expiresAt,
  });

  await emailService.sendEmail(access.organizationId, {
    to: access.email,
    subject: "Reset your PrintersHero customer portal password",
    html: `
      <p>Hello${access.displayName ? ` ${access.displayName}` : ""},</p>
      <p>${input.selfService ? "You requested access to your PrintersHero customer portal." : "An administrator started a password reset for your customer portal account."}</p>
      <p><a href="${getResetUrl(resetToken)}">Reset your password</a></p>
      <p>This link expires in 1 hour.</p>
      ${input.selfService ? "<p>If you did not request this link, you can safely ignore this email.</p>" : ""}
    `,
  });

  await writePortalAudit({
    organizationId: access.organizationId,
    actorUserId: input.actorUserId,
    actionType: "PORTAL_PASSWORD_RESET_SENT",
    description: `Portal password reset sent to ${access.email}`,
    accessId: access.id,
    customerId: access.customerId,
    contactId: access.contactId,
    targetUserId: access.userId,
    req: input.req,
  });
  return { success: true };
}

export async function resetCustomerPortalPassword(input: {
  organizationId: string;
  accessId: string;
  actorUserId: string;
  req?: Request;
}) {
  const access = await getAccessForAdmin(input.organizationId, input.accessId);
  return issueCustomerPortalPasswordReset({
    access,
    actorUserId: input.actorUserId,
    req: input.req,
  });
}

/** Private mail envelope: consume in the claimed worker only, never persist or serialize it. */
export async function prepareStaffPortalMail(input: {
  organizationId: string; actorUserId: string; customerId: string; contactId: string | null; accessId: string | null;
  kind: 'invite' | 'resend' | 'reset'; role: PortalRole; email: string; tx: StaffOperationTransaction;
}) {
  const { tx } = input;
  let url: string;
  let access: typeof customerPortalAccess.$inferSelect;
  if (input.kind === 'invite') {
    if (!input.contactId) throw new Error('Contact required');
    const result = await createCustomerPortalAccess({ organizationId: input.organizationId, customerId: input.customerId, contactId: input.contactId, actorUserId: input.actorUserId, accessRole: input.role, sendEmail: false, tx });
    if (!('portalSetupUrl' in result) || typeof result.portalSetupUrl !== 'string') throw new Error('Setup unavailable');
    access = result; url = result.portalSetupUrl;
  } else {
    if (!input.accessId) throw new Error('Access required');
    access = await getAccessForAdmin(input.organizationId, input.accessId, tx);
    if (input.kind === 'reset') {
      if (!access.userId || !['ACTIVE','SUSPENDED'].includes(access.status)) throw new Error('Reset unavailable');
      const raw = makeInviteToken();
      await tx.insert(passwordResetTokens).values({ userId: access.userId, tokenHash: sha256Hex(raw), expiresAt: new Date(Date.now() + 3600000) });
      url = getResetUrl(raw);
    } else {
      if (access.status !== 'PENDING_INVITE') throw new Error('Invitation unavailable');
      const { rawToken } = await createInviteToken({ accessId: access.id, organizationId: input.organizationId, actorUserId: input.actorUserId, tx });
      await tx.update(customerPortalAccess).set({ updatedAt: new Date(), inviteSentAt: new Date(), updatedByUserId: input.actorUserId }).where(and(eq(customerPortalAccess.organizationId, input.organizationId), eq(customerPortalAccess.id, access.id)));
      url = getPortalInviteUrl(rawToken);
    }
  }
  if (access.customerId !== input.customerId || normalizePortalEmail(access.email) !== input.email || access.accessRole !== input.role) throw new Error('Reviewed destination changed');
  const reset = input.kind === 'reset';
  return { accessId: access.id, userId: access.userId, status: access.status, tokenHash: sha256Hex(new URL(url).searchParams.get('token')!), mail: {
    to: input.email, subject: reset ? 'Reset your PrintersHero customer portal password' : 'Your PrintersHero customer portal invite',
    html: `<p>${reset ? 'An administrator started a password reset for your customer portal account.' : 'You have been invited to access your PrintersHero customer portal.'}</p><p><a href="${url.replace(/&/g, '&amp;').replace(/"/g, '&quot;')}">${reset ? 'Reset your password' : 'Accept your invite and set your password'}</a></p><p>This link expires in ${reset ? 'one hour' : 'seven days'}.</p>`
  } };
}

export async function previewCustomerPortalInvite(rawToken: string) {
  const tokenHash = sha256Hex(rawToken);
  const [invite] = await db
    .select({
      tokenId: customerPortalInviteTokens.id,
      expiresAt: customerPortalInviteTokens.expiresAt,
      usedAt: customerPortalInviteTokens.usedAt,
      revokedAt: customerPortalInviteTokens.revokedAt,
      accessId: customerPortalAccess.id,
      status: customerPortalAccess.status,
      email: customerPortalAccess.email,
      displayName: customerPortalAccess.displayName,
      customerName: customers.companyName,
    })
    .from(customerPortalInviteTokens)
    .innerJoin(customerPortalAccess, eq(customerPortalInviteTokens.accessId, customerPortalAccess.id))
    .innerJoin(customers, eq(customerPortalAccess.customerId, customers.id))
    .where(eq(customerPortalInviteTokens.tokenHash, tokenHash))
    .limit(1);

  if (!invite || invite.revokedAt || invite.status !== "PENDING_INVITE") {
    throw Object.assign(new Error("Invite not found or is invalid."), { status: 404, code: "INVITE_INVALID" });
  }
  if (invite.usedAt) {
    throw Object.assign(new Error("This invite has already been accepted."), { status: 409, code: "INVITE_USED" });
  }
  if (new Date(invite.expiresAt) < new Date()) {
    throw Object.assign(new Error("This invite has expired."), { status: 410, code: "INVITE_EXPIRED" });
  }

  return {
    status: "valid",
    email: invite.email,
    displayName: invite.displayName,
    customerName: invite.customerName,
    expiresAt: invite.expiresAt,
  };
}

export async function acceptCustomerPortalInvite(input: {
  rawToken: string;
  password: string;
  req?: Request;
}) {
  const passwordHash = await bcrypt.hash(input.password, 12);
  const tokenHash = sha256Hex(input.rawToken);
  const now = new Date();

  const result = await db.transaction(async (tx) => {
    const [invite] = await tx
      .select({
        tokenId: customerPortalInviteTokens.id,
        expiresAt: customerPortalInviteTokens.expiresAt,
        usedAt: customerPortalInviteTokens.usedAt,
        revokedAt: customerPortalInviteTokens.revokedAt,
        accessId: customerPortalAccess.id,
        organizationId: customerPortalAccess.organizationId,
        customerId: customerPortalAccess.customerId,
        contactId: customerPortalAccess.contactId,
        userId: customerPortalAccess.userId,
        status: customerPortalAccess.status,
        email: customerPortalAccess.email,
        displayName: customerPortalAccess.displayName,
      })
      .from(customerPortalInviteTokens)
      .innerJoin(customerPortalAccess, eq(customerPortalInviteTokens.accessId, customerPortalAccess.id))
      .where(eq(customerPortalInviteTokens.tokenHash, tokenHash))
      .limit(1);

    if (!invite || invite.revokedAt || invite.status !== "PENDING_INVITE") {
      throw Object.assign(new Error("Invite not found or is invalid."), { status: 404, code: "INVITE_INVALID" });
    }
    if (invite.usedAt) {
      throw Object.assign(new Error("This invite has already been accepted."), { status: 409, code: "INVITE_USED" });
    }
    if (new Date(invite.expiresAt) < now) {
      throw Object.assign(new Error("This invite has expired."), { status: 410, code: "INVITE_EXPIRED" });
    }

    let userId = invite.userId;
    if (!userId) {
      const [existingUser] = await tx
        .select({ id: users.id, accountType: users.accountType })
        .from(users)
        .where(eq(users.email, invite.email))
        .limit(1);

      if (existingUser && existingUser.accountType !== "PORTAL_CUSTOMER") {
        throw Object.assign(new Error("This email is already used by an internal account."), {
          status: 409,
          code: "EMAIL_BELONGS_TO_INTERNAL_USER",
        });
      }

      if (existingUser) {
        const [otherActiveAccess] = await tx
          .select({ id: customerPortalAccess.id })
          .from(customerPortalAccess)
          .where(and(eq(customerPortalAccess.userId, existingUser.id), ne(customerPortalAccess.id, invite.accessId)))
          .limit(1);
        if (otherActiveAccess) {
          throw Object.assign(new Error("This portal user is already linked to another customer."), {
            status: 409,
            code: "PORTAL_USER_ALREADY_LINKED",
          });
        }
        userId = existingUser.id;
      } else {
        const [newUser] = await tx
          .insert(users)
          .values({
            email: invite.email,
            firstName: invite.displayName?.split(" ")[0] ?? null,
            lastName: invite.displayName?.split(" ").slice(1).join(" ") || null,
            accountType: "PORTAL_CUSTOMER",
            role: "customer",
            isAdmin: false,
            isPlatformAdmin: false,
          })
          .returning({ id: users.id });
        userId = newUser.id;
      }
    }

    await tx
      .insert(authIdentities)
      .values({
        userId,
        provider: "password",
        passwordHash,
        passwordSetAt: now,
      })
      .onConflictDoUpdate({
        target: [authIdentities.userId, authIdentities.provider],
        set: {
          passwordHash,
          passwordSetAt: now,
          updatedAt: now,
        },
      });

    assertCustomerPortalTransition(invite.status as CustomerPortalAccessStatus, "ACTIVE");

    const [access] = await tx
      .update(customerPortalAccess)
      .set({
        status: "ACTIVE",
        userId,
        inviteAcceptedAt: now,
        passwordSetAt: now,
        updatedAt: now,
        updatedByUserId: userId,
      })
      .where(eq(customerPortalAccess.id, invite.accessId))
      .returning();

    await tx
      .update(customerPortalInviteTokens)
      .set({ usedAt: now })
      .where(eq(customerPortalInviteTokens.id, invite.tokenId));

    return { access, userId };
  });

  await writePortalAudit({
    organizationId: result.access.organizationId,
    actorUserId: result.userId,
    actionType: "PORTAL_INVITE_ACCEPTED",
    description: `Portal invite accepted for ${result.access.email}`,
    accessId: result.access.id,
    customerId: result.access.customerId,
    contactId: result.access.contactId,
    targetUserId: result.userId,
    req: input.req,
  });
  await writePortalAudit({
    organizationId: result.access.organizationId,
    actorUserId: result.userId,
    actionType: "PORTAL_PASSWORD_SET",
    description: `Portal password set for ${result.access.email}`,
    accessId: result.access.id,
    customerId: result.access.customerId,
    contactId: result.access.contactId,
    targetUserId: result.userId,
    req: input.req,
  });

  const [fullUser] = await db.select().from(users).where(eq(users.id, result.userId)).limit(1);
  return { access: result.access, user: fullUser };
}

export async function getPortalAccessForLogin(userId: string) {
  const [access] = await db
    .select()
    .from(customerPortalAccess)
    .where(eq(customerPortalAccess.userId, userId))
    .limit(1);
  if (!access) return null;
  const [companySetting] = await db
    .select({ state: customerPortalCompanySettings.state })
    .from(customerPortalCompanySettings)
    .where(and(
      eq(customerPortalCompanySettings.organizationId, access.organizationId),
      eq(customerPortalCompanySettings.customerId, access.customerId),
    ))
    .limit(1);
  if (companySetting?.state === "suspended") return null;
  return access;
}

function getPortalLoginUrl(): string {
  const baseUrl = getPublicWebOrigin() || "https://www.printershero.com";
  return `${baseUrl.replace(/\/$/, "")}/portal`;
}

export async function recordPortalLogin(input: { userId: string; req?: Request }) {
  const access = await getPortalAccessForLogin(input.userId);
  if (!access || access.status !== "ACTIVE") return;
  await db
    .update(customerPortalAccess)
    .set({ lastLoginAt: new Date(), updatedAt: new Date() })
    .where(eq(customerPortalAccess.id, access.id));
  await writePortalAudit({
    organizationId: access.organizationId,
    actorUserId: input.userId,
    actionType: "PORTAL_LOGIN",
    description: `Portal user logged in: ${access.email}`,
    accessId: access.id,
    customerId: access.customerId,
    contactId: access.contactId,
    targetUserId: input.userId,
    req: input.req,
  });
}

export async function getActivePortalContext(userId: string) {
  const [record] = await db
    .select({
      access: customerPortalAccess,
      customer: customers,
    })
    .from(customerPortalAccess)
    .innerJoin(customers, eq(customerPortalAccess.customerId, customers.id))
    .where(and(eq(customerPortalAccess.userId, userId), eq(customerPortalAccess.status, "ACTIVE")))
    .limit(1);

  if (record) {
    const [companySetting] = await db
      .select({ state: customerPortalCompanySettings.state })
      .from(customerPortalCompanySettings)
      .where(and(
        eq(customerPortalCompanySettings.organizationId, record.access.organizationId),
        eq(customerPortalCompanySettings.customerId, record.access.customerId),
      ))
      .limit(1);
    if (companySetting?.state === "suspended") return null;
  }

  return record ?? null;
}
