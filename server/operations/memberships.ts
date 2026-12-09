import { and, asc, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { users, authIdentities, userOrganizations } from '@shared/schema';
import { db } from '../db';
import { canAssignOrgRole } from '../lib/orgPermissions';
import { defineStaffRead, defineStaffProtected, StaffOperationError, type StaffOperationActor, type StaffOperationTransaction } from './index';

export const tenantAdmin = (a: StaffOperationActor) => a.organizationRole === 'owner' || a.organizationRole === 'admin';
const member = z.object({ memberId: z.string().min(1).max(256) }).strict();
const change = member.extend({ orgRole: z.enum(['owner', 'admin', 'manager', 'member']) });
const scope = (org: string, user: string) => and(eq(userOrganizations.organizationId, org), eq(userOrganizations.userId, user));

async function target(a: StaffOperationActor, input: { memberId: string; orgRole?: string }, tx?: StaffOperationTransaction) {
  if (a.userId === input.memberId) throw new StaffOperationError(400, 'You cannot modify your own membership');
  // Serialize native and reviewed changes, including two owners trying to remove each other.
  if (tx) await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${a.organizationId}), hashtext('memberships'))`);
  const conn = tx ?? db;
  const load = async (id: string) => {
    const query = conn.select({ role: userOrganizations.role, updatedAt: userOrganizations.updatedAt }).from(userOrganizations).where(scope(a.organizationId, id)).limit(1);
    return (await (tx ? query.for('update') : query))[0];
  };
  const actor = await load(a.userId);
  if (!actor || actor.role !== a.organizationRole || !tenantAdmin(a)) throw new StaffOperationError(403, 'Current organization administrator required');
  if (input.orgRole && !canAssignOrgRole(actor.role, input.orgRole)) throw new StaffOperationError(403, 'Cannot assign this role');
  const row = await load(input.memberId);
  if (!row) throw new StaffOperationError(404, 'User not found in organization');
  if (row.role === 'owner') {
    if (actor.role !== 'owner') throw new StaffOperationError(403, 'Only an owner can modify another owner');
    if (input.orgRole !== 'owner') {
      const [owners] = await conn.select({ count: sql<number>`count(*)::int` }).from(userOrganizations)
        .where(and(eq(userOrganizations.organizationId, a.organizationId), eq(userOrganizations.role, 'owner')));
      if ((owners?.count ?? 0) <= 1) throw new StaffOperationError(400, 'Cannot remove the last owner');
    }
  }
  return row;
}

const base = { available: tenantAdmin, version: '1', authorize: async (a: StaffOperationActor, i: { memberId: string; orgRole?: string }, tx?: StaffOperationTransaction) => { await target(a, i, tx); },
  preview: async (a: StaffOperationActor, i: { memberId: string; orgRole?: string }, tx?: StaffOperationTransaction) => {
    const row = await target(a, i, tx);
    return { summary: i.orgRole ? 'Change organization membership role' : 'Remove organization membership',
      details: { memberId: i.memberId, previousRole: row.role, nextRole: i.orgRole ?? null }, revision: JSON.stringify([row.role, row.updatedAt]) };
  } };
export const changeMemberRole = defineStaffProtected({ ...base, id: 'memberships.change_role', description: 'Change another member\'s role in the current organization.',
  input: change, transports: [{ method: 'PATCH', path: '/api/users/:id' }], effects: ['Change the target member\'s organization privileges'],
  execute: async (a, i, tx) => {
    const [updated] = await tx.update(userOrganizations).set({ role: i.orgRole, updatedAt: sql`now()` }).where(scope(a.organizationId, i.memberId)).returning({ role: userOrganizations.role });
    if (!updated) throw new StaffOperationError(404, 'User not found in organization');
    return { success: true, updatedRole: updated.role };
  } });
export const removeMembership = defineStaffProtected({ ...base, id: 'memberships.remove', description: 'Remove another member from the current organization only.', input: member,
  transports: [{ method: 'DELETE', path: '/api/users/:id' }], effects: ['Revoke membership without changing the global user account'],
  execute: async (a, i, tx) => {
    await tx.delete(userOrganizations).where(scope(a.organizationId, i.memberId));
    return { success: true };
  } });

export const directory = defineStaffRead({
  id: 'memberships.directory', description: 'List staff for assignment in the current organization.',
  transports: [{ method: 'GET', path: '/api/users' }], input: z.object({}).strict(),
  available: () => true, authorize: () => {},
  read: async ({ organizationId }) => {
    return await db
      .select({
        id: users.id,
        email: users.email,
        firstName: users.firstName,
        lastName: users.lastName,
        role: users.role,
        orgRole: userOrganizations.role,
        isInvited: sql<boolean>`(${users.mustSetPassword} OR (${authIdentities.passwordHash} IS NOT NULL AND ${authIdentities.passwordSetAt} IS NULL))`,
        createdAt: users.createdAt,
        updatedAt: users.updatedAt,
      })
      .from(userOrganizations)
      .innerJoin(users, eq(userOrganizations.userId, users.id))
      .leftJoin(
        authIdentities,
        and(
          eq(authIdentities.userId, users.id),
          eq(authIdentities.provider, sql`'password'`)
        )
      )
      .where(eq(userOrganizations.organizationId, organizationId))
      .orderBy(asc(users.email));
  } });

export const adminDirectory = defineStaffRead({
  id: 'memberships.adminDirectory', description: 'Inspect the organization administrator membership directory in the current organization.',
  transports: [{ method: 'GET', path: '/api/admin/users' }], input: z.object({}).strict(),
  available: (a) => tenantAdmin(a), authorize: () => {},
  read: async ({ organizationId }) => {
    return await db
      .select({
        userId: userOrganizations.userId,
        role: userOrganizations.role,
        isDefault: userOrganizations.isDefault,
        id: users.id,
        email: users.email,
        firstName: users.firstName,
        lastName: users.lastName,
        isAdmin: users.isAdmin,
        mustSetPassword: users.mustSetPassword,
        createdAt: users.createdAt,
      })
      .from(userOrganizations)
      .innerJoin(users, eq(userOrganizations.userId, users.id))
      .where(eq(userOrganizations.organizationId, organizationId))
      .orderBy(asc(users.email));
  } });
