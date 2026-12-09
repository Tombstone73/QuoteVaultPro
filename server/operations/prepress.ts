import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { prepressSessions as s } from '@shared/schema';
import { db } from '../db';
import { lockWorkflowLines } from '../services/workflowMutationLock';
import { defineStaffProtected, type StaffOperationTransaction } from './index';

export const noteBody = z.object({ note: z.string().optional(), notesText: z.string().optional(), flaggedForQc: z.boolean().optional(),
  issueFlag: z.boolean().optional(), issueType: z.string().nullish(), ifMatchUpdatedAt: z.string().optional() });
const input = noteBody.extend({ sessionId: z.string().regex(/^[\w-]{1,200}$/) }).strict();
function scope(organizationId: string, sessionId: string) { return and(eq(s.id, sessionId), eq(s.organizationId, organizationId)); }
async function session(organizationId: string, sessionId: string, tx?: StaffOperationTransaction) {
  const runner = tx ?? db;
  const where = scope(organizationId, sessionId);
  if (tx) {
    const [ref] = await tx.select({ id: s.lineItemId }).from(s).where(where).limit(1);
    if (!ref) throw Object.assign(new Error('Session not found'), { statusCode: 404 });
    await lockWorkflowLines(tx, organizationId, [ref.id]);
  }
  const q = runner.select({ id: s.id, lineItemId: s.lineItemId, orderId: s.orderId, notesText: s.notesText, issueFlag: s.issueFlag, issueType: s.issueType,
    updatedAt: s.updatedAt, status: s.status }).from(s).where(where).limit(1);
  const [row] = await (tx ? q.for('update') : q);
  if (!row) throw Object.assign(new Error('Session not found'), { statusCode: 404 });
  return row;
}
async function changes(organizationId: string, data: z.infer<typeof input>, tx?: StaffOperationTransaction) {
  const row = await session(organizationId, data.sessionId, tx);
  if (row.status !== 'active') throw Object.assign(new Error('Prepress session is no longer active. Refresh before editing notes.'), { statusCode: 409 });
  if (data.ifMatchUpdatedAt && Date.parse(data.ifMatchUpdatedAt) !== row.updatedAt.getTime()) throw Object.assign(new Error('Notes changed by another user; reload before saving.'), { statusCode: 409 });
  return { row, patch: { notesText: data.notesText ?? data.note, issueFlag: data.issueFlag ?? data.flaggedForQc, issueType: data.issueType } };
}
export async function updatePrepressNote(organizationId: string, data: z.infer<typeof input>, tx: StaffOperationTransaction) {
  const { patch } = await changes(organizationId, data, tx);
  await tx.update(s).set({ ...patch, updatedAt: new Date() }).where(and(scope(organizationId, data.sessionId), eq(s.status, 'active')));
  return { success: true };
}
export const prepressNote = defineStaffProtected({ id: 'prepress.updateNote', version: '1', description: 'Update notes and QC flags for an active prepress session.',
  transports: [{ method: 'POST', path: '/api/prepress/session/:id/note' }], input, effects: ['Update the active prepress session notes or QC fields'],
  available: () => true, authorize: () => {}, async authorizeReceipt(actor, { sessionId }, tx) { await session(actor.organizationId, sessionId, tx); },
  async preview(actor, data, tx) {
    const { row, patch } = await changes(actor.organizationId, data, tx);
    return { summary: `Update prepress notes for line ${row.lineItemId}`, revision: JSON.stringify(row), details: { current: row, changes: patch } };
  }, execute: (actor, data, tx) => updatePrepressNote(actor.organizationId, data, tx),
});
