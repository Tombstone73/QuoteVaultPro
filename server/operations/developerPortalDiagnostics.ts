import type { Request } from 'express';
import { z } from 'zod';
import { defineStaffRead, StaffOperationError, type StaffOperationActor } from './index';
import { developerMembershipRole, diagnosticSelectionRevision, listDiagnosticSelections, ownsDiagnostic, resolveDiagnosticTarget, resolveDeveloperPortalImpersonation } from '../services/developerPortalImpersonationService';

const id = z.string().min(1).max(128);
const customer = z.object({ customerId: id }).strict();
export const selection = customer.extend({ accessId: id, selectionRevision: z.string().regex(/^[a-f0-9]{64}$/) }).strict();
export const sessionSelection = z.object({ accessId: id, startedAt: z.string().datetime() }).strict();
const nativeRequests = new WeakMap<StaffOperationActor, Request>();
const available = async (a: StaffOperationActor) => !!a.organizationRole && await developerMembershipRole(a.userId, a.organizationId) === a.organizationRole;
async function authorize(a: StaffOperationActor) {
  if (!await available(a)) throw new StaffOperationError(403, 'Developer access required.');
}
// Only the authenticated route can bind its own marker; no session selector in chat.
export async function diagnosticActor(req: Request, session = false): Promise<StaffOperationActor> {
  const user = req.user as {id?: string; claims?: {sub?: string}} | undefined;
  const marker = req.session?.developerPortalImpersonation;
  const org = session ? marker?.organizationId : req.organizationId;
  if (!org || !user?.id || (user.claims?.sub && user.claims.sub !== user.id) || (session && (!marker || !ownsDiagnostic(req, marker)))) throw new StaffOperationError(403, 'Developer session unavailable.');
  const actor = { organizationId: org, userId: user.id, organizationRole: await developerMembershipRole(user.id, org), permissions: [] };
  if (session) nativeRequests.set(actor, req);
  return actor;
}
async function listSelections(a: StaffOperationActor, {customerId}: z.infer<typeof customer>) {
    const rows = await listDiagnosticSelections(a.organizationId, customerId);
    if (rows.some(row => row.organizationId !== a.organizationId || row.customerId !== customerId)) throw new StaffOperationError(403, 'Selected login unavailable.');
    await authorize(a);
    return rows.map(row => ({ id: row.id, userId: row.userId, contactId: row.contactId, accessRole: row.accessRole, status: row.status, email: row.email,
      displayName: row.displayName, inviteSentAt: row.inviteSentAt, createdAt: row.createdAt, lastLoginAt: row.lastLoginAt, selectionRevision: diagnosticSelectionRevision(a.userId, row) }));
}
const access = defineStaffRead({ id: 'platform.portal_diagnostics.access', description: 'List scoped portal logins for native developer diagnostic selection.',
  transports: [{method:'GET',path:'/api/customers/:customerId/portal-impersonation/access'}], input: customer, available, authorize, read: listSelections });
const start = defineStaffRead({ id: 'platform.portal_diagnostics.start', description: 'Check the reviewed portal login selection. Only the attended browser can start a diagnostic session.',
  transports: [{method:'POST',path:'/api/portal/impersonation/start'}], input: selection, available, authorize,
  async read(a, input) {
    const rows = await listSelections(a, input);
    const match = rows.find(row => row.id === input.accessId && row.status === 'ACTIVE');
    if (!match?.contactId || !match.userId) throw new StaffOperationError(403, 'Selected login unavailable.');
    const target = await resolveDiagnosticTarget({ organizationId: a.organizationId, customerId: input.customerId, accessId: match.id,
      targetUserId: match.userId, targetEmail: match.email.trim().toLowerCase(), targetContactId: match.contactId });
    if (input.selectionRevision !== match.selectionRevision || input.selectionRevision !== diagnosticSelectionRevision(a.userId, target.access)) throw new StaffOperationError(409, 'Review the selected customer login again.');
    await authorize(a);
    return { customerId: input.customerId, accessId: match.id, email: match.email, selectionRevision: match.selectionRevision, attended: true };
  } });
const sessionAvailable = (a: StaffOperationActor) => nativeRequests.has(a) && available(a);
const inspect = defineStaffRead({ id: 'platform.portal_diagnostics.inspect', description: 'Inspect only the authenticated developer browser session.',
  transports: [{method:'GET',path:'/api/portal/impersonation/session'}], input: z.object({}).strict(), available: sessionAvailable, authorize,
  async read(a) {
    const req = nativeRequests.get(a);
    const marker = req?.session.developerPortalImpersonation;
    if (!req || !marker) throw new StaffOperationError(403, 'Developer session unavailable.');
    const target = await resolveDeveloperPortalImpersonation(req, marker);
    return { customerId: marker.customerId, customerName: target.customer.companyName, accessId: marker.accessId, contactName: target.contactName, email: target.access.email, role: target.access.accessRole, startedAt: marker.startedAt, expiresAt: marker.expiresAt, returnTo: marker.returnTo, readOnly: true };
  } });
const end = defineStaffRead({ id: 'platform.portal_diagnostics.end', description: 'Check the exact diagnostic session selected for attended exit. Does not change identity.',
  transports: [{method:'POST',path:'/api/portal/impersonation/end'}], input: sessionSelection, available: sessionAvailable, authorize,
  async read(a, input) {
    const marker = nativeRequests.get(a)?.session.developerPortalImpersonation;
    if (!marker || marker.accessId !== input.accessId || marker.startedAt !== input.startedAt) throw new StaffOperationError(409, 'Diagnostic session changed.');
    return { attended: true };
  } });
export const diagnosticOperations = { access, start, inspect, end };
