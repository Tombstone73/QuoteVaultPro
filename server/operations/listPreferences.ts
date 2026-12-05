import { and, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { listSettings } from '@shared/schema';
import { TRAVELER_PRINTER_PREFERENCE_LIST_KEY } from '@shared/travelerPrinterPreferences';
import { db } from '../db';
import { boundedStaffDocument } from './boundedStaffDocument';
import { defineStaffProtected, defineStaffRead, type StaffOperationActor, type StaffOperationTransaction } from './index';
import { fingerprint } from './readEvidence';

const path = '/api/list-settings/:listKey';
const selector = z.object({ listKey: z.string().min(1).max(256) }).strict();
const order = z.array(z.string().min(1));
const column = z.object({ visible: z.boolean(), width: z.number().finite().positive(), displayName: z.string().optional() }).strict();
const tableColumn = z.object({ id: z.string().min(1), label: z.string(), visible: z.boolean(), order: z.number().int().nonnegative().optional(),
  width: z.number().finite().positive().optional(), minWidth: z.number().finite().positive().optional(), maxWidth: z.number().finite().positive().optional(),
  locked: z.boolean().optional(), required: z.boolean().optional(),
}).strict();
const settingsMap = boundedStaffDocument(z.object({
  columnLabels: z.record(z.string()).optional(), columnVisible: z.record(z.boolean()).optional(),
  columnOrder: order.optional(), dateFormat: z.string().optional(), defaultDestinationId: z.string().optional(),
  _columnOrder: order.optional(), _autoFit: z.boolean().optional(),
}).strict().catchall(column));
const settings = z.union([settingsMap, z.array(tableColumn)]);

async function current(actor: StaffOperationActor, listKey: string, tx?: StaffOperationTransaction) {
  // A missing row cannot be locked FOR UPDATE. Serialize both first inserts and replacements.
  if (tx) await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${JSON.stringify(['list-settings', actor.organizationId, actor.userId, listKey])}, 0))`);
  const query = (tx ?? db).select().from(listSettings).where(and(eq(listSettings.organizationId, actor.organizationId),
    eq(listSettings.userId, actor.userId), eq(listSettings.listKey, listKey))).limit(1);
  return (await (tx ? query.for('update') : query))[0];
}

const policy = { available: () => true, authorize: () => {} };
export const readListSettings = defineStaffRead({ ...policy, id: 'organization.list_settings.read',
  transports: [{ method: 'GET', path }], description: 'Read your private list preferences in the current organization.', input: selector,
  read: async (actor, { listKey }) => ({ settings: (await current(actor, listKey))?.settingsJson ?? {} }),
});

export const saveListSettings = defineStaffProtected({ ...policy, id: 'organization.list_settings.save', version: '1',
  transports: [{ method: 'PUT', path }], description: 'Replace your private field layout and list preferences in the current organization.',
  effects: ['Replace settings for this list for the signed-in staff member only'],
  // The dedicated Traveler write checks that the destination is available for this tenant.
  input: selector.extend({ settings }).refine(i => i.listKey !== TRAVELER_PRINTER_PREFERENCE_LIST_KEY, 'Use the Traveler printer preference operation.'),
  preview: async (actor, { listKey, settings }, tx) => {
    const row = await current(actor, listKey, tx);
    return { summary: 'Replace private list preferences', details: { listKey, before: row?.settingsJson ?? {}, after: settings },
      revision: fingerprint([actor.organizationId, actor.userId, listKey, row?.id, row?.updatedAt, row?.settingsJson]) };
  },
  execute: async (actor, { listKey, settings }, tx) => {
    await current(actor, listKey, tx);
    const [updated] = await tx.insert(listSettings).values({ organizationId: actor.organizationId, userId: actor.userId, listKey, settingsJson: settings })
      .onConflictDoUpdate({ target: [listSettings.organizationId, listSettings.userId, listSettings.listKey], set: { settingsJson: settings, updatedAt: sql`clock_timestamp()` } })
      .returning({ settings: listSettings.settingsJson });
    return { success: true, settings: updated.settings };
  },
});
