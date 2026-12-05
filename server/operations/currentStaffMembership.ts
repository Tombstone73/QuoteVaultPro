import { and, eq } from 'drizzle-orm';
import { organizations, users, userOrganizations } from '@shared/schema';
import { db } from '../db';
import { isPortalCustomerIdentity } from '../services/customerPortalAccessService';
import type { StaffOperationActor, StaffOperationTransaction } from './index';

export async function hasCurrentStaffMembership(actor: StaffOperationActor, tx?: StaffOperationTransaction) {
  const query = (tx ?? db).select({ role: users.role, accountType: users.accountType, orgRole: userOrganizations.role })
    .from(userOrganizations).innerJoin(organizations, eq(organizations.id, userOrganizations.organizationId))
    .innerJoin(users, eq(users.id, userOrganizations.userId))
    .where(and(eq(userOrganizations.userId, actor.userId), eq(userOrganizations.organizationId, actor.organizationId),
      eq(userOrganizations.isActive, true), eq(organizations.deleteState, 'active'), eq(organizations.isArchived, false)));
  const [row] = await (tx ? query.for('share') : query);
  return !!row && !isPortalCustomerIdentity(row) && row.orgRole === actor.organizationRole?.toLowerCase();
}
