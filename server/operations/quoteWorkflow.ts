import { createHash } from 'node:crypto';
import { and, asc, eq } from 'drizzle-orm';
import { z } from 'zod';
import { inboundOrderRecords, quotes, quoteWorkflowStates } from '@shared/schema';
import { APPROVED_LOCK_MESSAGE, CONVERTED_LOCK_MESSAGE, isQuoteLocked } from '@shared/quoteWorkflow';
import { db } from '../db';
import { getQuoteWorkflowState } from '../routes/helpers/quoteWorkflow.helpers';
import { InboundOrdersRepository } from '../storage/inboundOrders.repo';
import { QuotesRepository } from '../storage/quotes.repo';
import { defineStaffProtected, defineStaffRead, StaffOperationError, type StaffOperationTransaction } from './index';

const target = z.object({ quoteId: z.string().min(1) }).strict();
const states = { approve: 'staff_approved', reject: 'rejected', request_changes: 'change_requested' } as const;
async function load(organizationId: string, quoteId: string, tx?: StaffOperationTransaction) {
  const executor = tx ?? db;
  const query = executor.select().from(quotes).where(and(eq(quotes.organizationId, organizationId), eq(quotes.id, quoteId))).limit(1);
  const [quote] = await (tx ? query.for('update') : query);
  if (!quote) throw new StaffOperationError(404, 'Quote not found');
  const workflow = executor.select().from(quoteWorkflowStates).where(eq(quoteWorkflowStates.quoteId, quoteId));
  const [current] = await (tx ? workflow.for('update') : workflow);
  return { quote, current: current ?? null };
}

export const quoteWorkflowRead = defineStaffRead({ id: 'quotes.workflow', mcpRead: true, input: target, description: 'Read a quote staff workflow decision.',
  transports: [{ method: 'GET', path: '/api/quotes/:id/workflow' }], available: () => true, authorize: () => {},
  read: async (actor, input) => ({ success: true, data: (await load(actor.organizationId, input.quoteId)).current }),
});

export function quoteDecision(action: keyof typeof states) {
  const approval = action === 'approve';
  return defineStaffProtected({ id: `quotes.${action}`, input: target.extend(action === 'approve' ? {} : { note: z.string().nullable().optional() }),
    transports: [{ method: 'POST', path: `/api/quotes/:id/${action.replace('_', '-')}` }],
    version: '1', description: `Record the ${states[action]} decision on a quote.`,
    effects: approval ? ['Record staff approval', 'Update linked inbound records awaiting quote acceptance'] : ['Record quote workflow decision'],
    available: actor => ['owner','admin','manager'].includes(actor.organizationRole ?? ''),
    async authorize(actor, { quoteId }, tx) {
      // Inbound conversion also takes this advisory lock before the Quote row.
      if (approval && tx) await new InboundOrdersRepository(tx as unknown as typeof db).lockQuoteLinkage(actor.organizationId);
      const { quote } = await load(actor.organizationId, quoteId, tx);
      const state = getQuoteWorkflowState(quote);
      if (isQuoteLocked(state)) throw new StaffOperationError(409, state === 'approved' ? APPROVED_LOCK_MESSAGE : CONVERTED_LOCK_MESSAGE);
    },
    async authorizeReceipt(actor, { quoteId }, tx) { await load(actor.organizationId, quoteId, tx); },
    async preview(actor, input, tx) {
      const { quote, current } = await load(actor.organizationId, input.quoteId, tx);
      const inbound = (tx ?? db).select({ id: inboundOrderRecords.id, status: inboundOrderRecords.status, updatedAt: inboundOrderRecords.updatedAt }).from(inboundOrderRecords)
        .where(and(eq(inboundOrderRecords.organizationId, actor.organizationId), eq(inboundOrderRecords.createdQuoteId, input.quoteId))).orderBy(asc(inboundOrderRecords.id));
      const details = { quoteId: quote.id, number: quote.displayNumber ?? quote.quoteNumber, quoteRevision: quote.revision,
        before: current, decision: states[action], note: 'note' in input ? input.note ?? null : null, linkedInbound: approval ? await (tx ? inbound.for('update') : inbound) : [] };
      return { summary: `Record ${states[action]} for quote ${details.number}.`, details, revision: createHash('sha256').update(JSON.stringify(details)).digest('hex') };
    },
    async execute(actor, input, tx) {
      const { quote, current } = await load(actor.organizationId, input.quoteId, tx);
      const repo = new QuotesRepository(tx);
      const note = 'note' in input && typeof input.note === 'string' ? input.note || null : null;
      const patch = { status: states[action], ...(approval ? { approvedByStaffUserId: actor.userId } : action === 'reject' ? { rejectionReason: note, rejectedByUserId: actor.userId } : { staffNotes: note }) };
      const data = current ? await repo.updateQuoteWorkflowState(quote.id, patch) : await repo.createQuoteWorkflowState({ quoteId: quote.id, ...patch });
      if (approval) await new InboundOrdersRepository(tx as unknown as typeof db).markLinkedQuoteCompleted({ organizationId: actor.organizationId, quoteId: quote.id,
        actorUserId: actor.userId, quoteStatus: quote.status, completionSource: 'quote_staff_approval' });
      return { success: true, data };
    },
  });
}
