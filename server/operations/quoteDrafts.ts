import { and, eq } from 'drizzle-orm';
import { quotes, quoteListNotes } from '@shared/schema';
import { savedQuoteLineTotalsMatch } from '@shared/quoteProposalPresentation';
import { defineStaffProtected, StaffOperationError, type StaffOperationActor, type StaffOperationTransaction } from './index';
import { quoteCreateRequestSchema } from '../services/assistant/quoteApplicationContract';
import { quoteDraftIntakeService } from '../services/assistant/quoteDraftIntakeService';
import { assertQuoteEditorReviewMatches, quoteEditorOperationService, quoteEditorRequestSchema } from '../services/assistant/quoteEditorOperationService';
import { QuotesRepository } from '../storage/quotes.repo';
import { quoteConfiguration, quoteEditorState } from './quoteChoices';

const staff = (actor: StaffOperationActor) => ['owner','admin','employee','manager'].includes(actor.organizationRole ?? '');

// During confirmed GO the runner reprices and compares the immutable review inside
// its transaction. Consume that exact priced payload, not a second pricing query.
function pinned<T>() {
  const values = new WeakMap<StaffOperationTransaction, { key: string; value: T }>();
  const key = (actor: StaffOperationActor, input: unknown) => JSON.stringify([actor.organizationId, actor.userId, input]);
  return {
    remember(tx: StaffOperationTransaction | undefined, actor: StaffOperationActor, input: unknown, value: T) {
      if (tx) values.set(tx, { key: key(actor, input), value });
    },
    take(tx: StaffOperationTransaction, actor: StaffOperationActor, input: unknown) {
      const entry = values.get(tx);
      values.delete(tx);
      if (entry && entry.key !== key(actor, input)) throw new StaffOperationError(409, 'The priced quote input changed.');
      return entry?.value;
    },
  };
}

export function quoteDraftOperations() {
const createPricing = pinned<Awaited<ReturnType<typeof quoteDraftIntakeService.priceStructuredDraft>>>();
const createPricedQuote = defineStaffProtected({ id: 'quotes.prepare_create', input: quoteCreateRequestSchema,
  choices: () => ({choiceReads:[quoteConfiguration.id]}),
  version: '1', transports: [{ method: 'POST', path: '/api/quotes' }], available: staff, authorize: () => {},
  description: 'Create a draft quote from product choices with native pricing, taxes, delivery and manual price review.', effects: ['Create one draft quote and its priced lines', 'Record the creation audit'],
  async preview(actor, input, tx) {
    const result = await quoteDraftIntakeService.priceStructuredDraft(actor.organizationId, input);
    createPricing.remember(tx, actor, input, result);
    const { quoteIntakeSessionId: _session, ...details } = result.proposal.preview;
    return { summary: result.proposal.summary, revision: result.proposal.fingerprint, details };
  },
  async execute(actor, input, tx) {
    const result = createPricing.take(tx, actor, input) ?? await quoteDraftIntakeService.priceStructuredDraft(actor.organizationId, input);
    const created = await quoteDraftIntakeService.persistStructuredDraft(actor.organizationId, actor.userId, result, tx);
    const actual = await new QuotesRepository(tx).getQuoteById(actor.organizationId, created.id);
    const preview = result.proposal.preview;
    if (!actual || Math.round(Number(actual.totalPrice) * 100) !== preview.totalCents || !savedQuoteLineTotalsMatch(preview.lineItems, actual.lineItems)) {
      throw new StaffOperationError(409, 'The stored quote differs from the reviewed price. Creation rolled back.');
    }
    return { success: true, data: created };
  },
});

const editPricing = pinned<Awaited<ReturnType<typeof quoteEditorOperationService.priceStructuredEdit>>>();
const savePricedQuoteEdit = defineStaffProtected({ id: 'quotes.editor_save', input: quoteEditorRequestSchema,
  choices: () => ({choiceReads:[quoteEditorState.id, quoteConfiguration.id]}),
  version: '1', transports: [{ method: 'PATCH', path: '/api/quotes/:id/editor-save' }], available: staff,
  description: 'Save reviewed draft quote edits, including line changes, staff prices, and recalculated totals.', effects: ['Save quote header and line changes', 'Recalculate quote totals and record the edit audit'],
  async authorize(actor, input, tx) {
    if (tx) {
      const [row] = await tx.select({ id: quotes.id }).from(quotes).where(and(eq(quotes.id, input.quoteId), eq(quotes.organizationId, actor.organizationId))).for('update');
      if (!row) throw new StaffOperationError(404, 'Quote not found');
    }
  },
  async preview(actor, input, tx) {
    const result = await quoteEditorOperationService.priceStructuredEdit(actor.organizationId, input);
    editPricing.remember(tx, actor, input, result);
    const { quoteIntakeSessionId: _session, ...details } = result.preview;
    return { summary: `Edit quote ${details.quote.displayNumber}: ${details.changes.length} changes; total ${(details.totalCentsAfter / 100).toFixed(2)}.`, revision: details.proposalFingerprint, details };
  },
  async execute(actor, input, tx) {
    const result = editPricing.take(tx, actor, input) ?? await quoteEditorOperationService.priceStructuredEdit(actor.organizationId, input);
    const { saveQuoteEditor } = await import('../routes/quotes.routes');
    return saveQuoteEditor({ organizationId: actor.organizationId, actorUserId: actor.userId, quoteId: input.quoteId, transaction: tx, body: result.payload,
      async onSaved(executor, saved) {
        assertQuoteEditorReviewMatches(result.reviewedSave, saved.quote, saved.created);
        if (result.payload.header.tags !== undefined) {
          const [row] = await executor.select({ label: quoteListNotes.listLabel }).from(quoteListNotes).where(and(eq(quoteListNotes.organizationId, actor.organizationId), eq(quoteListNotes.quoteId, input.quoteId)));
          if ((row?.label ?? null) !== (result.payload.header.tags.map(t => t.trim()).filter(Boolean).join(', ') || null)) throw new StaffOperationError(409, 'The stored tags differ from the reviewed tags.');
        }
      },
    });
  },
});
return {createPricedQuote, savePricedQuoteEdit};
}
