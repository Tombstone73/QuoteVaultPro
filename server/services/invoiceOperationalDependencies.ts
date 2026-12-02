import { hasOperationalEventScope, recordOperationalDependency, type OperationalDependency, type OperationalEventOrigin } from './operationalDependencyEvents';

type InvoiceState = {
  status?: string | null;
  isHistorical?: boolean | null;
  updatedAt?: Date | string | null;
  lastSentAt?: Date | string | null;
  invoiceVersion?: number | null;
  lastSentVersion?: number | null;
  orderId?: string | null;
};

const active = new Set(['finalized', 'billed', 'sent', 'partially_paid', 'overdue']);
const normalized = (status?: string | null) => String(status ?? '').toLowerCase();
const clock = (value?: Date | string | null) => value ? new Date(value).getTime() : null;
const potentialPending = (state?: InvoiceState | null) => !!state && !state.isHistorical && (normalized(state.status) === 'draft' || active.has(normalized(state.status)));
const potentialReady = (state?: InvoiceState | null) => !!state && !!state.orderId && !state.isHistorical && !['paid', 'void'].includes(normalized(state.status));

/** Stage only selectors whose persisted inputs changed; publish after the owner commits. */
export function stageInvoiceTransition(input: {
  organizationId: string; invoiceId: string; previous?: InvoiceState | null; next?: InvoiceState | null; origin: OperationalEventOrigin;
}): void {
  if (!hasOperationalEventScope()) return;
  const { previous, next } = input;
  const beforeStatus = normalized(previous?.status);
  const afterStatus = normalized(next?.status);
  const lifecycleChanged = !previous || !next || beforeStatus !== afterStatus || previous.isHistorical !== next.isHistorical;
  const dependencies: OperationalDependency[] = [];
  if (active.has(beforeStatus) !== active.has(afterStatus)) dependencies.push('invoices.unpaid');
  if ((potentialPending(previous) || potentialPending(next)) &&
      (lifecycleChanged || clock(previous?.updatedAt) !== clock(next?.updatedAt) || clock(previous?.lastSentAt) !== clock(next?.lastSentAt))) {
    dependencies.push('invoices.pendingSend');
  }
  if (potentialReady(previous) !== potentialReady(next) ||
      ((potentialReady(previous) || potentialReady(next)) && clock(previous?.lastSentAt) !== clock(next?.lastSentAt))) {
    dependencies.push('invoices.ready');
  }
  if (dependencies.length) recordOperationalDependency({ organizationId: input.organizationId, entityId: input.invoiceId, dependencies, origin: input.origin });
}

export function stageInvoiceEmailLog(input: { organizationId: string; invoiceId: string; type: string; status: string; origin: OperationalEventOrigin }): void {
  if (!hasOperationalEventScope() || input.type !== 'invoice_send' || !['sent', 'failed'].includes(input.status)) return;
  recordOperationalDependency({ organizationId: input.organizationId, entityId: input.invoiceId,
    dependencies: input.status === 'sent' ? ['invoices.pendingSend', 'invoices.ready'] : ['invoices.pendingSend'], origin: input.origin });
}

/** For confirmed updatedAt-only writes with no workflow/status change. */
export function stageInvoiceTimestampChange(input: {
  organizationId: string; invoiceId: string; status?: string | null; isHistorical?: boolean | null; origin: OperationalEventOrigin;
}): void {
  if (!hasOperationalEventScope() || !potentialPending(input)) return;
  recordOperationalDependency({ organizationId: input.organizationId, entityId: input.invoiceId,
    dependencies: ['invoices.pendingSend'], origin: input.origin });
}
