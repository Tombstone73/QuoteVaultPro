import { and, desc, eq, inArray, isNull, or, sql, type SQLWrapper } from "drizzle-orm";
import { aiMessageAttachments as uploads, aiMessages, fileRecords, aiOperatorTasks as tasks, materials as m, organizations, purchaseOrders as po, vendors as v } from "@shared/schema";
import { db } from "../../db";
import type { Catalog } from "./vendorPurchasingPreparation";
import type { PurchasingState, Scope } from "./vendorPurchasingBinding";

const same = (col: SQLWrapper, value: string) => sql`lower(trim(${col})) = lower(trim(${value}::text))`;
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
export function catalogFor(reader: Tx|typeof db):Catalog {return {
  async currency(org) {
    const [row] = await reader.select({code:sql<string|null>`${organizations.settings}->>'currency'`}).from(organizations).where(eq(organizations.id,org)).limit(1);
    if (!row) throw new Error("Purchasing organization is unavailable.");
    return row.code == null || row.code === '' ? null : row.code.trim().toUpperCase() || 'INVALID';
  },
  vendors(org, name) { return reader.select({id:v.id,name:v.name}).from(v).where(and(eq(v.organizationId,org),eq(v.isActive,true),or(same(v.name,name),eq(v.id,name)))).limit(12); },
  async materials(org,vendorId,sku,description,choice) {
    const vendor = eq(m.preferredVendorId, vendorId);
    const selected = choice?.trim(), printedSku = sku?.trim(), printedName = description?.trim();
    // A staff selection can identify any active tenant material by its native identity.
    // Supplier identifiers, including a staff-supplied one, only mean something for that vendor.
    const filter = selected ? or(eq(m.id,selected), same(m.sku,selected), same(m.name,selected), and(vendor,same(m.vendorSku,selected)))
      : printedSku ? or(same(m.sku,printedSku),same(m.vendorSku,printedSku))
      : printedName ? and(vendor,same(m.name,printedName)) : undefined;
    // No silent name fallback after an unknown printed SKU. Parsing hints and vendor notes
    // are prose (possibly exclusions), not alternate identifiers for a purchase.
    if (!filter || (choice !== null && !selected)) return [];
    const exact = !selected && printedSku ? sql<'internal'|'vendor'|'internal_and_vendor'|'other_vendor_candidate'>`case
      when ${same(m.sku,printedSku)} then case when ${vendor} and ${same(m.vendorSku,printedSku)} then 'internal_and_vendor' else 'internal' end
      when ${vendor} then 'vendor' else 'other_vendor_candidate' end` : null;
    // Sort applicable identities first so the bounded list cannot conceal a real match behind unrelated suppliers.
    const rows = await reader.select({id:m.id,name:m.name,sku:m.sku,vendorSku:m.vendorSku,purchaseUnit:m.vendorCostUnit,conversion:m.inventoryUnitsPerPurchaseUnit,minimum:m.minimumPurchaseQuantity,preferredVendorId:m.preferredVendorId,type:m.type,materialForm:m.materialForm,inventoryUnit:m.inventoryUnit,width:m.width,rollLengthFt:m.rollLengthFt,edgeWasteInPerSide:m.edgeWasteInPerSide,leadWasteFt:m.leadWasteFt,tailWasteFt:m.tailWasteFt,...(exact && {skuMatch:exact})}).from(m)
      .where(and(eq(m.organizationId,org),eq(m.isActive,true),filter)).orderBy(...(exact ? [sql`case when (${exact}) = 'other_vendor_candidate' then 1 else 0 end`] : []),m.id).limit(12);
    const applicable = rows.filter(row => row.skuMatch !== 'other_vendor_candidate');
    return applicable.length ? applicable : rows;
  },
  orders(org,vendorId,number) { return reader.select({id:po.id,version:po.version,poNumber:po.poNumber}).from(po).where(and(eq(po.organizationId,org),eq(po.vendorId,vendorId),eq(po.poNumber,number))).limit(2); },
  similarOrders(org,vendorId) { return reader.select({poNumber:po.poNumber}).from(po).where(and(eq(po.organizationId,org),eq(po.vendorId,vendorId))).orderBy(desc(po.createdAt)).limit(6); },
};}
export const purchasingCatalog = catalogFor(db);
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
export async function readPurchasingState(scope: Scope) {
  const [row] = await db.select().from(tasks).where(where(scope)).orderBy(desc(tasks.updatedAt)).limit(1);
  return row ? {id:row.id,state:row.semanticChanges.vendorPurchasing as PurchasingState} : null;
}

/** Resolve the latest attached turn before filtering removal/file identity. A removed
 * replacement (or a second attachment in that turn) must never uncover an older PO. */
