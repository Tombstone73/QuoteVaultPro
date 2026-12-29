import { z } from 'zod';
import { canReadWorkValue } from '@shared/workValueAccess';
import { defineStaffRead } from './index';
import { sealedReadEvidence, scopedReadEvidence } from './readEvidence';
import { db } from '../db';
import { invoices, orders } from '@shared/schema';
import { and, eq, inArray } from 'drizzle-orm';
import type { ReadEvidencePolicy } from './readEvidence';
import { getDashboardSummary, getLowInventoryDashboardItems } from '../services/dashboardSummaryService';
import { getWorkValuePage } from '../services/workValueService';
import { computeOperationalSummary } from '../services/operationalSummary';

const staff = { available: () => true, authorize: () => {} };
const empty = z.object({}).strict();

// A historic aggregate remains readable only at its original field-visibility
// tier. The registry binds the receipt to the tenant and user separately.
const kpiEvidence: ReadEvidencePolicy = {
  version: 1,
  capture(result) {
    const data = z.object({activeProductionValue:z.unknown(),criticalAlerts:z.object({overdueInvoices:z.number().nullable()})}).parse(result);
    return {view:data.activeProductionValue != null || data.criticalAlerts.overdueInvoices !== null ? 1 : 0,rows:[]};
  },
  async reauthorize(actor, receipt) {
    return receipt.rows.length === 0 && receipt.view === Number(canReadWorkValue(actor.organizationRole));
  },
};

export const dashboardSummary = defineStaffRead({
  ...staff, id: 'reports.dashboard.summary', mcpRead: true, description: 'Read dashboard KPI cards with role-appropriate financial metrics.',
  transports: [{ method: 'GET', path: '/api/dashboard/summary' }], input: empty,
  evidence: kpiEvidence,
  read: actor => getDashboardSummary(actor.organizationId, new Date(), { canReadFinance: canReadWorkValue(actor.organizationRole) }),
});

export const lowInventory = defineStaffRead({
  ...staff, id: 'reports.dashboard.low_inventory', mcpRead: true, description: 'List low inventory dashboard items ordered by stock deficit.',
  transports: [{ method: 'GET', path: '/api/dashboard/low-inventory' }], input: z.object({ limit: z.number().default(25) }).strict(),
  read: async (actor, { limit }) => ({ items: await getLowInventoryDashboardItems(actor.organizationId, limit) }),
});

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(value => {
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(date.valueOf()) && date.toISOString().slice(0, 10) === value;
});
const workValueInput = z.object({
    status: z.enum(['active_production', 'new', 'in_production', 'complete_not_sent']).default('active_production'),
    duePreset: z.enum(['all', 'today', 'tomorrow', 'this_week', 'overdue', 'custom']).default('all'),
    dateFrom: day.optional(), dateTo: day.optional(), customerId: z.string().trim().optional(),
    search: z.string().trim().max(200).optional(), page: z.number().int().min(1).max(100000).default(1),
    sortBy: z.literal('value_desc').optional().describe('Rank the full filtered In Production order set by billable line value before paging.'),
    limit: z.number().int().min(1).max(50).optional().describe('Requested page size for In Production orders; defaults to 50.'),
}).strict().refine(({ dateFrom, dateTo }) => !dateFrom || !dateTo || dateFrom <= dateTo)
  .refine(i => (!i.sortBy && i.limit === undefined) || i.status === 'in_production', {message:'Value sorting and limit require status in_production'});
const readWorkValue = (actor: {organizationId:string}, filters:z.infer<typeof workValueInput>) => getWorkValuePage(actor.organizationId, filters);
export const workValue = defineStaffRead({
  ...staff, id: 'reports.dashboard.work_value', description: 'Read the finance Work Value page. In Production ranks by current billable line value (valueCents), not the stored order total. Use status in_production with sortBy value_desc and a limit for ranked results.',
  available: actor => canReadWorkValue(actor.organizationRole),
  transports: [{ method: 'GET', path: '/api/dashboard/work-value' }],
  input: workValueInput, requiresHistory: true,
  // Totals cover the tenant finance scope; retain the separately disclosed row
  // identities so a change of rank is not mistaken for a loss of access.
  evidence: scopedReadEvidence(sealedReadEvidence('reports.dashboard.work_value',workValueInput,readWorkValue),
    result => (result as Awaited<ReturnType<typeof readWorkValue>>).rows.flatMap(row => row.kind==='invoice'
      ? [row.id,...(row.orderId?[row.orderId]:[])] : row.orderId?[row.orderId]:[]),
    async (actor,ids) => {
      if (!ids.length) return [];
      const [orderRows,invoiceRows]=await Promise.all([
        db.select({id:orders.id}).from(orders).where(and(eq(orders.organizationId,actor.organizationId),inArray(orders.id,ids))),
        db.select({id:invoices.id}).from(invoices).where(and(eq(invoices.organizationId,actor.organizationId),inArray(invoices.id,ids))),
      ]);
      return [...orderRows,...invoiceRows].map(row=>row.id);
    }),
  read: readWorkValue,
  sourceLinks: data => (data as Awaited<ReturnType<typeof readWorkValue>>).rows.flatMap(row => row.kind === 'order' && row.orderId ? [{entityType:'order',entityId:row.orderId,label:`Order ${row.orderNumber ?? ''}`.trim(),href:`/orders/${encodeURIComponent(row.orderId)}`}] : []),
});

export const operationalSummary = defineStaffRead({
  ...staff, id: 'reports.operations.summary', mcpRead: true, description: 'Read sidebar badge counts. Use view attention for queue-level design, proof, prepress, production and fulfillment counts. These are not a list of matching job IDs.',
  transports: [{ method: 'GET', path: '/api/operational-summary' }], input:z.object({view:z.literal('attention').optional()}).strict(),
  evidence: {version:1,capture:()=>({view:0,rows:[]}),reauthorize:async (_actor,r)=>r.view===0&&r.rows.length===0},
  async read(actor,{view}) {
    const data=await computeOperationalSummary(actor.organizationId);
    if(!view)return data;
    return {design:data.design,waitingProof:data.proofing,waitingPrepress:data.prepress,activeProductionOverview:data.overview,readyForFulfillment:data.fulfillment,
      waitingArtwork:null,coverage:'Queue counts use each native screen’s working set, not a shared set of production jobs. No single artwork-waiting count is available.'};
  },
});
