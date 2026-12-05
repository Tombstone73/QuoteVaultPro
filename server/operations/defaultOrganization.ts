import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { organizations, userOrganizations } from '@shared/schema';
import { db } from '../db';
import { defineStaffProtected, StaffOperationError, type StaffOperationTransaction } from './index';
import { fingerprint } from './readEvidence';

async function memberships(userId: string, tx?: StaffOperationTransaction) {
  const query = (tx ?? db).select({ id: organizations.id, name: organizations.name,
    isDefault: userOrganizations.isDefault, active: userOrganizations.isActive,
    archived: organizations.isArchived, state: organizations.deleteState })
    .from(userOrganizations).innerJoin(organizations, eq(userOrganizations.organizationId, organizations.id))
    .where(eq(userOrganizations.userId, userId)).orderBy(organizations.id);
  return tx ? await query.for('update') : await query;
}

type Membership = Awaited<ReturnType<typeof memberships>>[number];
const accessible = (m: Membership) => m.active && !m.archived && m.state === 'active';
const choice = ({ id, name }: Membership) => ({ id, name });

function requireTarget(rows: Membership[], targetId: string, currentId?: string) {
  if (currentId && !rows.some(m => m.id === currentId && accessible(m))) throw new StaffOperationError(403, 'Current organization membership required');
  const target = rows.find(m => m.id === targetId && accessible(m));
  if (!target) throw new StaffOperationError(404, 'Organization not found or you do not have access.');
  return target;
}

// Browser bootstrap has no current tenant. GO additionally requires its conversation membership.
export async function setDefaultOrganization(tx: StaffOperationTransaction, userId: string, targetId: string, currentId?: string) {
  const rows = await memberships(userId, tx);
  requireTarget(rows, targetId, currentId);
  await tx.update(userOrganizations).set({ isDefault: false }).where(and(eq(userOrganizations.userId, userId), eq(userOrganizations.isDefault, true)));
  await tx.update(userOrganizations).set({ isDefault: true, updatedAt: new Date() })
    .where(and(eq(userOrganizations.userId, userId), eq(userOrganizations.organizationId, targetId)));
  return { success: true };
}

export const defaultOrganization = defineStaffProtected({ id: 'organization.memberships.set_default', version: '1',
  description: 'Change your default organization preference, not the organization of this conversation.',
  effects: ['Set the default on your own organization memberships only'],
  transports: [{ method: 'POST', path: '/api/organizations/:id/set-default' }],
  input: z.object({ targetId: z.string().min(1).max(256) }).strict(),
  available: () => true,
  choices: async actor => ({ targetId: (await memberships(actor.userId)).filter(accessible).map(choice) }),
  async authorize(actor, { targetId }, tx) {
    requireTarget(await memberships(actor.userId, tx), targetId, actor.organizationId);
  },
  async preview(actor, { targetId }, tx) {
    const rows = await memberships(actor.userId, tx);
    const details = { before: rows.filter(m => m.isDefault && accessible(m)).map(choice), after: choice(requireTarget(rows, targetId, actor.organizationId)) };
    return { summary: 'Change your default organization preference', details, revision: fingerprint([actor.userId, actor.organizationId, rows.filter(m => m.isDefault).map(m => m.id), details]) };
  },
  execute: (actor, { targetId }, tx) => setDefaultOrganization(tx, actor.userId, targetId, actor.organizationId),
});
