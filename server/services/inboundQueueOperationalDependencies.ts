import { hasOperationalEventScope, recordOperationalDependency, type OperationalEventOrigin } from './operationalDependencyEvents';

const queued = new Set(['received', 'processing', 'needs_review']);
export const inboundQueueMember = (status?: string | null): boolean => queued.has(String(status ?? '').toLowerCase());

export function stageInboundQueueTransition(input: {
  organizationId: string; recordId: string; previousStatus?: string | null; nextStatus?: string | null; origin: OperationalEventOrigin;
}): void {
  if (!hasOperationalEventScope() || inboundQueueMember(input.previousStatus) === inboundQueueMember(input.nextStatus)) return;
  recordOperationalDependency({ organizationId: input.organizationId, entityId: input.recordId, dependencies: ['inbound.queue'], origin: input.origin });
}
