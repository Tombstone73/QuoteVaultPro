import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { resolveActiveOrganization } from '@shared/activeOrganization';
import { organizations, userOrganizations, users } from '@shared/schema';
import { db } from '../db';
import { getUserOrganizations } from '../tenantContext';
import { defineStaffRead, StaffOperationError, type StaffOperationActor } from './index';

// Native bootstrap reads require an authenticated identity, not a selected tenant.
export function eligibleMembership(userId: string) {
  return and(eq(userOrganizations.userId, userId), eq(userOrganizations.isActive, true), eq(organizations.isArchived, false), eq(organizations.deleteState, 'active'));
}
export async function readMyOrgSelection(userId: string) {
  const orgs = await db.select({ id: organizations.id, name: organizations.name, slug: organizations.slug,
    isArchived: organizations.isArchived, role: userOrganizations.role, isDefault: userOrganizations.isDefault })
    .from(userOrganizations).innerJoin(organizations, eq(userOrganizations.organizationId, organizations.id))
    .where(eligibleMembership(userId));
  const [user] = await db.select({ lastActiveOrgId: users.lastActiveOrgId }).from(users).where(eq(users.id, userId)).limit(1);
  return { orgs, lastActiveOrgId: resolveActiveOrganization(orgs, user?.lastActiveOrgId)?.id ?? null };
}

export async function readCurrentOrg(organizationId: string) {
  const [org] = await db.select().from(organizations).where(eq(organizations.id, organizationId)).limit(1);
  return org;
}

const policy = {
  input: z.object({}).strict(), available: () => true, pureReadFields: {},
  async authorize(actor: StaffOperationActor) {
    const [membership] = await db.select({ id: organizations.id }).from(userOrganizations)
      .innerJoin(organizations, eq(userOrganizations.organizationId, organizations.id))
      .where(and(eq(userOrganizations.userId, actor.userId), eq(organizations.id, actor.organizationId),
        eq(userOrganizations.isActive, true), eq(organizations.deleteState, 'active'), eq(organizations.isArchived, false))).limit(1);
    if (!membership) throw new StaffOperationError(403, 'Current organization membership required');
  },
};

export const orgSelection = defineStaffRead({ ...policy, id: 'organization.mySelection',
  description: 'Read your organization switcher choices and effective selection. To switch, use the browser organization selector; the current chat remains scoped to its original organization.',
  transports: [{ method: 'GET', path: '/api/me/orgs' }], read: a => readMyOrgSelection(a.userId) });
export const orgMemberships = defineStaffRead({ ...policy, id: 'organization.myMemberships',
  description: 'List your own organization memberships, including their roles and default flags. Changing your default does not switch this conversation.',
  transports: [{ method: 'GET', path: '/api/organizations' }], read: a => getUserOrganizations(a.userId) });
export const currentOrg = defineStaffRead({ ...policy, id: 'organization.current', mcpRead: true, description: 'Identify the organization for this conversation.',
  transports: [{ method: 'GET', path: '/api/organization/current' }], read: a => readCurrentOrg(a.organizationId),
  projectForDispatch: (_actor, data) => {
    const org = data as Awaited<ReturnType<typeof readCurrentOrg>>;
    return org ? { id: org.id, name: org.name, slug: org.slug } : null;
  } });
