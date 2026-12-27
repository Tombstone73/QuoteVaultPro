import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { integer, jsonb, pgTable, primaryKey, text, timestamp, varchar } from 'drizzle-orm/pg-core';
import { db } from '../../db';
import { staffOrderCreateRequests } from '@shared/schema';
import { withOperationalEventScope } from '../operationalDependencyEvents';
import { autoSyncCanonicalProofForLineItem } from '../proofingService';
import { routeEligibleOrderLineItems, type OrderSaveRoutingLineResult } from '../orderSaveRoutingService';
import type { ReviewedChatArtwork } from './chatOrderArtwork';

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
export type CreateUpload = { uploadId: string; role: 'artwork' | 'reference'; productionQuantity: number | null; productionGroupId: string | null; chatSource?: ReviewedChatArtwork };
type Effect = { kind: 'order_saved'; lineId: string } | { kind: 'upload'; lineId: string; lineIndex: number; upload: CreateUpload; storageTarget: string | null } | { kind: 'route' };
export const orderCreateEffects = pgTable('staff_order_create_effects', {
  organizationId: varchar('organization_id').notNull(), orderId: varchar('order_id').notNull(), ordinal: integer('ordinal').notNull(), actorUserId: varchar('actor_user_id').notNull(),
  effect: jsonb('effect').$type<Effect>().notNull(), state: text('state').notNull().default('pending'), attachmentId: varchar('attachment_id'),
  result: jsonb('result').$type<OrderSaveRoutingLineResult[]>(), updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, t => [primaryKey({ columns: [t.organizationId, t.orderId, t.ordinal] })]);

export const ORDER_EFFECT_RETRY_MS = 60_000;
const RECOVERY_BATCH = 10;

export type CreateScope = { organizationId: string; orderId: string; actorUserId: string };
export function planOrderCreateEffects(lines: { id: string; uploads: CreateUpload[] }[], route: boolean, storageTarget: string | null): Effect[] {
  const effects: Effect[] = lines.map(line => ({ kind: 'order_saved', lineId: line.id }));
  lines.forEach((line, lineIndex) => line.uploads.forEach(upload => effects.push({ kind: 'upload', lineId: line.id, lineIndex, upload, storageTarget })));
  if (route) effects.push({ kind: 'route' });
  return effects;
}

/** Called alongside the commercial write, not during preview or after COMMIT. */
export async function enqueueOrderCreateEffects(tx: Tx, scope: CreateScope, effects: Effect[]) {
  if (effects.length) await tx.insert(orderCreateEffects).values(effects.map((effect, ordinal) => ({ ...scope, ordinal, effect })));
}

export async function recoverPendingOrderEffects(run: (scope: CreateScope) => Promise<Date | null | void>) {
  const oldest = sql`min(${orderCreateEffects.updatedAt})`.mapWith(orderCreateEffects.updatedAt);
  const rows = await db.select({
    organizationId: orderCreateEffects.organizationId, orderId: orderCreateEffects.orderId,
    actorUserId: orderCreateEffects.actorUserId, oldest,
  }).from(orderCreateEffects).where(inArray(orderCreateEffects.state, ['pending', 'linked']))
    .groupBy(orderCreateEffects.organizationId, orderCreateEffects.orderId, orderCreateEffects.actorUserId)
    .orderBy(asc(oldest)).limit(RECOVERY_BATCH);
  const now = Date.now();
  let processed = 0;
  let next = Number.POSITIVE_INFINITY;
  for (const { oldest: updatedAt, ...scope } of rows) {
    const due = updatedAt.getTime() + ORDER_EFFECT_RETRY_MS;
    if (due > now) {
      next = Math.min(next, due);
      break; // This batch is ordered by oldest eligible effect.
    }
    const retryAt = await run(scope);
    if (retryAt) next = Math.min(next, retryAt.getTime());
    processed++;
  }
  if (processed === RECOVERY_BATCH) next = Math.min(next, now + ORDER_EFFECT_RETRY_MS);
  return { processed, nextDueAt: Number.isFinite(next) ? new Date(next) : null };
}

type UploadHandler = {
  promote(scope: CreateScope, effect: Extract<Effect, {kind:'upload'}>, saveLink: (tx: Tx, attachmentId: string) => Promise<void>): Promise<void>;
  finish(scope: CreateScope, effect: Extract<Effect, {kind:'upload'}>, attachmentId: string): Promise<void>;
};

/** Serialize drains for an order across processes. DB-only work and its checkpoint commit together.
 * A provider attempt with an unknown outcome is never repeated blindly; its durable started row remains visible for review.
 * The canonical file-link transaction writes the attachment checkpoint before TEMP cleanup. */
export async function drainOrderCreateEffects(scope: CreateScope, actorName: string, uploads: UploadHandler) {
  const { organizationId, orderId, actorUserId } = scope;
  const where = and(eq(orderCreateEffects.organizationId, organizationId), eq(orderCreateEffects.orderId, orderId), eq(orderCreateEffects.actorUserId, actorUserId));
  return db.transaction(async lock => {
    await lock.execute(sql`select pg_advisory_xact_lock(hashtextextended(${JSON.stringify(['order-create-effects',organizationId,orderId])},0))`);
    const rows = await db.select().from(orderCreateEffects).where(where).orderBy(asc(orderCreateEffects.ordinal));
    if (!rows.length) return null; // Pre-outbox receipt: do not invent a follow-up plan.
    const warnings: { lineItemIndex: number; uploadId: string; message: string }[] = [];
    let routingResult: OrderSaveRoutingLineResult[] | undefined, verified = true;
    let retryAt: Date | null = null;
    for (const row of rows) {
      const step = row.effect, key = and(where, eq(orderCreateEffects.ordinal, row.ordinal));
      if (row.state === 'done') { if (step.kind === 'route') routingResult = row.result ?? []; continue; }
      try {
        if (step.kind === 'upload') {
          let id = row.attachmentId;
          if (!id) {
            if (row.state !== 'pending') throw new Error('Unverified upload attempt');
            await db.update(orderCreateEffects).set({ state: 'started', updatedAt: new Date() }).where(key);
            await uploads.promote(scope, step, async (tx, attachmentId) => {
              await tx.update(orderCreateEffects).set({ state: 'linked', attachmentId, updatedAt: new Date() }).where(key);
              id = attachmentId;
            });
          }
          if (!id) throw new Error('Missing upload checkpoint');
          // finish ensures the canonical original-file mirror; repeated calls must be idempotent.
          await uploads.finish(scope, step, id);
          await withOperationalEventScope(() => db.transaction(async tx => {
            await autoSyncCanonicalProofForLineItem(tx, { organizationId, lineItemId: step.lineId, actorUserId, reason:'artwork_saved' });
            await tx.update(orderCreateEffects).set({state:'done', updatedAt:new Date()}).where(key);
          }));
        } else {
          await withOperationalEventScope(() => db.transaction(async tx => {
            if (step.kind === 'order_saved') await autoSyncCanonicalProofForLineItem(tx, { organizationId, lineItemId: step.lineId, actorUserId, reason:'order_saved' });
            else routingResult = await routeEligibleOrderLineItems(tx, { organizationId, orderId, actorUserId, actorName, mode:'route_eligible' });
            await tx.update(orderCreateEffects).set({ state:'done', result: step.kind === 'route' ? routingResult : null, updatedAt:new Date() }).where(key);
          }));
        }
      } catch {
        verified = false;
        const updatedAt = new Date();
        const [checkpoint] = await db.update(orderCreateEffects).set({updatedAt}).where(key).returning({state: orderCreateEffects.state});
        if (!retryAt && (checkpoint?.state === 'pending' || checkpoint?.state === 'linked')) {
          retryAt = new Date(updatedAt.getTime() + ORDER_EFFECT_RETRY_MS);
        }
        if (step.kind === 'upload') warnings.push({ lineItemIndex: step.lineIndex, uploadId: step.upload.uploadId,
          message: step.upload.chatSource ? 'Order saved. Review the chat artwork copy before taking further action.' : 'Order saved. Review the TEMP artwork promotion before taking further action.' });
        if (step.kind === 'route') routingResult = [{lineItemId:null, status:'failed', reason:'Order saved, but routing could not be verified.'} as unknown as OrderSaveRoutingLineResult];
      }
    }
    verified &&= !routingResult?.some(line => line.status === 'blocked' || line.status === 'failed');
    if (verified) await lock.update(staffOrderCreateRequests).set({followUpVerified:true}).where(and(eq(staffOrderCreateRequests.organizationId,organizationId),eq(staffOrderCreateRequests.actorUserId,actorUserId),eq(staffOrderCreateRequests.orderId,orderId)));
    return { warnings, routingResult, verified, retryAt };
  });
}
