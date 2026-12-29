import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { auditLogs, organizations } from '@shared/schema';
import { filePrefixToolsEnabledFromSettings, withFilePrefixToolsSetting } from '@shared/filePrefixTools';
import { db } from '../db';
import { defineStaffRead, defineStaffProtected, StaffOperationError, type StaffOperationActor, type StaffOperationTransaction } from './index';
import { tenantAdmin } from './memberships';
import { inboundEmailIntakeSettingsPatchSchema, resolveInboundEmailIntakeSettingsFromPreferences } from '@shared/inboundEmailIntakeSettings';
import { InboundEmailIntakeSettingsService } from '../services/inboundEmailIntakeSettingsService';

const policy = { available: tenantAdmin, authorize: () => {} };
const taxPath = '/api/organization/tax-settings';
const fields = { taxEnabled: organizations.taxEnabled, defaultTaxRate: organizations.defaultTaxRate };
const project = (row: { taxEnabled: boolean | null; defaultTaxRate: string | null }) => ({ taxEnabled: row.taxEnabled !== false, defaultTaxRate: Number(row.defaultTaxRate ?? 0) });
async function tax(a: StaffOperationActor, tx?: StaffOperationTransaction) {
  const q = (tx ?? db).select(fields).from(organizations).where(eq(organizations.id, a.organizationId)).limit(1);
  const [row] = await (tx ? q.for('update') : q);
  if (!row) throw new StaffOperationError(404, 'Organization not found');
  return project(row);
}
export const readTax = defineStaffRead({ ...policy, id: 'organization.salesTax', mcpRead: true, description: 'Read the organization sales tax settings.',
  transports: [{ method: 'GET', path: taxPath }], input: z.object({}).strict(), read: a => tax(a) });
export const updateTax = defineStaffProtected({ ...policy, id: 'organization.updateSalesTax', description: 'Set the current organization sales tax policy using a decimal rate.',
  transports: [{ method: 'PATCH', path: taxPath }], version: '1', effects: ['Update organization sales tax defaults and record the change in the audit log'],
  input: z.object({ taxEnabled: z.boolean(), defaultTaxRate: z.number().finite().min(0).max(0.3) }).strict(),
  preview: async (a, i, tx) => { const before = await tax(a, tx); return { summary: 'Set organization sales tax defaults', details: { before, after: { ...i, defaultTaxRate: Number(i.defaultTaxRate.toFixed(4)) } }, revision: JSON.stringify(before) }; },
  execute: async (a, i, tx) => {
    const [updated] = await tx.update(organizations).set({ taxEnabled: i.taxEnabled, defaultTaxRate: i.defaultTaxRate.toFixed(4), updatedAt: new Date() }).where(eq(organizations.id, a.organizationId)).returning(fields);
    if (!updated) throw new StaffOperationError(404, 'Organization not found');
    await tx.insert(auditLogs).values({ organizationId: a.organizationId, userId: a.userId, actionType: 'organization.sales_tax.updated', entityType: 'organization', entityId: a.organizationId, description: 'Updated organization sales tax settings', newValues: i });
    return project(updated);
  } });

async function settings(a: StaffOperationActor, tx?: StaffOperationTransaction) {
  const q = (tx ?? db).select({ settings: organizations.settings }).from(organizations).where(eq(organizations.id, a.organizationId)).limit(1);
  const [row] = await (tx ? q.for('update') : q);
  if (!row) throw new StaffOperationError(404, 'Organization not found');
  return row.settings;
}
export const updatePrefixTools = defineStaffProtected({ ...policy, id: 'organization.updateFilePrefixTools', description: 'Enable or disable File Prefix Tools for the current organization.',
  transports: [{ method: 'PATCH', path: '/api/organization/preferences/file-prefix-tools' }], version: '1', effects: ['Change the File Prefix Tools preference only'], input: z.object({ enabled: z.boolean() }).strict(),
  preview: async (a, i, tx) => { const before = filePrefixToolsEnabledFromSettings(await settings(a, tx)); return { summary: 'Change the File Prefix Tools preference', details: { before, enabled: i.enabled }, revision: String(before) }; },
  execute: async (a, i, tx) => {
    const current = await settings(a, tx);
    await tx.update(organizations).set({ settings: withFilePrefixToolsSetting(current, i.enabled), updatedAt: new Date() }).where(eq(organizations.id, a.organizationId));
    return { enabled: i.enabled };
  } });

export const updateEmailIntake = defineStaffProtected({ ...policy, id: 'organization.updateEmailIntake', description: 'Change inbound email intake, pull pause, or AI correction reason policy for this organization.',
  transports: [{ method: 'PATCH', path: '/api/organization/preferences/inbound-email-intake' }], version: '1', effects: ['Change inbound email intake policy and audit policy changes'], input: inboundEmailIntakeSettingsPatchSchema,
  preview: async (a, i, tx) => {
    const current = await settings(a, tx) as { preferences?: unknown } | null;
    const before = resolveInboundEmailIntakeSettingsFromPreferences(current?.preferences);
    return { summary: 'Change organization inbound email intake policy', details: { before, after: { ...before, ...i } }, revision: JSON.stringify(before) };
  },
  execute: async (a, i, tx) => {
    await settings(a, tx); // Lock the preference row before the service merges and audits the change.
    return new InboundEmailIntakeSettingsService(tx).updateSettings(a.organizationId, i, { userId: a.userId, userName: a.email, ipAddress: a.ipAddress, userAgent: a.userAgent });
  } });
