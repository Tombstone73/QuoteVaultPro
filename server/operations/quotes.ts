import { z } from 'zod';
import type { QuoteWorkflowState } from '@shared/quoteWorkflow';
import { storage } from '../storage';
import { defineStaffRead } from './index';
import {listReadEvidence} from './readEvidence';

const text = z.string().optional();
const fields = { search: text, searchCustomer: text, searchProduct: text, startDate: text, endDate: text,
  minPrice: text, maxPrice: text, source: text, status: text, sortBy: text };
const listInput = z.object({ ...fields, portalVisibility: z.enum(['visible', 'hidden']).optional(),
  page: z.number().int().min(1).optional(), pageSize: z.number().int().min(1).max(200).optional(),
  sortDir: z.enum(['asc', 'desc']).optional(), includeThumbnails: z.boolean().optional() }).strict();

export function quoteListQuery(query: Record<string, unknown>) {
  return {
    ...Object.fromEntries(Object.keys(fields).filter(key => typeof query[key] === 'string').map(key => [key, query[key]])),
    portalVisibility: ['visible', 'hidden'].includes(String(query.portalVisibility)) ? query.portalVisibility : undefined,
    sortDir: query.sortDir === 'asc' ? 'asc' : 'desc',
    ...(query.page !== undefined || query.pageSize !== undefined ? {
      page: Math.max(1, parseInt(String(query.page), 10) || 1),
      pageSize: Math.min(200, Math.max(1, parseInt(String(query.pageSize), 10) || 25)),
      includeThumbnails: query.includeThumbnails === 'true' || query.includeThumbnails === '1',
    } : {}),
  };
}

// A joined legacy user can contain a password hash; never publish it as list data.
function projectListRow<T extends { user?: { passwordHash?: string | null } | null }>(row: T) {
  if (!row.user) return row;
  const { passwordHash: _credential, ...profile } = row.user;
  return { ...row, user: profile };
}

export const quoteListOperation = defineStaffRead({
  id: 'quotes.list', description: 'Read the ordinary staff quote list. A pending status filter is not the tenant-wide approval queue.',
  evidence:listReadEvidence(async (actor,onlyIds,view)=>{
    const filters={onlyIds,userRole:actor.organizationRole ?? undefined};
    if (view===1) {
      const page=await storage.getUserQuotesPaginated(actor.organizationId,actor.userId,{...filters,page:1,pageSize:Math.max(1,onlyIds.length),includeThumbnails:false});
      return {...page,items:page.items.map(projectListRow)};
    }
    return (await storage.getUserQuotes(actor.organizationId,actor.userId,filters)).map(projectListRow);
  }),
  transports: [{ method: 'GET', path: '/api/quotes' }], input: listInput,
  available: () => true, authorize: () => {}, // Actor predicates are applied by the repository before count and pagination.
  async read(actor, input) {
    const filters = { ...input, status: input.status as QuoteWorkflowState | undefined, userRole: actor.organizationRole ?? undefined };
    if (input.page !== undefined || input.pageSize !== undefined) {
      const paged = await storage.getUserQuotesPaginated(actor.organizationId, actor.userId, {
        ...filters, page: input.page ?? 1, pageSize: input.pageSize ?? 25, includeThumbnails: input.includeThumbnails ?? false,
      });
      return { ...paged, items: paged.items.map(projectListRow) };
    }
    return (await storage.getUserQuotes(actor.organizationId, actor.userId, filters)).map(projectListRow);
  },
});
