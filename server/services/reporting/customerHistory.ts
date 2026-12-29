import { z } from 'zod';
import { analyticsGroupingValues, analyticsRankingMetricValues } from '@shared/aiReportingContracts';
import { canReadWorkValue } from '@shared/workValueAccess';
import { defineStaffRead, type StaffOperationActor } from '../../operations';
import { CustomerReportingRepository } from '../../storage/customerReporting.repo';
import { validOrganizationTimezone } from '../../lib/orderDueDate';
import { analyticsDateWindow } from './calendarWindow';

const day = z.string().date();
const input = z.object({ customer: z.string().trim().min(1).max(240), from: day, to: day,
  view: z.enum(['posted_sales', 'uninvoiced_orders']), limit: z.number().int().min(1).max(25).default(10),
  grouping: z.enum(analyticsGroupingValues).default('exact_product'), ranking: z.enum(analyticsRankingMetricValues).default('revenue'),
  currency: z.string().regex(/^[A-Z]{3}$/).default('USD'),
}).strict().refine(v => v.from <= v.to, 'From must be on or before To');

export function customerHistoryReport(repo = new CustomerReportingRepository()) {
  return defineStaffRead({ id: 'reports.customer_history', mcpRead: true, description: 'Customer or linked-contact history for a tenant-calendar range. Posted native invoice-line sales and uninvoiced order value are separate views; matching totals precede the row limit. Ambiguous customer names return choices, not financial data.',
    input, available: (actor: StaffOperationActor) => canReadWorkValue(actor.organizationRole), authorize: () => {},
    transports: [{ method: 'POST', path: '/api/reports/customer-history' }],
    async read({ organizationId }, query) {
      const {customer, alternatives, confidence} = await repo.resolveCustomer(organizationId, query.customer);
      if (confidence !== 'exact' || !customer) return {confidence, alternatives: alternatives.map(({id, displayName}) => ({id, displayName}))};
      const timezone = validOrganizationTimezone(await repo.getOrganizationTimezone(organizationId));
      const range = analyticsDateWindow(query.from, query.to, timezone);
      const scope = {confidence, customer: {id: customer.id, displayName: customer.displayName, explanation: customer.explanation}, timezone, from: query.from, to: query.to, view: query.view};
      if (query.view === 'posted_sales') {
        const groups = await repo.customerProductSales(organizationId, customer.id, range, query.grouping, query.ranking, query.limit, query.currency);
        const matchingCount = groups[0]?.matchingGroups ?? 0;
        return {...scope, currency: query.currency, matchingCount, partial: groups.length < matchingCount, totalPostedRevenueCents: groups[0]?.totalRevenueCents ?? 0,
          rows: groups.map(({matchingGroups, totalRevenueCents, ...row}) => row)};
      }
      const orders = await repo.customerUninvoicedOrders(organizationId, customer.id, range, query.limit);
      const matchingCount = orders[0]?.matchingOrders ?? 0;
      return {...scope, matchingCount, partial: orders.length < matchingCount, totalUninvoicedOrderValueCents: orders[0]?.matchingOrderValueCents ?? 0,
        rows: orders.map(({matchingOrders, matchingOrderValueCents, ...row}) => row)};
    },
  });
}
