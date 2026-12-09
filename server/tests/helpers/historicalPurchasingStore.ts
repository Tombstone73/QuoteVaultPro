// Seed or change a synthetic historical snapshot to exercise stale GO failures.
import { and, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { aiMessageAttachments as uploads, aiOperatorTasks as tasks } from '@shared/schema';
import { db } from '../../db';
import type { Scope, PurchasingState } from '../../services/assistant/historicalPurchasingProposal';
export * from '../../services/assistant/vendorPurchasingStore';
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
const domain = "vendor_purchasing";
const where = (s: Scope) => and(eq(tasks.orgId,s.organizationId),eq(tasks.conversationId,s.conversationId),eq(tasks.userId,s.userId),eq(tasks.domain,domain),inArray(tasks.status,["awaiting_input","awaiting_confirmation"]));
const selectionDomain = 'vendor_purchasing_source';
const selectionWhere = (s: Scope) => and(eq(tasks.orgId,s.organizationId),eq(tasks.userId,s.userId),eq(tasks.conversationId,s.conversationId),eq(tasks.domain,selectionDomain));
const lockReview = (tx: Tx, scope: Scope) => tx.execute(sql`select pg_advisory_xact_lock(hashtext(${domain + ':' + scope.conversationId}))`);

/** Submission, not staging a file or successfully extracting it, selects a new
 * source. Keep a single fence even when no review has been saved yet: an older
 * first extraction may still be running with expectedVersion zero. */
export async function selectPurchasingSource(scope: Scope, ids: readonly string[]) {
  return db.transaction(async tx => {
    await lockReview(tx,scope);
    const pending = await tx.select({id:uploads.id}).from(uploads).where(and(eq(uploads.orgId,scope.organizationId),eq(uploads.uploadedByUserId,scope.userId),eq(uploads.conversationId,scope.conversationId),inArray(uploads.id,[...ids]),isNull(uploads.removedAt),isNull(uploads.messageId))).for('share');
    if (!ids.length || pending.length !== ids.length) throw new Error('Selected upload is no longer pending.');
    const semanticChanges = {attachmentIds:[...ids].sort()};
    const [marker] = await tx.select({id:tasks.id}).from(tasks).where(selectionWhere(scope)).limit(1);
    if (marker) await tx.update(tasks).set({semanticChanges,status:'pending_source',updatedAt:new Date()}).where(and(selectionWhere(scope),eq(tasks.id,marker.id)));
    else await tx.insert(tasks).values({orgId:scope.organizationId,userId:scope.userId,conversationId:scope.conversationId,domain:selectionDomain,goal:'Submitted purchasing source',status:'pending_source',semanticChanges});
    await tx.update(tasks).set({status:'abandoned',updatedAt:new Date()}).where(and(where(scope), ids.length === 1 ? sql`(${tasks.semanticChanges}->'vendorPurchasing'->'original'->>'attachmentId') is distinct from ${ids[0]}` : undefined));
  });
}

/** Called in the same transaction as message/attachment binding, with the
 * conversation sequence lock already held. An older slow turn cannot publish
 * after a newer submission and make the old upload the latest linked source. */
export async function publishPurchasingSource(tx: Tx, scope: Scope, ids: readonly string[]) {
  await lockReview(tx,scope);
  const [row] = await tx.update(tasks).set({status:'completed',updatedAt:new Date()}).where(and(selectionWhere(scope),eq(tasks.status,'pending_source'),
    sql`${tasks.semanticChanges}->'attachmentIds' = ${JSON.stringify([...ids].sort())}::jsonb`)).returning({id:tasks.id});
  if (!row) throw new Error('Submitted attachment selection changed before publication.');
}

async function assertSelectedSource(tx: Tx, scope: Scope, id: string) {
  const [marker] = await tx.select({changes:tasks.semanticChanges}).from(tasks).where(selectionWhere(scope)).limit(1);
  const ids = marker?.changes.attachmentIds;
  if (marker && (!Array.isArray(ids) || ids.length !== 1 || ids[0] !== id)) throw new Error('A different purchasing original was submitted.');
}
export async function savePurchasingState(scope: Scope, previousVersion: number, state: PurchasingState) {
  return db.transaction(async tx => {
    await lockReview(tx,scope);
    await assertSelectedSource(tx,scope,state.original.attachmentId);
    const [row] = await tx.select().from(tasks).where(where(scope)).orderBy(desc(tasks.updatedAt)).limit(1).for("update");
    if (((row?.semanticChanges.vendorPurchasing as PurchasingState | undefined)?.version ?? 0) !== previousVersion) throw new Error("Stale purchasing review.");
    const patch = {semanticChanges:{vendorPurchasing:state},status:state.review ? "awaiting_confirmation" : "awaiting_input",updatedAt:new Date()};
    const [saved] = row ? await tx.update(tasks).set(patch).where(and(where(scope),eq(tasks.id,row.id))).returning({id:tasks.id}) :
      await tx.insert(tasks).values({...patch,orgId:scope.organizationId,userId:scope.userId,conversationId:scope.conversationId,goal:"Review vendor purchasing document",domain}).returning({id:tasks.id});
    return saved!.id;
  });
}
