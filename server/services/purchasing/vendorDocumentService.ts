import { createHash } from 'node:crypto';
import { and, asc, desc, eq, inArray, ne, notExists, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import { vendorDocumentDraftSchema, materials, purchaseOrders, purchaseOrderLineItems as lines, purchaseOrderVendorDocuments as docs, userOrganizations, users, vendors, type VendorDocumentDraft } from '@shared/schema';
import { hasAdminOrOwnerOperationalRole } from '@shared/roleAccess';
import { reviewedPurchaseMaterialSchema } from '@shared/vendorDocumentReview';
import { normalizeMaterialUnit } from '@shared/materialUnits';
import { isPortalCustomerIdentity } from '../customerPortalAccessService';
import { db } from '../../db';
import { AccountingRepository } from '../../storage/accounting.repo';

const id = z.string().trim().min(1).max(200);
const identitySchema = z.object({
  organizationId: id, vendorId: id, invoiceRef: id.nullable(), attachmentId: id,
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
});
type Identity = z.infer<typeof identitySchema>;
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
export type VendorDocumentTransaction = Tx;
type Link = { purchaseOrderId: string; poNumber: string; documentId: string };
type IdentityResult = {status: 'new'} | {status: 'conflict'; reason: string} | ({status: 'duplicate'} & Link);
export type VendorDocumentTarget = {kind: 'existing'; purchaseOrderId: string; expectedVersion: number} | {kind: 'draft'; data: VendorDocumentDraft};
export type VendorDocumentInput = Pick<Identity, 'organizationId'|'vendorId'|'invoiceRef'> & {
  documentType?: 'estimate'|'order_confirmation'|'final'; documentDate?: string|null;
  reviewedMaterials?: z.infer<typeof reviewedPurchaseMaterialSchema>[];
  separateDraftConfirmed?: boolean;
  userId: string; original: {attachmentId: string; fileRecordId?:string; sha256: string; fileName: string; mimeType: string; bytes: Buffer}; target: VendorDocumentTarget;
};

function conflict(message: string) {
  return Object.assign(new Error(message), {statusCode: 409, code: 'VENDOR_DOCUMENT_CONFLICT'});
}

function normalizedInvoiceKey(ref: string|null) {
  // Case and surrounding whitespace are not identity; preserve punctuation,
  // interior whitespace and leading zeroes (they may distinguish invoices).
  return ref === null ? null : id.parse(ref.trim().toUpperCase());
}

async function lookup(executor: Tx | typeof db, i: Identity, invoiceKey: string|null): Promise<IdentityResult> {
  const rows = await executor.select({documentId: docs.id, purchaseOrderId: docs.purchaseOrderId, poNumber: purchaseOrders.poNumber,
    vendorId: docs.vendorId, invoiceKey: docs.invoiceKey, sha256: docs.sha256}).from(docs)
    .innerJoin(purchaseOrders, and(eq(purchaseOrders.id, docs.purchaseOrderId), eq(purchaseOrders.organizationId, docs.organizationId), eq(purchaseOrders.vendorId, docs.vendorId)))
    .where(and(eq(docs.organizationId, i.organizationId), or(eq(docs.sha256, i.sha256), eq(docs.attachmentId, i.attachmentId),
      invoiceKey === null ? undefined : and(eq(docs.vendorId, i.vendorId), eq(docs.invoiceKey, invoiceKey)))));
  if (!rows.length) return {status: 'new'};
  const [row] = rows;
  if (rows.length !== 1 || row.vendorId !== i.vendorId || row.invoiceKey !== invoiceKey || row.sha256 !== i.sha256) {
    const sameRef = rows.find(r => invoiceKey !== null && r.vendorId === i.vendorId && r.invoiceKey === invoiceKey);
    return {status: 'conflict', reason: sameRef
      ? `Vendor reference ${i.invoiceRef} already belongs to ${sameRef.poNumber} with a conflicting original.`
      : 'This original document is already linked with different vendor or reference details.'};
  }
  return {status: 'duplicate', documentId: row.documentId, purchaseOrderId: row.purchaseOrderId, poNumber: row.poNumber};
}

export function readVendorDocumentIdentity(input: Identity, executor: Tx | typeof db = db) {
  const i = identitySchema.parse(input);
  return lookup(executor, i, normalizedInvoiceKey(i.invoiceRef));
}

// A reference from another document type (e.g. invoice versus confirmation)
// cannot rule out the same purchase. With incomplete identity, compare actual line terms.
export async function findVendorDocumentCandidates(q: Tx | typeof db, organizationId: string, draft: VendorDocumentDraft,
  invoiceRef: string | null, documentType: VendorDocumentInput['documentType']) {
  const key = normalizedInvoiceKey(invoiceRef);
  const noContraryReference = key && documentType ? notExists(q.select({id: docs.id}).from(docs).where(and(
    eq(docs.organizationId, organizationId), eq(docs.purchaseOrderId, purchaseOrders.id),
    eq(docs.vendorId, draft.vendorId), eq(docs.documentType, documentType), ne(docs.invoiceKey, key),
  ))) : undefined;
  const matches = draft.lineItems.map(line => and(
    eq(lines.quantityOrdered, line.quantityOrdered), eq(lines.unitCost, line.unitCost),
    or(line.materialId ? eq(lines.materialId, line.materialId) : undefined,
      line.vendorSku ? sql`lower(trim(${lines.vendorSku})) = lower(trim(${line.vendorSku}::text))` : undefined,
      sql`lower(trim(${lines.description})) = lower(trim(${line.description}::text))`),
  ));
  const rows = await q.select({id: purchaseOrders.id, number: purchaseOrders.poNumber, description: lines.description,
    quantity: lines.quantityOrdered, cost: lines.unitCost}).from(purchaseOrders)
    .innerJoin(lines, eq(lines.purchaseOrderId, purchaseOrders.id))
    .where(and(eq(purchaseOrders.organizationId, organizationId), eq(purchaseOrders.vendorId, draft.vendorId), noContraryReference, or(...matches)))
    .orderBy(purchaseOrders.id, lines.position, lines.id);
  const candidates = new Map<string, {id: string; number: string; reason: string}>();
  for (const row of rows) {
    if (!candidates.has(row.id)) candidates.set(row.id, {id: row.id, number: row.number,
      reason: `Matching line: ${row.description}, ${row.quantity} at $${row.cost} each`});
  }
  return Array.from(candidates.values());
}

export function listVendorDocuments(organizationId: string, purchaseOrderId: string) {
  return db.select({documentId: docs.id, documentType: docs.documentType, invoiceRef: docs.invoiceRef, fileName: docs.fileName, mimeType: docs.mimeType,
    createdAt: docs.createdAt}).from(docs).where(and(eq(docs.organizationId, organizationId), eq(docs.purchaseOrderId, purchaseOrderId))).orderBy(desc(docs.createdAt));
}

export async function readVendorDocumentOriginal(organizationId: string, purchaseOrderId: string, documentId: string) {
  const [row] = await db.select({fileName: docs.fileName, originalBytes: docs.originalBytes}).from(docs)
    .where(and(eq(docs.organizationId, organizationId), eq(docs.purchaseOrderId, purchaseOrderId), eq(docs.id, documentId)));
  return row;
}

// Internal native operation. The caller must authenticate the actor and supply
// an authorized original, not a model-supplied locator, preview or OCR text.
export async function applyVendorDocument(input: VendorDocumentInput, precondition?: (tx: VendorDocumentTransaction) => Promise<void>, transaction?:Tx): Promise<Link & {outcome: 'duplicate'|'created'|'associated'}> {
  const {target, original} = input;
  const i = identitySchema.parse({...input, attachmentId: original.attachmentId, sha256: original.sha256});
  const userId = id.parse(input.userId);
  const fileName = z.string().trim().min(1).max(255).parse(original.fileName);
  const mimeType = z.string().trim().min(1).max(128).parse(original.mimeType);
  const documentType = z.enum(['estimate','order_confirmation','final']).optional().parse(input.documentType);
  const documentDate = z.string().date().nullish().parse(input.documentDate);
  const invoiceKey = normalizedInvoiceKey(i.invoiceRef);
  if (invoiceKey === null && documentType !== 'estimate') throw conflict('A final vendor document requires a vendor reference.');
  const reviewed = z.array(reviewedPurchaseMaterialSchema).max(500).optional().parse(input.reviewedMaterials);
  const separateDraft = z.boolean().optional().parse(input.separateDraftConfirmed) === true;
  if (!Buffer.isBuffer(original.bytes) || !original.bytes.length || original.bytes.length > 10 * 1024 * 1024) throw conflict('Original document is unavailable or too large.');
  const bytes = Buffer.from(original.bytes);
  if (createHash('sha256').update(bytes).digest('hex') !== i.sha256) throw conflict('Original document no longer matches the reviewed hash.');
  const draft = target.kind === 'draft' ? vendorDocumentDraftSchema.parse(target.data) : null;
  if (draft && draft.vendorId !== i.vendorId) throw conflict('Draft and document vendors differ.');
  if (draft?.expectedTaxProvisional && documentType !== 'order_confirmation') throw conflict('Provisional expected tax requires a supplier order confirmation.');
  const existing = target.kind === 'existing' ? z.object({purchaseOrderId: id, expectedVersion: z.number().int().nonnegative()}).parse(target) : null;
  if (!existing && !draft) throw conflict('An explicit purchasing target is required.');
  const save = async (tx:Tx):Promise<Link & {outcome:'duplicate'|'created'|'associated'}> => {
    // Re-check and hold the current staff identity and native tenant role until
    // commit, including duplicate returns. A past review is not authority.
    const [actor] = await tx.select({orgRole: userOrganizations.role, role: users.role, accountType: users.accountType})
      .from(userOrganizations).innerJoin(users, eq(users.id, userOrganizations.userId))
      .where(and(eq(userOrganizations.organizationId, i.organizationId), eq(userOrganizations.userId, userId))).for('share');
    if (!actor || isPortalCustomerIdentity(actor) || !hasAdminOrOwnerOperationalRole(actor.orgRole)) {
      throw Object.assign(new Error('Only organization owners and admins can manage purchasing documents.'), {statusCode: 403});
    }
    // Serialize all three independent uniqueness keys, including uploads with
    // different source IDs but the same bytes. Sorted acquisition avoids cycles.
    const keys = [...(invoiceKey === null ? [] : [['invoice', i.vendorId, invoiceKey]]), ['source', i.attachmentId], ['hash', i.sha256]]
      .map(parts => JSON.stringify(['po-vendor-document', i.organizationId, ...parts])).sort();
    for (const key of keys) await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
    // FOR UPDATE also conflicts with the FK key-share lock of ordinary staff
    // PO inserts for this vendor. A newly committed candidate is thus visible.
    const [vendor] = await tx.select({active: vendors.isActive}).from(vendors)
      .where(and(eq(vendors.organizationId, i.organizationId), eq(vendors.id, i.vendorId))).for('update');
    if (!vendor?.active) throw conflict('The reviewed vendor is unavailable or inactive.');
    const materialIds = Array.from(new Set(draft?.lineItems.flatMap(line => line.materialId ? [line.materialId] : []) ?? []));
    const selected = reviewed ?? [];
    const lockIds = Array.from(new Set([...materialIds, ...selected.map(m => m.id)]));
    const rows = lockIds.length ? await tx.select({id: materials.id, active: materials.isActive, conversion: materials.inventoryUnitsPerPurchaseUnit,
      minimum: materials.minimumPurchaseQuantity, purchaseUnit: materials.vendorCostUnit, inventoryUnit: materials.inventoryUnit, preferredVendorId: materials.preferredVendorId}).from(materials)
      .where(and(eq(materials.organizationId, i.organizationId), inArray(materials.id, lockIds))).orderBy(asc(materials.id)).for('update') : [];
    if (rows.length !== lockIds.length || rows.some(m => !m.active)) throw conflict('A reviewed material is unavailable or inactive.');
    const terms = new Map(selected.map(m => [m.id, m]));
    if ((precondition || reviewed) && materialIds.some(id => !terms.has(id))) throw conflict('Missing reviewed material purchasing terms.');
    if (reviewed && materialIds.some(id => typeof normalizeMaterialUnit(terms.get(id)?.inventoryUnit) !== 'string')) throw conflict('Reviewed material draft requires a configured inventory unit.');
    if (terms.size !== selected.length || rows.some(row => {
      const term = terms.get(row.id);
      return term && (row.conversion !== term.conversion || row.minimum !== term.minimum || row.purchaseUnit !== term.purchaseUnit || row.inventoryUnit !== term.inventoryUnit || (term.preferredVendorId !== undefined && row.preferredVendorId !== term.preferredVendorId));
    })) throw conflict('Material purchasing terms no longer match the review.');
    if (precondition) await precondition(tx);
    const prior = await lookup(tx, i, invoiceKey);
    if (prior.status === 'conflict') throw conflict(prior.reason);
    if (prior.status === 'duplicate') {
      if (existing && prior.purchaseOrderId !== existing.purchaseOrderId) throw conflict('Document already belongs to another purchase order.');
      return {outcome: 'duplicate', purchaseOrderId: prior.purchaseOrderId, poNumber: prior.poNumber, documentId: prior.documentId};
    }
    let po: {id: string; poNumber: string};
    if (existing) {
      const [row] = await tx.select({id: purchaseOrders.id, poNumber: purchaseOrders.poNumber, version: purchaseOrders.version}).from(purchaseOrders)
        .where(and(eq(purchaseOrders.id, existing.purchaseOrderId), eq(purchaseOrders.organizationId, i.organizationId), eq(purchaseOrders.vendorId, i.vendorId))).for('update');
      if (!row || row.version !== existing.expectedVersion) throw conflict('Reviewed purchase order is unavailable or has changed.');
      po = row;
    } else {
      if (!separateDraft) {
        const [candidate] = await findVendorDocumentCandidates(tx, i.organizationId, draft!, i.invoiceRef, documentType);
        if (candidate) throw conflict(`An existing vendor PO may represent this purchase. ${candidate.number}: ${candidate.reason}. Choose the PO or confirm a separate new draft.`);
      }
      po = await new AccountingRepository().createPurchaseOrderInTransaction(tx, i.organizationId, {...draft!, createdByUserId: userId}, {userId});
    }
    const [record] = await tx.insert(docs).values({...i, invoiceKey, purchaseOrderId: po.id, createdByUserId: userId,
      documentType, documentDate, fileName, mimeType, originalBytes: bytes}).returning({documentId: docs.id});
    await new AccountingRepository(tx).recordPurchaseOrderActivity({organizationId:i.organizationId,id:po.id,poNumber:po.poNumber},{userId},'DOCUMENT_ATTACHED','Attached original vendor document',{
      documentId:record.documentId,attachmentId:original.attachmentId,fileRecordId:original.fileRecordId??null,fileName,mimeType,sha256:original.sha256});
    return {outcome: existing ? 'associated' : 'created', purchaseOrderId: po.id, poNumber: po.poNumber, documentId: record.documentId};
  };
  return transaction ? save(transaction) : db.transaction(save);
}