async function currentLinkedSource(reader: Tx | typeof db, scope: Scope, original: PurchasingState['original']) {
  const links = await reader.select({ sequence: aiMessages.sequence, upload: uploads, checksum: fileRecords.checksum, lifecycle: fileRecords.lifecycleState })
    .from(uploads).innerJoin(aiMessages, eq(aiMessages.id, uploads.messageId))
    .leftJoin(fileRecords, and(eq(fileRecords.id, uploads.fileRecordId), eq(fileRecords.organizationId, scope.organizationId)))
    .where(and(eq(uploads.orgId, scope.organizationId), eq(uploads.uploadedByUserId, scope.userId), eq(uploads.conversationId, scope.conversationId),
      eq(aiMessages.orgId, scope.organizationId), eq(aiMessages.conversationId, scope.conversationId), eq(aiMessages.role, 'user')))
    .orderBy(desc(aiMessages.sequence)).limit(2);
  const [latest, previous] = links;
  if (latest?.upload.removedAt) throw new Error('Latest upload was removed.');
  if (latest && (latest.upload.id !== original.attachmentId || previous?.sequence === latest.sequence)) return null;
  if (!latest || latest.upload.removedAt || latest.upload.fileRecordId !== original.fileRecordId || latest.upload.originalFilename !== original.fileName ||
    latest.upload.mimeType !== original.mimeType || !latest.lifecycle?.startsWith('stored_') || !/^[a-f0-9]{64}$/.test(original.sha256) || latest.checksum !== original.sha256) {
    throw new Error('Reviewed upload is unavailable or changed.');
  }
  return original;
}

export async function recoverPurchasingSource(scope: Scope) {
  const [pending] = await db.select({id:tasks.id}).from(tasks).where(and(selectionWhere(scope),eq(tasks.status,'pending_source'))).limit(1);
  if (pending) throw new Error('The submitted original has not been published.');
  const row = await readPurchasingState(scope);
  if (!row) return null;
  const original = await currentLinkedSource(db,scope,row.state.original);
  if (!original) return null;
  return { original, version: row.state.version, awaitingInput: !row.state.review, hasSourceChecks: !!row.state.sourceChecks,
    requiresDraftPermission: row.state.selections.target === 'draft' || row.state.review?.target.kind === 'draft' || !!(row.state.unitPrompt || row.state.materialChoices?.length || row.state.fieldPrompt) };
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

/** Precondition of the native transaction, never a standalone write. Hold the
 * reviewed task, source link, vendor and selected material rows through commit. */
export async function lockVendorPurchasingProposal(tx:Tx,scope:Scope,proposalId:string,proposalFingerprint:string) {
  // Same transaction-scoped sequence lock as createFoundationTurn. A newer
  // linked turn cannot appear between checking the latest source and commit.
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${scope.conversationId}))`);
  await lockReview(tx,scope);
  const [row] = await tx.select().from(tasks).where(where(scope)).orderBy(desc(tasks.updatedAt)).limit(1).for("update");
  const state=row?.semanticChanges.vendorPurchasing as PurchasingState|undefined;
  if(!row || row.id!==proposalId || !state?.review || state.fingerprint!==proposalFingerprint) throw new Error("Purchasing proposal changed before GO.");
  await assertSelectedSource(tx,scope,state.original.attachmentId);
  if (!await currentLinkedSource(tx,scope,state.original)) throw new Error('A different purchasing original is current.');
  const [link]=await tx.select({id:uploads.id}).from(uploads).where(and(eq(uploads.id,state.original.attachmentId),eq(uploads.fileRecordId,state.original.fileRecordId),eq(uploads.orgId,scope.organizationId),eq(uploads.uploadedByUserId,scope.userId),eq(uploads.conversationId,scope.conversationId),isNull(uploads.removedAt))).for("share");
  if(!link) throw new Error("Reviewed upload no longer belongs to this conversation.");
  // Keep the currency used for this draft stable through the native PO write.
  if (state.review.target.kind === 'draft') await tx.select({id:organizations.id}).from(organizations).where(eq(organizations.id,scope.organizationId)).for('share');
  await tx.select({id:v.id}).from(v).where(and(eq(v.id,state.review.vendorId),eq(v.organizationId,scope.organizationId))).for("update");
  if(state.review.reviewedMaterials.length) {
    const ids=state.review.reviewedMaterials.map(m=>m.id);
    await tx.select({id:m.id}).from(m).where(and(eq(m.organizationId,scope.organizationId),inArray(m.id,ids))).orderBy(m.id).for("share");
  }
  const {loadVendorPurchasingProposal}=await import("./vendorPurchasingBinding");
  return loadVendorPurchasingProposal(scope,proposalId,proposalFingerprint,{catalog:catalogFor(tx),readState:async()=>({id:row.id,state})});
}
