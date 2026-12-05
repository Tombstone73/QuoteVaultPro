import type { Request } from 'express';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { organizations, userOrganizations, users } from '@shared/schema';
import { defineBrowserHandoff } from './nativeBrowserDelivery';
import { defineStaffProtected, StaffOperationError, type StaffOperationTransaction } from './index';
import { eligibleMembership } from './organizationDiscovery';
import { hasCurrentStaffMembership } from './currentStaffMembership';

const operation = 'organization.openMembershipSelector';
const handoff = defineBrowserHandoff(operation,'/select-org?reviewed=1','/api/me/active-org');

export const openMembershipSelector = defineStaffProtected({ id:operation, version:'1',
  description:'Open the authenticated browser organization selector. Only the human chooses a membership. This does not switch this chat.',
  effects:['Open a single-use browser selector; selecting an organization there starts a fresh workspace. No business records change.'],
  transports:[{method:'POST',path:'/api/me/active-org',kind:'attended-selector'}], input:z.object({}).strict(),
  available:()=>true,
  async authorize(actor,_input,tx) { if (!await hasCurrentStaffMembership(actor,tx)) throw new StaffOperationError(403,'Current membership required'); },
  preview:()=>({summary:'Open the browser selector; no destination has been chosen.',details:{},revision:'browser-selection-v1'}),
  execute:(actor,_input,tx)=>handoff.issue(actor,tx),
});

export async function setBrowserActiveOrg(tx: StaffOperationTransaction, userId: string, orgId: string, reviewed?: Request) {
  if (reviewed) {
    await requireMembership(tx,userId,await handoff.redeem(tx,userId,reviewed));
  }
  await requireMembership(tx,userId,orgId);
  await tx.update(users).set({lastActiveOrgId:orgId}).where(eq(users.id,userId));
  return {lastActiveOrgId:orgId};
}

async function requireMembership(tx:StaffOperationTransaction,userId:string,orgId:string) {
  const [row]=await tx.select({id:organizations.id}).from(userOrganizations).innerJoin(organizations,eq(organizations.id,userOrganizations.organizationId))
    .where(and(eligibleMembership(userId),eq(organizations.id,orgId))).for('share');
  if (!row) throw new StaffOperationError(404,'Organization not found or you do not have access.');
}
