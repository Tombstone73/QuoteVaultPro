import { hasOperationalEventScope, recordOperationalDependency, type OperationalEventOrigin } from './operationalDependencyEvents';

const queued = new Set(['received', 'processing', 'needs_review', 'waiting_on_customer', 'ready', 'approved', 'failed']);
export const inboundQueueMember = (status?: string | null): boolean => queued.has(String(status ?? '').toLowerCase());

export function stageInboundQueueTransition(input: {
  organizationId: string; recordId: string; previousStatus?: string | null; nextStatus?: string | null; origin: OperationalEventOrigin; reviewChanged?: boolean;
}): void {
  if (!hasOperationalEventScope() || (!input.reviewChanged && inboundQueueMember(input.previousStatus) === inboundQueueMember(input.nextStatus))) return;
  recordOperationalDependency({ organizationId: input.organizationId, entityId: input.recordId, dependencies: ['inbound.queue'], origin: input.origin });
}
