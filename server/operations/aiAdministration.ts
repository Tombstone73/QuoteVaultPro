import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { aiSettingsUpdateSchema, type AiSettingsUpdate } from '@shared/aiFoundationContracts';
import { auditLogs, userOrganizations } from '@shared/schema';
import { db } from '../db';
import { aiProviderResolver } from '../services/ai/aiProviderResolver';
import { AiSettingsService, aiSettingsService } from '../services/ai/aiSettingsService';
import { DrizzleAiFoundationRepository } from '../storage/aiFoundation.repo';
import { defineStaffProtected, defineStaffRead, StaffOperationError, type StaffOperationActor, type StaffOperationTransaction } from './index';
import { capturedSettingsInput, privateRevision, settingsCapture, settingsReceiptOwner } from './settingsCapture';

const admin = (actor: StaffOperationActor) => ['owner', 'admin'].includes(actor.organizationRole ?? '');
async function activeStaff(a: StaffOperationActor, tx?: StaffOperationTransaction) {
  const result = await (tx ?? db).execute(sql`select 1 from ${userOrganizations} join users u on u.id=${userOrganizations.userId} join organizations o on o.id=${userOrganizations.organizationId}
    where ${userOrganizations.organizationId}=${a.organizationId} and ${userOrganizations.userId}=${a.userId} and ${userOrganizations.role}::text=${a.organizationRole} and ${userOrganizations.isActive}
    and not o.is_archived and o.delete_state='active' and u.account_type='INTERNAL_USER' and u.role <> 'customer' and not u.must_set_password
    ${tx ? sql`for share` : sql``}`);
  return !!result.rows.length;
}
export const aiAdminPolicy = { available: (a: StaffOperationActor, tx?: StaffOperationTransaction) => admin(a) && activeStaff(a, tx), authorize: () => {} };
const empty = z.object({}).strict();
export const aiCapabilities = defineStaffRead({ id: 'ai.capabilities', description: 'Read enabled AI features and staff permissions.',
  input: empty, pureReadFields: {}, available: activeStaff, authorize: () => {}, transports: [{ method: 'GET', path: '/api/ai/capabilities' }],
  read: a => aiProviderResolver.getCapabilities(a.organizationId, { canManageSettings: admin(a), canRunBugReview: admin(a) }) });
export const aiSettings = defineStaffRead({ ...aiAdminPolicy, id: 'ai.settings', description: 'Read organization AI settings without credentials.',
  input: empty, pureReadFields: {}, transports: [{ method: 'GET', path: '/api/ai/settings' }], read: a => aiSettingsService.getSettings(a.organizationId) });

const inputs = settingsCapture<AiSettingsUpdate>();
export async function captureAiSettings(a: StaffOperationActor, body: unknown) {
  if (!await aiAdminPolicy.available(a)) throw new StaffOperationError(403, 'Organization administrator required.');
  const patch = aiSettingsUpdateSchema.safeParse(body);
  if (!patch.success || !Object.keys(patch.data).length) throw new StaffOperationError(400, 'Invalid AI settings edit.');
  return inputs.capture(a, patch.data);
}
const service = (tx: StaffOperationTransaction) => new AiSettingsService(new DrizzleAiFoundationRepository(tx));
// Serialize the empty-row case as well as changes to an existing settings row.
async function lockSettings(a: StaffOperationActor, tx: StaffOperationTransaction) {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`ai-settings:${a.organizationId}`},0))`);
}
export const editAiSettings = defineStaffProtected({ ...aiAdminPolicy, id: 'ai.edit_settings', version: '1', input: capturedSettingsInput,
  description: 'Apply the settings edit captured in the authenticated AI settings form.', effects: ['Apply the captured organization AI settings.'],
  transports: [{ method: 'PATCH', path: '/api/ai/settings' }], authorizeReceipt: settingsReceiptOwner,
  async preview(a, { handle }, tx) {
    const patch = inputs.resolve(a, handle);
    if (tx) await lockSettings(a, tx);
    const current = await (tx ? service(tx) : aiSettingsService).getSettings(a.organizationId);
    const { apiKey, ...changes } = patch;
    return { summary: 'Apply the captured AI settings edit.', revision: privateRevision([current, patch]),
      details: { ownerId: a.userId, organizationId: a.organizationId, changes, credentialEffect: apiKey ? 'replace' : patch.clearApiKey || patch.mode === 'disabled' || patch.mode === 'printershero_managed' ? 'clear' : 'unchanged' } };
  },
  async execute(a, { handle }, tx) {
    await lockSettings(a, tx);
    const patch = inputs.resolve(a, handle, true);
    const data = await service(tx).updateSettings(a.organizationId, patch).catch(() => {
      throw new StaffOperationError(500, 'Failed to update AI settings.');
    });
    await tx.insert(auditLogs).values({ organizationId: a.organizationId, userId: a.userId, userName: a.email,
      actionType: 'UPDATE', entityType: 'organization_ai_settings', entityId: a.organizationId, entityName: 'AI Settings',
      description: 'Organization AI settings updated.', newValues: { changedFields: Object.keys(patch) }, ipAddress: a.ipAddress, userAgent: a.userAgent });
    return data;
  } });
