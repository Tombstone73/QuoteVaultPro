import { and, desc, eq, inArray, isNull, or, sql, type SQLWrapper } from "drizzle-orm";
import { aiMessageAttachments as uploads, aiOperatorTasks as tasks, materials as m, purchaseOrders as po, vendors as v } from "@shared/schema";
import { db } from "../../db";
import type { Catalog } from "./vendorPurchasingPreparation";
import type { PurchasingState, Scope } from "./vendorPurchasingBinding";

const same = (col: SQLWrapper, value: string) => sql`lower(trim(${col})) = lower(trim(${value}::text))`;
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
export function catalogFor(reader: Tx|typeof db):Catalog {return {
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
export async function readPurchasingState(scope: Scope) {
  const [row] = await db.select().from(tasks).where(where(scope)).orderBy(desc(tasks.updatedAt)).limit(1);
  return row ? {id:row.id,state:row.semanticChanges.vendorPurchasing as PurchasingState} : null;
}
export async function savePurchasingState(scope: Scope, previousVersion: number, state: PurchasingState) {
  return db.transaction(async tx => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${domain + ':' + scope.conversationId}))`);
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
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${domain + ':' + scope.conversationId}))`);
  const [row] = await tx.select().from(tasks).where(where(scope)).orderBy(desc(tasks.updatedAt)).limit(1).for("update");
  const state=row?.semanticChanges.vendorPurchasing as PurchasingState|undefined;
  if(!row || row.id!==proposalId || !state?.review || state.fingerprint!==proposalFingerprint) throw new Error("Purchasing proposal changed before GO.");
  const [link]=await tx.select({id:uploads.id}).from(uploads).where(and(eq(uploads.id,state.original.attachmentId),eq(uploads.fileRecordId,state.original.fileRecordId),eq(uploads.orgId,scope.organizationId),eq(uploads.uploadedByUserId,scope.userId),eq(uploads.conversationId,scope.conversationId),isNull(uploads.removedAt))).for("share");
  if(!link) throw new Error("Reviewed upload no longer belongs to this conversation.");
  await tx.select({id:v.id}).from(v).where(and(eq(v.id,state.review.vendorId),eq(v.organizationId,scope.organizationId))).for("update");
  if(state.review.reviewedMaterials.length) {
    const ids=state.review.reviewedMaterials.map(m=>m.id);
    await tx.select({id:m.id}).from(m).where(and(eq(m.organizationId,scope.organizationId),inArray(m.id,ids))).orderBy(m.id).for("share");
  }
  const {loadVendorPurchasingProposal}=await import("./vendorPurchasingBinding");
  return loadVendorPurchasingProposal(scope,proposalId,proposalFingerprint,{catalog:catalogFor(tx),readState:async()=>({id:row.id,state})});
}
