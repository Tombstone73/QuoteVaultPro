import { recordOperationalDependency, type OperationalDependency, type OperationalEventOrigin } from './operationalDependencyEvents';

type WorkflowInput = {
  workflowState?: string | null;
  lifecycleStatus?: string | null;
  requiresProofApproval?: boolean | null;
  requiresPrepress?: boolean | null;
  ownerStationKey?: string | null;
  productionBypassed?: boolean | null;
  quantity?: number | null;
};

const design = (state?: string | null) => state === 'needs_design' || state === 'in_design';
const prepress = (row: WorkflowInput) => row.workflowState === 'ready_for_prepress'
  || row.workflowState === 'in_prepress'
  || (row.workflowState === 'awaiting_proof_approval' && row.requiresPrepress === true);
const station = (value?: string | null) => value === 'wide_roll' ? 'roll' : value;
const physical = (value?: string | null) => station(value) === 'flatbed' || station(value) === 'roll';

/** Eligibility-input selector; ownership and fulfillment quantities remain canonical at read time. */
export function lineWorkflowOperationalDependencies(previous: WorkflowInput, next: WorkflowInput): OperationalDependency[] {
  const dependencies: OperationalDependency[] = [];
  if (design(previous.workflowState) !== design(next.workflowState)) dependencies.push('design.queue');
  if ((previous.requiresProofApproval || next.requiresProofApproval) &&
    (previous.workflowState !== next.workflowState || previous.requiresProofApproval !== next.requiresProofApproval)) {
    dependencies.push('proofing.queue');
  }
  if (prepress(previous) !== prepress(next) ||
    (prepress(previous) || prepress(next)) && station(previous.ownerStationKey) !== station(next.ownerStationKey)) {
    dependencies.push('prepress.queue');
  }
  if (station(previous.ownerStationKey) !== station(next.ownerStationKey)) {
    if (physical(previous.ownerStationKey) || physical(next.ownerStationKey)) dependencies.push('production.overview');
    if (station(previous.ownerStationKey) === 'flatbed' || station(next.ownerStationKey) === 'flatbed') dependencies.push('production.flatbed');
    if (station(previous.ownerStationKey) === 'roll' || station(next.ownerStationKey) === 'roll') dependencies.push('production.roll');
  }
  if (previous.lifecycleStatus !== next.lifecycleStatus &&
    ['complete', 'completed', 'canceled', 'cancelled'].some(status =>
      status === previous.lifecycleStatus || status === next.lifecycleStatus)) dependencies.push('fulfillment.queue');
  if (previous.productionBypassed !== next.productionBypassed) dependencies.push('fulfillment.queue');
  if (previous.quantity !== next.quantity) dependencies.push('fulfillment.queue');
  return dependencies;
}

export function stageLineWorkflowOperationalDependencies(input: {
  organizationId: string; lineItemId: string; previous: WorkflowInput; next: WorkflowInput; origin: OperationalEventOrigin;
}): void {
  recordOperationalDependency({ organizationId: input.organizationId,
    dependencies: lineWorkflowOperationalDependencies(input.previous, input.next),
    entityId: input.lineItemId, origin: input.origin });
}
