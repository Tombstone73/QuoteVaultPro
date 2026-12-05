import type { Express, RequestHandler, Response } from 'express';
import { and, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { customers, portalFollowUpItems as items } from '@shared/schema';
import { db } from '../db';
import { defineStaffProtected, defineStaffRead, staffActorFromRequest, StaffOperationError, staffOperationsFor, type StaffOperationActor, type StaffOperationTransaction } from '../operations';
import { listPortalFollowUpItems, updatePortalFollowUpStatus } from '../services/portalFollowUps';
import { fingerprint } from '../operations/readEvidence';

const path = "/api/internal/portal-follow-ups";
const statusPath = `${path}/:id/status`;
const filter = z.enum(['open', 'all', 'new', 'pending', 'completed']);
const status = z.enum(['new', 'pending', 'completed']);
const listInput = z.object({ status: filter.default('open'), limit: z.number().int().min(1).max(50).default(10) }).strict();
const listContract = fingerprint(['portal_follow_ups.list', filter.options, 'limit:1..50']);
const readList = (actor: StaffOperationActor, input: z.output<typeof listInput>) => listPortalFollowUpItems(actor.organizationId, input.status, input.limit);

async function available(actor: StaffOperationActor, tx?: StaffOperationTransaction) {
  if (!actor.organizationRole || !actor.permissions.includes('assistant.internal_staff')) return false;
  if (['owner', 'admin', 'manager'].includes(actor.organizationRole)) return true;
  const [linked] = await (tx ?? db).select({ id: customers.id }).from(customers)
    .where(and(eq(customers.organizationId, actor.organizationId), eq(customers.userId, actor.userId))).limit(1);
  return !linked;
}

function failure(res: Response, error: unknown, fallback: string) {
  if (error instanceof StaffOperationError) {
    if (error.message === 'Staff operation unavailable' || error.status === 403) return res.status(403).json({ success: false, message: 'Access denied' });
    return res.status(error.status).json({ success: false, message: error.message });
  }
  console.error('[PortalFollowUps]', error);
  return res.status(500).json({ success: false, message: fallback });
}

export function registerPortalFollowUpRoutes(app: Express, { isAuthenticated, tenantContext }: { isAuthenticated: RequestHandler; tenantContext: RequestHandler }) {
  const ops = staffOperationsFor(app);
  const list = defineStaffRead({
    id: 'portal_follow_ups.list', description: 'List the internal portal follow-up queue and unresolved count.',
    transports: [{ method: 'GET', path }], available, authorize() {},
    input: listInput, read: readList,
    evidence: { version: 1, requireReceipt: true,
      capture(result, raw) {
        const { status, limit } = listInput.parse(raw);
        return { view: 3, rows: [], exact: { contract: listContract, selectors: [filter.options.indexOf(status), limit], display: fingerprint(result) } };
      },
      async reauthorize(actor, { view, rows, exact, sealedPreview }) {
        if (view !== 3 || rows.length || sealedPreview || exact?.contract !== listContract || exact.selectors.length !== 2) return false;
        const [index, limit] = exact.selectors;
        if (typeof index !== 'number' || !filter.options[index] || typeof limit !== 'number') return false;
        const input = listInput.safeParse({ status: filter.options[index], limit });
        // Registry lookup already reapplied available(), including the current customer link.
        return input.success && fingerprint(await readList(actor, input.data)) === exact.display;
      },
    },
  });
  const update = defineStaffProtected({
    id: 'portal_follow_ups.update_status', description: 'Change the status of one internal portal follow-up.',
    transports: [{ method: 'PATCH', path: statusPath }], available, authorize() {},
    version: '1', effects: ['Update the follow-up status, actor and lifecycle timestamps.'],
    input: z.object({ id: z.string().min(1).max(255), status }).strict(),
    async preview(actor, input, tx) {
      const query = (tx ?? db).select({ id: items.id, title: items.title, status: items.status, version: sql<string>`xmin::text` })
        .from(items).where(and(eq(items.organizationId, actor.organizationId), eq(items.id, input.id)));
      // At confirmation hold this exact version until the service update commits.
      const [row] = await (tx ? query.for('update') : query);
      if (!row) throw new StaffOperationError(404, 'Not found');
      return { revision: row.version, summary: `Change ${row.title} from ${row.status} to ${input.status}.`,
        details: { id: row.id, title: row.title, from: row.status, to: input.status } };
    },
    async execute(actor, input, tx) {
      const row = await updatePortalFollowUpStatus(tx, actor.organizationId, input.id, input.status, actor.userId);
      if (!row) throw new StaffOperationError(404, 'Not found');
      return row;
    },
  });
  ops.register(list);
  ops.register(update);
  app.get(path, isAuthenticated, tenantContext, async (req, res) => {
    try {
      const data = await ops.read(list.id, staffActorFromRequest(req), {
        status: filter.catch('open').parse(req.query.status), limit: Math.min(50, Math.max(1, Math.trunc(Number(req.query.limit) || 10))),
      });
      res.json({ success: true, data });
    } catch (error) { failure(res, error, 'Failed to load portal follow-ups'); }
  });
  app.patch(statusPath, isAuthenticated, tenantContext, async (req, res) => {
    try {
      const actor = staffActorFromRequest(req);
      const data = await db.transaction(tx => ops.execute(update.id, actor, { id: req.params.id, status: req.body?.status }, tx));
      res.json({ success: true, data });
    } catch (error) { failure(res, error, 'Failed to update portal follow-up'); }
  });
}
