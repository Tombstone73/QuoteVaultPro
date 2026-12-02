import { isTerminalProductionStatus } from '@shared/operationalState';
import { hasOperationalEventScope, recordOperationalDependency, type OperationalDependency, type OperationalEventOrigin } from './operationalDependencyEvents';

type JobEligibility = { stationKey?: string | null; status?: string | null } | null;
const station = (job: JobEligibility) => job?.stationKey === 'wide_roll' ? 'roll' : job?.stationKey;
const active = (job: JobEligibility) => Boolean(job && !isTerminalProductionStatus(job.status));
const physical = (key?: string | null) => key === 'flatbed' || key === 'roll';

/** Compare the inputs to active job membership, without querying the count. */
export function productionJobOperationalDependencies(previous: JobEligibility, next: JobEligibility): OperationalDependency[] {
  const before = active(previous) ? station(previous) : null;
  const after = active(next) ? station(next) : null;
  if (before === after) return [];
  const dependencies: OperationalDependency[] = [];
  if ((before && before !== 'fulfillment') || (after && after !== 'fulfillment')) dependencies.push('production.overview');
  if (before === 'flatbed' || after === 'flatbed') dependencies.push('production.flatbed');
  if (before === 'roll' || after === 'roll') dependencies.push('production.roll');
  return dependencies;
}

export function stageProductionJobOperationalDependencies(input: {
  organizationId: string; jobId: string; previous: JobEligibility; next: JobEligibility; origin: OperationalEventOrigin;
}): void {
  if (!hasOperationalEventScope()) return;
  recordOperationalDependency({ organizationId: input.organizationId, entityId: input.jobId,
    origin: input.origin, dependencies: productionJobOperationalDependencies(input.previous, input.next) });
}

/** Active combined-run reservations hide standalone jobs from both production boards. */
export function stageProductionRunReservation(input: {
  organizationId: string; runId: string; stationKey: string | null; changed: boolean; origin: OperationalEventOrigin;
}): void {
  if (!input.changed || !hasOperationalEventScope()) return;
  const key = input.stationKey === 'wide_roll' ? 'roll' : input.stationKey;
  const dependencies: OperationalDependency[] = physical(key) ? ['production.overview'] : [];
  if (key === 'flatbed') dependencies.push('production.flatbed');
  if (key === 'roll') dependencies.push('production.roll');
  recordOperationalDependency({ organizationId: input.organizationId, entityId: input.runId, origin: input.origin, dependencies });
}
