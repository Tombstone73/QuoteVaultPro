import { createHash } from 'node:crypto';
import { and, eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import { PORTAL_ROLES } from '@shared/portalPermissions';
import { customers, customerPortalCompanySettings } from '@shared/schema';
import { db } from '../db';
import { activateCustomerPortalAccess, assertCustomerPortalTransition, cancelCustomerPortalInvite, changeCustomerPortalRole, disableCustomerPortalAccess, getAccessForAdmin, listCustomerPortalAccess, suspendCustomerPortalAccess } from '../services/customerPortalAccessService';
import { candidateTargets, enablePortalForCompanies, listPortalOnboardingBatches, listPortalOnboardingCompanies, runPortalOnboardingAction } from '../services/customerPortalOnboardingService';
import { defineStaffProtected, defineStaffRead, StaffOperationError, type StaffOperationActor, type StaffOperationRegistry, type StaffOperationTransaction } from './index';

const id = z.string().min(1).max(128);
const available = (a: StaffOperationActor) => a.organizationRole === 'owner' || a.organizationRole === 'admin';
const scope = (a: StaffOperationActor) => ({ organizationId: a.organizationId, actorUserId: a.userId, actorMeta: { ipAddress: a.ipAddress, userAgent: a.userAgent } });
const revision = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const accessView = ({ id, customerId, contactId, userId, status, email, displayName, accessRole, inviteSentAt, createdAt, lastLoginAt }: Awaited<ReturnType<typeof getAccessForAdmin>>) =>
  ({ id, customerId, contactId, userId, status, email, displayName, accessRole, inviteSentAt, createdAt, lastLoginAt });

const transitions = [
  ['cancel-invite', 'Cancel portal invitation', 'DISABLED', cancelCustomerPortalInvite],
  ['suspend', 'Suspend portal user', 'SUSPENDED', suspendCustomerPortalAccess],
  ['disable', 'Disable portal access', 'DISABLED', disableCustomerPortalAccess],
  ['activate', 'Activate portal access', 'ACTIVE', activateCustomerPortalAccess],
] as const;

async function companySelection(a: StaffOperationActor, ids: string[], tx?: StaffOperationTransaction) {
  const store = tx ?? db;
  const query = store.select({ id: customers.id, name: customers.companyName }).from(customers)
    .where(and(eq(customers.organizationId, a.organizationId), inArray(customers.id, ids))).orderBy(customers.id);
  const rows = await (tx ? query.for('update') : query);
  if (rows.length !== new Set(ids).size) throw new StaffOperationError(404, 'Company selection unavailable.');
  const settings = await store.select({ id: customerPortalCompanySettings.customerId, state: customerPortalCompanySettings.state })
    .from(customerPortalCompanySettings).where(and(eq(customerPortalCompanySettings.organizationId, a.organizationId), inArray(customerPortalCompanySettings.customerId, ids)));
  return rows.map(row => ({ ...row, state: settings.find(s => s.id === row.id)?.state ?? 'enabled' }));
}

export function registerCustomerPortalOperations(ops: StaffOperationRegistry) {
  const filters = z.object({ filter: z.string().max(80).optional(), search: z.string().max(256).optional() }).strict();
  ops.register(defineStaffRead({ id: 'portal.companies', description: 'Review portal onboarding eligibility and invitations.', available,
    transports: [{ method: 'GET', path: '/api/customer-portal-onboarding/companies' }], input: filters,
    authorize: () => {}, read: (a, args) => listPortalOnboardingCompanies(a.organizationId, args) }));
  const csvPath = '/api/customer-portal-onboarding/export.csv';
  ops.register(defineStaffRead({ id: 'portal.exportOnboarding', description: 'Download the current filtered onboarding review as a CSV.', available,
    transports: [{ method: 'GET', path: csvPath }], input: filters, authorize: () => {},
    async read(actor, args) {
      const query = new URLSearchParams();
      if (args.filter !== undefined) query.set('filter',args.filter);
      if (args.search !== undefined) query.set('search',args.search);
      const {rows} = await listPortalOnboardingCompanies(actor.organizationId,args);
      return {rows,href:query.size ? `${csvPath}?${query}` : csvPath};
    }, projectForDispatch: (_actor, result) => ({href:(result as {href:string}).href,contentType:'text/csv'}) }));
  ops.register(defineStaffRead({ id: 'portal.batches', description: 'List portal onboarding batch outcomes.', available,
    transports: [{ method: 'GET', path: '/api/customer-portal-onboarding/batches' }], input: z.object({ limit: z.number().int().min(1).max(50).optional() }).strict(), authorize: () => {},
    read: async (a, { limit }) => (await listPortalOnboardingBatches(a.organizationId, limit)).map(({ id, action, status, total, pending, sent, failed, skipped, accepted, startedAt, completedAt, createdAt, errorMessage }) => ({ id, action, status, total, pending, sent, failed, skipped, accepted, startedAt, completedAt, createdAt, needsReconciliation:errorMessage==='PORTAL_MAIL_RECONCILIATION_REQUIRED' })) }));
  ops.register(defineStaffRead({ id: 'portal.access', description: 'List portal access for a customer.', available,
    transports: [{ method: 'GET', path: '/api/customers/:customerId/portal-access' }], input: z.object({ customerId: id }).strict(), authorize: () => {},
    read: async (a, args) => (await listCustomerPortalAccess(a.organizationId, args.customerId)).map(accessView) }));

  for (const [action, description, state, update] of transitions) {
    ops.register(defineStaffProtected({ id: `portal.${action}`, description, version: '1', effects: [description, 'Record portal audit'], available,
      transports: [{ method: 'POST', path: `/api/customer-portal-access/:accessId/${action}` }], input: z.object({ accessId: id }).strict(),
      authorize: async (a, args, tx) => { const row = await getAccessForAdmin(a.organizationId, args.accessId, tx); assertCustomerPortalTransition(row.status, state); },
      authorizeReceipt: async (a, args, tx) => { await getAccessForAdmin(a.organizationId, args.accessId, tx); },
      preview: async (a, args, tx) => { const row = await getAccessForAdmin(a.organizationId, args.accessId, tx); return {
        summary: `${description}: ${row.email}`, details: { customerId: row.customerId, accessId: row.id, from: row.status, to: state }, revision: revision([accessView(row), row.updatedAt]) }; },
      execute: async (a, args, tx) => accessView(await update({ ...scope(a), accessId: args.accessId, tx })) }));
  }

  const roleTarget = async (a: StaffOperationActor, args: { customerId: string; accessId: string }, tx?: StaffOperationTransaction) => {
    const row = await getAccessForAdmin(a.organizationId, args.accessId, tx);
    if (row.customerId !== args.customerId) throw new StaffOperationError(404, 'Portal access unavailable.');
    return row;
  };
  ops.register(defineStaffProtected({ id: 'portal.change_role', description: 'Change a portal user role for this customer.', available, version: '1', effects: ['Change customer portal permissions', 'Record portal audit'],
    transports: [{ method: 'POST', path: '/api/customers/:customerId/portal-access/:accessId/role' }], input: z.object({ customerId: id, accessId: id, role: z.enum(PORTAL_ROLES), expectedRole: z.enum(PORTAL_ROLES) }).strict(),
    authorize: async (a, args, tx) => { if ((await roleTarget(a, args, tx)).accessRole !== args.expectedRole) throw new StaffOperationError(409, 'Portal role changed. Review the current role.'); },
    authorizeReceipt: async (a, args, tx) => { await roleTarget(a, args, tx); },
    preview: async (a, args, tx) => { const row = await roleTarget(a, args, tx); return { summary: `Change ${row.email} from ${row.accessRole} to ${args.role}`, details: { ...args }, revision: revision([accessView(row), row.updatedAt]) }; },
    execute: async (a, args, tx) => accessView(await changeCustomerPortalRole({ ...scope(a), ...args, tx })) }));

  ops.register(defineStaffProtected({ id: 'portal.enable_companies', description: 'Enable portal access for selected companies; suspended companies are skipped.', available, version: '1', effects: ['Enable company portal', 'Record onboarding audit'],
    transports: [{ method: 'POST', path: '/api/customer-portal-onboarding/actions' }], input: z.object({ action: z.literal('enable_companies'), customerIds: z.array(id).min(1).max(500) }).strict(),
    authorize: async (a, args, tx) => { await companySelection(a, args.customerIds, tx); },
    preview: async (a, args, tx) => { const companies = await companySelection(a, args.customerIds, tx); return { summary: `Enable portal for ${companies.filter(c => c.state !== 'suspended').length} selected companies`, details: { companies }, revision: revision(companies) }; },
    execute: async (a, args, tx) => ({ action: args.action, ...(await enablePortalForCompanies({ ...scope(a), customerIds: args.customerIds, tx })) }) }));

  const suspendInput = z.object({ action: z.literal('suspend_portal_users'), accessIds: z.array(id).max(500).optional(), contactIds: z.array(id).max(500).optional() }).strict();
  async function suspensionSelection(a: StaffOperationActor, args: z.infer<typeof suspendInput>, tx?: StaffOperationTransaction) {
    const targets = (await candidateTargets(a.organizationId, args, tx)).sort((a, b) => a.contactId.localeCompare(b.contactId));
    if (!targets.length || args.accessIds?.some(id => !targets.some(t => t.accessId === id)) || args.contactIds?.some(id => !targets.some(t => t.contactId === id))) throw new StaffOperationError(404, 'Portal user selection unavailable.');
    return Promise.all(targets.map(async t => { const row = await getAccessForAdmin(a.organizationId, t.accessId!, tx); return { accessId: row.id, customerId: row.customerId, contactId: row.contactId, email: row.email, status: row.status, role: row.accessRole }; }));
  }
  ops.register(defineStaffProtected({ id: 'portal.suspend_users', description: 'Suspend selected active portal users in an onboarding batch.', available, version: '1', effects: ['Suspend active portal users', 'Record onboarding batch and audits'], input: suspendInput,
    transports: [{ method: 'POST', path: '/api/customer-portal-onboarding/actions' }], authorize: async (a, args, tx) => { await suspensionSelection(a, args, tx); },
    preview: async (a, args, tx) => { const users = await suspensionSelection(a, args, tx); return { summary: `Suspend ${users.filter(u => u.status === 'ACTIVE').length} active portal users`, details: { users }, revision: revision(users) }; },
    execute: async (a, args, tx) => { const result = await runPortalOnboardingAction({ ...scope(a), actionInput: args, tx }); return { action: result.action, counts: result.counts, batchId: result.batch?.id }; } }));
}
