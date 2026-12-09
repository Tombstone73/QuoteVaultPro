import { isCanonicalOpenOrder } from '@shared/openOrderBadgePolicy';
import { recordOperationalDependency, type OperationalDependency, type OperationalEventOrigin } from './operationalDependencyEvents';

/** Stage only a newly persisted Order that enters the canonical Open bucket. */
export function stageCreatedOrderDependency(input: {
  organizationId: string;
  order: { id: string; state: string | null; statusPillValue?: string | null };
  lineItems?: readonly { workflowState?: string | null; requiresProofApproval?: boolean | null;
    requiresPrepress?: boolean | null }[];
  createdInvoice?: { status?: string | null; isHistorical?: boolean | null } | null;
  origin: OperationalEventOrigin;
}): void {
  if (!isCanonicalOpenOrder(input.order)) return;
  const dependencies: OperationalDependency[] = ['orders.open'];
  if (input.lineItems?.some(line => ['needs_design', 'in_design'].includes(line.workflowState ?? ''))) {
    dependencies.push('design.queue');
  }
  if (input.lineItems?.some(line => line.requiresProofApproval && line.workflowState !== 'no_production_required')) {
    dependencies.push('proofing.queue');
  }
  if (input.lineItems?.some(line => line.requiresPrepress &&
    ['ready_for_prepress', 'in_prepress', 'awaiting_proof_approval'].includes(line.workflowState ?? ''))) {
    dependencies.push('prepress.queue');
  }
  if (input.createdInvoice && !input.createdInvoice.isHistorical && input.createdInvoice.status === 'draft') {
    dependencies.push('invoices.pendingSend');
  }
  recordOperationalDependency({ organizationId: input.organizationId, dependencies,
    entityId: input.order.id, origin: input.origin });
}

/** A guarded hard delete removes the saved Open bucket and may remove child queue rows. */
export function stageDeletedOrderDependencies(input: {
  organizationId: string; order: { id: string; state: string | null; statusPillKey?: string | null;
    statusPillValue?: string | null }; origin: OperationalEventOrigin;
}): void {
  const dependencies: OperationalDependency[] = [];
  if (isCanonicalOpenOrder(input.order)) dependencies.push('orders.open');
  if (input.order.state === 'open') dependencies.push('design.queue', 'proofing.queue', 'prepress.queue');
  if (input.order.state === 'open' || input.order.state === 'production_complete') dependencies.push('fulfillment.queue');
  recordOperationalDependency({ organizationId: input.organizationId, dependencies,
    entityId: input.order.id, origin: input.origin });
}

/** Parent lifecycle inputs gate the child work queues and invoice job-status preset. */
export function orderLifecycleDependencies(previousState: string | null, nextState: string | null): OperationalDependency[] {
  if (previousState === nextState) return [];
  const dependencies: OperationalDependency[] = [];
  if (previousState === 'open' || nextState === 'open') dependencies.push('orders.open');
  const active = (state: string | null) => state === 'open';
  if (active(previousState) !== active(nextState)) {
    dependencies.push('design.queue', 'proofing.queue', 'prepress.queue');
  }
  if (['open', 'production_complete'].includes(previousState ?? '') ||
    ['open', 'production_complete'].includes(nextState ?? '')) dependencies.push('fulfillment.queue');
  if (['production_complete', 'closed', 'canceled'].includes(previousState ?? '') ||
    ['production_complete', 'closed', 'canceled'].includes(nextState ?? '')) dependencies.push('invoices.ready');
  return dependencies;
}
