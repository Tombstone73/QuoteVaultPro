import { and, eq, isNull } from 'drizzle-orm';
import type { Request } from 'express';
import { customerPortalAccess, customerPortalCompanySettings, customers, organizations } from '@shared/schema';
import { db } from '../db';
import type { StaffOperationTransaction } from '../operations';
import { canPortalPlaceOrder } from './portalStorefrontCheckout.policy';

type OrderingScope = { organizationId: string; customerId: string; userId: string | null; contactId: string | null };
type Access = typeof customerPortalAccess.$inferSelect;

export const activePortalAccessRequired = 'Active customer portal access is required.';

export function scopedStorefrontAccessId(req: Request, scope: OrderingScope) {
  const access = req.portalAccess as Access | null | undefined;
  if (!scope.userId || !access || access.status !== 'ACTIVE' || access.userId !== scope.userId ||
      access.organizationId !== scope.organizationId || access.customerId !== scope.customerId ||
      access.contactId !== scope.contactId) return null;
  return access.id;
}

/** A transaction holds shared locks until the cart or Order write commits. */
export async function storefrontOrderingBlockedReason(req: Request, scope: OrderingScope, tx?: StaffOperationTransaction): Promise<string | null> {
  if (req.staffPortalPreview || req.developerPortalImpersonation) return 'Portal preview is read-only.';
  const accessId = scopedStorefrontAccessId(req, scope);
  if (!accessId || !scope.userId) return activePortalAccessRequired;

  const store = tx ?? db;
  const accessQuery = store.select({ role: customerPortalAccess.accessRole, organizationEnabled: organizations.portalOrderingEnabled })
    .from(customerPortalAccess)
    .innerJoin(organizations, eq(organizations.id, customerPortalAccess.organizationId))
    .innerJoin(customers, and(eq(customers.id, customerPortalAccess.customerId), eq(customers.organizationId, organizations.id)))
    .where(and(eq(customerPortalAccess.id, accessId), eq(customerPortalAccess.userId, scope.userId),
      eq(customerPortalAccess.organizationId, scope.organizationId), eq(customerPortalAccess.customerId, scope.customerId),
      eq(customerPortalAccess.status, 'ACTIVE'), scope.contactId
        ? eq(customerPortalAccess.contactId, scope.contactId) : isNull(customerPortalAccess.contactId))).limit(1);
  const [access] = await (tx ? accessQuery.for('share', { of: [organizations, customers, customerPortalAccess] }) : accessQuery);
  if (!access) return activePortalAccessRequired;
  if (!canPortalPlaceOrder(access.role, false)) return 'A Buyer or Company Admin portal account is required to place Orders.';
  if (!access.organizationEnabled) return 'Online ordering is paused by the shop.';

  const companyQuery = store.select({ enabled: customerPortalCompanySettings.portalOrderingEnabled, state: customerPortalCompanySettings.state })
    .from(customerPortalCompanySettings).where(and(eq(customerPortalCompanySettings.organizationId, scope.organizationId),
      eq(customerPortalCompanySettings.customerId, scope.customerId))).limit(1);
  const [company] = await (tx ? companyQuery.for('share') : companyQuery);
  if (company?.state === 'suspended') return activePortalAccessRequired;
  if (!company?.enabled) return 'Online ordering is not enabled for your company. Contact the shop to request access.';
  return null;
}
