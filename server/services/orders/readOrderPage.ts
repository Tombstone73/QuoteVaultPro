import type { OrdersRepository } from '../../storage/orders.repo';
import { businessDateForOrderDueFilter } from '../../lib/orderDueDate';

type Reader = Pick<OrdersRepository, 'getAllOrdersPaginated'>;
type Query = Omit<Parameters<Reader['getAllOrdersPaginated']>[1], 'dueDatePart'>;

/** Counts and rows must use the same organization-local date, before pagination. */
export async function readOrderPage(reader: Reader, organizationId: string, query: Query, now = new Date(),
  timezone?: (organizationId: string) => Promise<string>) {
  const dueDatePart = query.dueFilter ? businessDateForOrderDueFilter(query.dueFilter, now,
    await (timezone ?? (await import('../orderDueDateService')).getOrganizationTimezone)(organizationId)) : undefined;
  return reader.getAllOrdersPaginated(organizationId, { ...query, ...(dueDatePart !== undefined && { dueDatePart }) });
}
