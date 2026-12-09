import { beforeEach, expect, jest, test } from '@jest/globals';
import { StaffOperationRegistry } from '../operations';

const access = { id:'login', organizationId:'shop', customerId:'company', email:'person@example.invalid', contactId:'contact', userId:'person', accessRole:'VIEWER', status:'ACTIVE' };
const developer = { membershipRole:'member', userRole:'employee', accountType:'INTERNAL_USER', isPlatformDeveloper:true, membershipActive:true, deleteState:'active', isArchived:false, status:'active' };
let membership = { ...developer };
let current = { ...access };
let userEmail = access.email;
const query = (fields: Record<string, unknown>) => {
  const builder = { from: () => builder, innerJoin: () => builder, where: () => builder, orderBy: async () => [{access:current}], limit: async () => 'membershipRole' in fields ? [membership] : [{access:current, contact:{email:access.email}, user:{email:userEmail,role:'customer'}}] };
  return builder;
};
jest.unstable_mockModule('../db', () => ({ db:{select:query} }));
jest.unstable_mockModule('../services/customerPortalAccessService', () => ({
  isPortalCustomerIdentity:(u: {role?:string}) => u.role === 'customer',
  getActivePortalContext:async () => ({ access:current, customer:{id:current.customerId,organizationId:current.organizationId} }),
}));
const { diagnosticOperations: op, diagnosticActor } = await import('../operations/developerPortalDiagnostics');
const ops = new StaffOperationRegistry();
Object.values(op).forEach(operation => ops.register(operation));
const actor = {userId:'developer', organizationId:'shop', organizationRole:'member',permissions:[]};
const marker = {actorUserId:actor.userId,organizationId:'shop',accessId:'login',customerId:'company',targetContactId:'contact',targetEmail:access.email,targetUserId:'person',roleAtStart:'VIEWER',startedAt:new Date().toISOString(),expiresAt:new Date(Date.now()+90_000).toISOString()};
const req = () => ({user:{id:actor.userId}, organizationId:'shop', session:{developerPortalImpersonation:{...marker}}});
beforeEach(() => { membership = {...developer}; current = {...access}; userEmail=access.email; });

test.each([{isPlatformDeveloper:false,membershipRole:'admin'}, {membershipActive:false}, {status:'suspended'}, {userRole:'customer'}, {isArchived:true}])('denies current native authority %j', async changes => {
  Object.assign(membership,changes);
  const a={...actor,organizationRole:membership.membershipRole};
  expect(await ops.discover(a)).toEqual([]);
  await expect(ops.read(op.access.id,a,{customerId:'company'})).rejects.toMatchObject({status:404});
});
test('read-only review pins the scoped login, email, contact and role',async () => {
  const [row] = await ops.read(op.access.id,actor,{customerId:'company'}) as {selectionRevision:string}[];
  const args = {customerId:'company',accessId:'login',selectionRevision:row.selectionRevision};
  await expect(ops.read(op.start.id,actor,args)).resolves.toMatchObject({email:access.email,attended:true});
  await expect(ops.read(op.start.id,actor,{...args,customerId:'other'})).rejects.toMatchObject({status:403});
  current.accessRole='BUYER';
  await expect(ops.read(op.start.id,actor,args)).rejects.toMatchObject({status:409});
  current={...access}; userEmail='different@example.invalid';
  await expect(ops.read(op.start.id,actor,args)).rejects.toMatchObject({code:'IMPERSONATION_TARGET_INACTIVE'});
});
test('session inspection requires its authenticated owner, active target and unexpired marker; exit selects the same instance',async () => {
  const r=req(); const a=await diagnosticActor(r as any,true);
  await expect(ops.read(op.inspect.id,actor,{})).rejects.toMatchObject({status:404});
  await expect(diagnosticActor({...r,user:{id:'other'}} as any,true)).rejects.toMatchObject({status:403});
  await expect(diagnosticActor({...r,organizationId:'other'} as any,true)).rejects.toMatchObject({status:403});
  await expect(ops.read(op.inspect.id,a,{})).resolves.toMatchObject({email:access.email,readOnly:true});
  await expect(ops.read(op.end.id,a,{accessId:'other',startedAt:marker.startedAt})).rejects.toMatchObject({status:409});
  current.accessRole='COMPANY_ADMIN';
  await expect(ops.read(op.inspect.id,a,{})).rejects.toMatchObject({code:'IMPERSONATION_SELECTION_CHANGED'});
  r.session.developerPortalImpersonation.expiresAt=new Date(0).toISOString();
  await expect(ops.read(op.inspect.id,a,{})).rejects.toMatchObject({code:'IMPERSONATION_EXPIRED'});
});
