import { isCanonicalOpenOrder } from '@shared/openOrderBadgePolicy';
import { recordOperationalDependency, type OperationalEventOrigin } from './operationalDependencyEvents';

/** Stage only a newly persisted Order that enters the canonical Open bucket. */
export function stageCreatedOrderDependency(input: {
  organizationId: string;
  order: { id: string; state: string | null; statusPillValue?: string | null };
  origin: OperationalEventOrigin;
}): void {
  if (!isCanonicalOpenOrder(input.order)) return;
  recordOperationalDependency({ organizationId: input.organizationId, dependencies: ['orders.open'],
    entityId: input.order.id, origin: input.origin });
}
