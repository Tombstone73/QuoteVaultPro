import { requireOrderConcurrencyTimestamp } from "@shared/orderConcurrencyTimestamp";
import { withOperationalEventScope } from './operationalDependencyEvents';
import { createHash } from "node:crypto";
import { redoGroupSelectionError, redoSourceGroupId, createRedoOrderSchema, type CreateRedoOrderRequest, type RedoOrderDetails, type RedoPricingPreview, redoOrderPreviewSchema } from "@shared/orderRedo";
import { getInitialWorkflowState, transitionLineItemWorkflowState } from "./lineItemWorkflowService";
import { hasAdminOrOwnerOperationalRole } from "@shared/roleAccess";
import { parentBundlePricingUpdate } from "./lineItemBundles";
import { calculateAuthoritativeOrderTax, recalculateEditableOrderFinancialsInTransaction } from "./orders/orderTaxCalculationService";
import { resolvePersistedLineItemPricing, getPersistedBaseCalculatedTotalCents, mergePricingIntoSpecsJson } from "../lib/lineItemPricingPersistence";
import { and, eq, inArray, sql } from "drizzle-orm";
import { loadDuplicatePrinterChoices } from "./orderLinePrinterService";

import {
  auditLogs,
  lineItemArtwork,
  orderAttachments,
  orderAuditLog,
  orderLineItems,
  orders,
} from "@shared/schema";
import { db } from "../db";
import { OrdersRepository, type CreateOrderLineItemInput } from "../storage/orders.repo";

export class OrderDuplicationError extends Error {
  constructor(readonly code: "ORDER_NOT_FOUND" | "ORDER_HAS_NO_LINE_ITEMS" | "INVALID_REDO" | "STALE_SOURCE" | "REDO_KEY_CONFLICT" | "REDO_REVIEW_STALE", message: string) {
    super(message);
  }
}

/**
 * Create a new commercial order from a historical or active order.
 *
 * This intentionally does not copy any execution history: invoices/payments,
 * production, fulfillment, proofs, reservations, cancellation data, or audit
 * records remain attached only to the source.  Customer-source artwork is
 * reused by creating new relationships to the same immutable file record.
 */
type OrderTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
type RedoAdapterInput = { organizationId: string; sourceOrderId: string; actorUserId: string; actorOrgRole?: string };
export async function loadOrderCopySource(tx: OrderTransaction, input: Pick<RedoAdapterInput, "organizationId" | "sourceOrderId">) {
    const [sourceOrder] = await tx
      .select()
      .from(orders)
      .where(and(eq(orders.id, input.sourceOrderId), eq(orders.organizationId, input.organizationId)))
      .limit(1).for("update");
    if (!sourceOrder) throw new OrderDuplicationError("ORDER_NOT_FOUND", "Order not found.");

    const allSourceLines = await tx
      .select()
      .from(orderLineItems)
      .where(eq(orderLineItems.orderId, sourceOrder.id))
      .orderBy(orderLineItems.sortOrder, orderLineItems.createdAt, orderLineItems.id).for("update");
    return { sourceOrder, allSourceLines };
}

async function prepareDuplication(tx: OrderTransaction, input: RedoAdapterInput, redo?: RedoOrderDetails) {
    const { sourceOrder, allSourceLines } = await loadOrderCopySource(tx, input);
    let sourceLines = allSourceLines;
    if (redo) {
      if (requireOrderConcurrencyTimestamp(sourceOrder.updatedAt) !== requireOrderConcurrencyTimestamp(redo.expectedUpdatedAt)) throw new OrderDuplicationError("STALE_SOURCE", "The source order changed. Refresh before creating a replacement.");
      const requested = new Map(redo.lines.map(line => [line.sourceLineItemId, line]));
      if (requested.size !== redo.lines.length) throw new OrderDuplicationError("INVALID_REDO", "Each source line may be selected only once.");
      sourceLines = allSourceLines.filter(line => requested.has(line.id));
      if (sourceLines.length !== requested.size) throw new OrderDuplicationError("INVALID_REDO", "Selected lines must belong to this source order.");
      for (const line of sourceLines) {
        const selection = requested.get(line.id)!;
        if (requireOrderConcurrencyTimestamp(line.updatedAt) !== requireOrderConcurrencyTimestamp(selection.expectedUpdatedAt)) throw new OrderDuplicationError("STALE_SOURCE", "A selected source line changed. Refresh before creating a replacement.");
        if (selection.quantity > line.quantity) throw new OrderDuplicationError("INVALID_REDO", "Replacement quantities cannot exceed the selected source quantity.");
      }
      const selectionError = redoGroupSelectionError(allSourceLines, redo.lines);
      if (selectionError) throw new OrderDuplicationError("INVALID_REDO", selectionError);
      // Reuse decisions remain in provenance/audit only, never production intake.
      sourceLines = sourceLines.filter(line => requested.get(line.id)!.quantity > 0);
    }
    if (sourceLines.length === 0) {
      throw new OrderDuplicationError("ORDER_HAS_NO_LINE_ITEMS", "Orders without line items cannot be duplicated.");
    }

    const selectedQuantities = new Map(redo?.lines.map(line => [line.sourceLineItemId, line.quantity]));
    const sourceGroups = new Map<string, typeof allSourceLines>();
    if (redo) for (const line of allSourceLines) {
      const groupId = redoSourceGroupId(line, allSourceLines);
      sourceGroups.set(groupId, [...(sourceGroups.get(groupId) ?? []), line]);
    }
    const printerChoices = redo ? null : await loadDuplicatePrinterChoices(tx, input.organizationId, sourceOrder.id, sourceLines);
    const lineItems: CreateOrderLineItemInput[] = sourceLines.map((line, index) => {
      const quantity = redo ? redo.lines.find(item => item.sourceLineItemId === line.id)!.quantity : line.quantity;
      const partial = !!redo && quantity !== line.quantity;
      const sourceGroupId = redo ? redoSourceGroupId(line, allSourceLines) : line.id;
      const group = sourceGroups.get(sourceGroupId) ?? [];
      const assembly = redo && group.length > 1 ? {
        sourceOrderId: sourceOrder.id,
        sourceGroupId,
        sourceLineItemRole: line.lineItemRole,
        sourceParentLineItemId: line.parentLineItemId,
        components: group.map(component => ({ sourceLineItemId: component.id, description: component.description,
          parentLineItemId: component.parentLineItemId, lineItemRole: component.lineItemRole,
          originalQuantity: component.quantity, replacementQuantity: selectedQuantities.get(component.id)!,
          disposition: selectedQuantities.get(component.id)! > 0 ? "reproduce" : "reuse" })),
      } : undefined;
      const reuseNote = assembly?.components.filter(component => component.disposition === "reuse")
        .map(component => `Reuse existing ${component.description} from Order ${sourceOrder.displayNumber || sourceOrder.orderNumber}; no replacement production.`).join("\n");
      const capacity = Number(line.nestingConfigSnapshot?.itemsPerSheet);
      const hasSheetPlan = Number(line.nestingConfigSnapshot?.totalSheets) > 0;
      const needsFreshSheetPlan = partial && hasSheetPlan && !(Number.isFinite(capacity) && capacity > 0);
      const nestingConfigSnapshot = partial && line.nestingConfigSnapshot
        ? { ...line.nestingConfigSnapshot, totalSheets: Number.isFinite(capacity) && capacity > 0 ? Math.ceil(quantity / capacity) : undefined }
        : line.nestingConfigSnapshot;
      return ({
      productId: line.productId,
      plannedPrinter: printerChoices?.get(line.id) ?? null,
      productVariantId: line.productVariantId,
      productType: line.productType,
      description: line.description,
      width: line.width,
      height: line.height,
      quantity,
      redoSourceLineItemId: redo ? line.id : null,
      ...(redo ? { workflowState: "new" as const } : {}),
      sqft: line.sqft,
      unitPrice: line.unitPrice,
      totalPrice: line.totalPrice,
      specsJson: redo ? { ...(line.specsJson as Record<string, unknown> ?? {}), ...(assembly ? {redoAssembly:assembly} : {}), priceOverride: { mode: "override_total_after_margin", valueCents: redo.disposition === "charge_customer" ? redo.lines.find(item => item.sourceLineItemId === line.id)?.priceOverrideTotalCents ?? 0 : 0 } } : line.specsJson,
      selectedOptions: line.selectedOptions,
      optionSelectionsJson: line.optionSelectionsJson,
      // Reuse saved layout capacity, never the historical run's sheet count.
      nestingConfigSnapshot,
      materialId: line.materialId,
      materialUsageJson: redo ? null : line.materialUsageJson,
      materialUsages: redo ? [] : line.materialUsages,
      requiresInventory: line.requiresInventory,
      requiresDesignSnapshot: line.requiresDesignSnapshot,
      designBriefRequiredSnapshot: line.designBriefRequiredSnapshot,
      estimatedDesignMinutesSnapshot: line.estimatedDesignMinutesSnapshot,
      includedDesignMinutesSnapshot: line.includedDesignMinutesSnapshot,
      designPricingModeSnapshot: line.designPricingModeSnapshot,
      flatFeeAmountSnapshot: line.flatFeeAmountSnapshot,
      hourlyRateSnapshot: line.hourlyRateSnapshot,
      overageRateSnapshot: line.overageRateSnapshot,
      internalLaborRateSnapshot: line.internalLaborRateSnapshot,
      needsDesignOverride: line.needsDesignOverride,
      requiresDesign: line.requiresDesign,
      requiresProofApproval: line.requiresProofApproval,
      requiresPrepress: line.requiresPrepress || needsFreshSheetPlan,
      productionNotes: redo ? [line.productionNotes, reuseNote, needsFreshSheetPlan ? "Action needed: review a fresh sheet layout for the replacement quantity in Prepress." : null].filter(Boolean).join("\n") || null : line.productionNotes,
      pbv2TreeVersionId: line.pbv2TreeVersionId,
      pbv2SnapshotJson: line.pbv2SnapshotJson,
      pricedAt: line.pricedAt,
      sortOrder: line.sortOrder ?? index,
      overridePriceCents: redo ? redo.disposition === "charge_customer" ? redo.lines.find(item => item.sourceLineItemId === line.id)?.priceOverrideTotalCents ?? 0 : 0 : line.overridePriceCents,
      overrideReason: redo ? `${redo.disposition === "charge_customer" ? "Customer-charge" : "No customer charge"} replacement: ${redo.reason}` : line.overrideReason,
      // A reused operational parent has no new line. Its reproduced child is
      // independently produced, with the original assembly retained above.
      lineItemRole: redo && line.parentLineItemId && !sourceLines.some(parent => parent.id === line.parentLineItemId) ? "standalone" : line.lineItemRole,
      childDisplayMode: line.childDisplayMode,
      parentPriceMode: line.parentPriceMode,
      childCalculatedTotalCents: redo ? 0 : line.childCalculatedTotalCents,
      taxAmount: redo ? "0" : line.taxAmount,
      isTaxableSnapshot: line.isTaxableSnapshot,
      });
    });


    return { sourceOrder, sourceLines, lineItems };
}

async function prepareRedoCommercials(tx: OrderTransaction, input: RedoAdapterInput, redo: RedoOrderDetails, prepared: Awaited<ReturnType<typeof prepareDuplication>>) {
  if (redo.disposition === "charge_customer" && !hasAdminOrOwnerOperationalRole(input.actorOrgRole)) throw Object.assign(new Error("Organization Admin or Owner pricing permission is required."), { statusCode:403 });
  const { sourceOrder, sourceLines, lineItems } = prepared;
  const selected = new Map(redo.lines.map(line => [line.sourceLineItemId,line]));
  const byId = new Map<string, any>(sourceLines.map((line: any,index: number) => [line.id, { ...lineItems[index], id:line.id, parentLineItemId:line.parentLineItemId }]));
  const resolved = new Map<string, any>();
  function price(id: string): any {
    if (resolved.has(id)) return resolved.get(id);
    const line = byId.get(id)!;
    const children = sourceLines.filter((child: any) => child.parentLineItemId === id).map((child: any) => price(child.id));
    const entered = selected.get(id)?.priceOverrideTotalCents;
    if (redo.disposition === "charge_customer" && !(line.lineItemRole === "parent" && line.parentPriceMode === "sum_children") && entered === undefined) throw new OrderDuplicationError("INVALID_REDO", "Enter an explicit replacement selling price for " + line.description + ".");
    const group = line.lineItemRole === "parent" ? parentBundlePricingUpdate({ ...line, totalPrice: (entered ?? 0) / 100 }, children) : null;
    const amount = redo.disposition === "no_customer_charge" ? 0 : group ? group.effectiveTotalCents : entered!;
    if (redo.disposition === "charge_customer" && line.lineItemRole === "parent" && line.parentPriceMode === "sum_children" && entered !== undefined && entered !== amount) throw new OrderDuplicationError("INVALID_REDO", "The product group total must match its component selling prices.");
    const pricing = resolvePersistedLineItemPricing({ baseCalculatedTotalCents: getPersistedBaseCalculatedTotalCents(line), quantity:line.quantity, body:{ priceOverrideMode:"override_total_after_margin", priceOverrideValueCents:amount }, specsJson:line.specsJson });
    const result = { ...line, totalPrice:(pricing.effectiveTotalCents/100).toFixed(2), unitPrice:(pricing.effectiveUnitPriceCents/100).toFixed(2), overridePriceCents:pricing.effectiveTotalCents, specsJson:mergePricingIntoSpecsJson({specsJson:line.specsJson,pricing}), childCalculatedTotalCents:group?.childCalculatedTotalCents ?? line.childCalculatedTotalCents };
    resolved.set(id,result);return result;
  }
  const priced = sourceLines.map((line: any) => price(line.id));
  const {billableLines,totals} = await calculateAuthoritativeOrderTax({ organizationId:input.organizationId, customerId:sourceOrder.customerId, lines:priced, executor:tx });
  const taxes = new Map(billableLines.map((line,index) => [line.id,totals.lineItemsWithTax[index]!]));
  const shippingCents = redo.disposition === "no_customer_charge" ? 0 : redo.shipping!.amountCents;
  const totalCents = Math.round(totals.total*100) + shippingCents;
  if (!Number.isSafeInteger(totalCents) || totalCents < 0 || totalCents > 2147483647) throw new OrderDuplicationError("INVALID_REDO", "Replacement total exceeds the supported range.");
  const previewLines = priced.map((line: any) => ({sourceLineItemId:line.id,quantity:line.quantity,sellingTotalCents:line.overridePriceCents,taxCents:Math.round((taxes.get(line.id)?.taxAmount ?? 0)*100),includedInParent:!!line.parentLineItemId && byId.get(line.parentLineItemId)?.lineItemRole === "parent"}));
  const preview = { subtotalCents:Math.round(totals.subtotal*100),taxCents:Math.round(totals.taxAmount*100),shippingCents,totalCents,taxRate:totals.taxRate,lines:previewLines };
  const reviewKey = createHash("sha256").update(JSON.stringify({organizationId:input.organizationId,actorUserId:input.actorUserId,sourceOrderId:input.sourceOrderId,details:redo,preview})).digest("hex");
  return { preview:{...preview,reviewKey} satisfies RedoPricingPreview, totals,
    lineItems:priced.map((line: any) => ({...line,taxAmount:(taxes.get(line.id)?.taxAmount ?? 0).toFixed(2),isTaxableSnapshot:taxes.get(line.id)?.isTaxableSnapshot ?? false})) as CreateOrderLineItemInput[] };
}

export async function artworkForCopy(tx: OrderTransaction, organizationId: string, orderId: string, lineIds: string[]) {
  const reusableArtwork = await tx.select().from(lineItemArtwork).where(and(eq(lineItemArtwork.organizationId, organizationId),
    eq(lineItemArtwork.orderId, orderId), eq(lineItemArtwork.role, 'customer_source'), eq(lineItemArtwork.status, 'current'),
    inArray(lineItemArtwork.lineItemId, lineIds))).orderBy(lineItemArtwork.id).for('update');
  const sourceAttachments = reusableArtwork.length ? await tx.select().from(orderAttachments).where(and(eq(orderAttachments.orderId, orderId),
    eq(orderAttachments.role, 'artwork'), inArray(orderAttachments.fileRecordId, reusableArtwork.map(a => a.fileRecordId))))
    .orderBy(orderAttachments.id).for('update') : [];
  return { reusableArtwork, sourceAttachments };
}

export async function reviewOrderCopy(tx: OrderTransaction, input: RedoAdapterInput, redo?: RedoOrderDetails) {
  const prepared = await prepareDuplication(tx, input, redo);
  const {sourceOrder, sourceLines} = prepared;
  const {reusableArtwork, sourceAttachments} = await artworkForCopy(tx, input.organizationId, sourceOrder.id, sourceLines.map(l => l.id));
  const pricing = redo ? (await prepareRedoCommercials(tx,input,redo,prepared)).preview : null;
  const details = {orderId:sourceOrder.id, orderNumber:sourceOrder.orderNumber, state:sourceOrder.state, status:sourceOrder.status,
    customerId:sourceOrder.customerId, contactId:sourceOrder.contactId, sourceTotal:sourceOrder.total,
    lines:sourceLines.map((l,i) => ({id:l.id, description:l.description, role:prepared.lineItems[i].lineItemRole, sourceParentId:l.parentLineItemId, quantity:prepared.lineItems[i].quantity,sourceLineTotal:l.totalPrice,
      ...(!redo && { plannedPrinter: prepared.lineItems[i].plannedPrinter ?? null })})),
    artwork:reusableArtwork.map(a => ({id:a.id,lineItemId:a.lineItemId,fileRecordId:a.fileRecordId,attachmentId:sourceAttachments.find(f=>f.orderLineItemId===a.lineItemId && f.fileRecordId===a.fileRecordId)?.id ?? null})), pricing};
  return {details, summary:`${redo?'Replace selected lines from':'Duplicate'} order ${sourceOrder.orderNumber}`, revision:createHash('sha256').update(JSON.stringify([sourceOrder,sourceLines,reusableArtwork,sourceAttachments,pricing, ...(!redo ? [details.lines] : [])])).digest('hex')};
}

export async function previewRedoOrder(input: RedoAdapterInput & { details: RedoOrderDetails }) {
  if (!hasAdminOrOwnerOperationalRole(input.actorOrgRole)) throw Object.assign(new Error("Organization Admin or Owner pricing permission is required."), {statusCode:403});
  const details = redoOrderPreviewSchema.parse(input.details);
  return db.transaction(async tx => {
    const prepared = await prepareDuplication(tx,input,details);
    return (await prepareRedoCommercials(tx,input,details,prepared)).preview;
  });
}

export async function duplicateOrder(input: {
  organizationId: string;
  sourceOrderId: string;
  actorUserId: string;
  actorName?: string | null;
  actorOrgRole?: string;
  redo?: CreateRedoOrderRequest;
}, executor?: OrderTransaction) {
  const redo = input.redo ? createRedoOrderSchema.parse(input.redo) : undefined;
  if (redo?.disposition === "charge_customer" && !hasAdminOrOwnerOperationalRole(input.actorOrgRole)) throw Object.assign(new Error("Organization Admin or Owner pricing permission is required."), {statusCode:403});
  const fingerprint = redo ? createHash("sha256").update(JSON.stringify({ sourceOrderId: input.sourceOrderId, actorUserId: input.actorUserId, ...redo, lines: [...redo.lines].sort((a,b) => a.sourceLineItemId.localeCompare(b.sourceLineItemId)) })).digest("hex") : null;
  const perform = async (tx:OrderTransaction) => {
    const repository = new OrdersRepository(tx, true);
    if (redo) {
      // Database-scoped lock plus durable key survives retries, workers and restarts.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${input.organizationId + ":redo:" + redo.requestKey}, 0))`);
      const [previous] = await tx.select().from(orders).where(and(eq(orders.organizationId, input.organizationId), eq(orders.redoRequestKey, redo.requestKey))).limit(1);
      if (previous) {
        if (previous.redoRequestFingerprint !== fingerprint) throw new OrderDuplicationError("REDO_KEY_CONFLICT", "This request was already used with different replacement details.");
        return repository.getOrderById(input.organizationId, previous.id);
      }
    }
    const prepared = await prepareDuplication(tx,input,redo);
    const { sourceOrder, sourceLines } = prepared;
    const details = redo ? (({confirmed,pricingReview,...details}) => details)(redo) : undefined;
    const commercial = details ? await prepareRedoCommercials(tx,input,details,prepared) : undefined;
    if (redo?.disposition === "charge_customer" && redo.pricingReview !== commercial!.preview.reviewKey) throw new OrderDuplicationError("REDO_REVIEW_STALE", "Replacement pricing or tax changed. Review the current customer total again.");
    const lineItems = commercial?.lineItems ?? prepared.lineItems;

    // Use the same repository create path as normal orders: new document
    // number, new line IDs, standard draft invoice, and normal job intake.
    const duplicated = await repository.createOrder(input.organizationId, {
      redo: redo ? { redoRootOrderId: sourceOrder.redoRootOrderId ?? sourceOrder.id, redoSourceOrderId: sourceOrder.id, redoReason: redo.reason, redoExplanation: redo.explanation, redoDisposition: redo.disposition, redoRequestKey: redo.requestKey, redoRequestFingerprint: fingerprint } : undefined,
      customerId: sourceOrder.customerId,
      contactId: sourceOrder.contactId,
      label: sourceOrder.label,
      // A Redo promise also sets the canonical due date used by overdue queues.
      // Ordinary duplicates clear transaction-specific PO and date commitments.
      poNumber: null,
      dueDate: redo?.promisedDate ?? null,
      promisedDate: redo?.promisedDate ?? null,
      requestedDueDate: null,
      status: "new",
      priority: sourceOrder.priority,
      discount: redo ? 0 : Number(sourceOrder.discount ?? 0),
      notesInternal: null,
      createdByUserId: input.actorUserId,
      lineItems,
      taxRate: commercial ? commercial.totals.taxRate : sourceOrder.taxRate == null ? undefined : Number(sourceOrder.taxRate),
      taxAmount: commercial ? commercial.totals.taxAmount : Number(sourceOrder.taxAmount ?? sourceOrder.tax ?? 0),
      taxableSubtotal: commercial ? commercial.totals.taxableSubtotal : sourceOrder.taxableSubtotal == null ? undefined : Number(sourceOrder.taxableSubtotal),
      billToName: sourceOrder.billToName,
      billToCompany: sourceOrder.billToCompany,
      billToAddress1: sourceOrder.billToAddress1,
      billToAddress2: sourceOrder.billToAddress2,
      billToCity: sourceOrder.billToCity,
      billToState: sourceOrder.billToState,
      billToPostalCode: sourceOrder.billToPostalCode,
      billToCountry: sourceOrder.billToCountry,
      billToPhone: sourceOrder.billToPhone,
      billToEmail: sourceOrder.billToEmail,
      shippingMethod: sourceOrder.shippingMethod,
      shippingMode: sourceOrder.shippingMode,
      shipToName: sourceOrder.shipToName,
      shipToCompany: sourceOrder.shipToCompany,
      shipToAddress1: sourceOrder.shipToAddress1,
      shipToAddress2: sourceOrder.shipToAddress2,
      shipToCity: sourceOrder.shipToCity,
      shipToState: sourceOrder.shipToState,
      shipToPostalCode: sourceOrder.shipToPostalCode,
      shipToCountry: sourceOrder.shipToCountry,
      shipToPhone: sourceOrder.shipToPhone,
      shipToEmail: sourceOrder.shipToEmail,
      carrier: sourceOrder.carrier,
      carrierAccountNumber: sourceOrder.carrierAccountNumber,
      shippingInstructions: sourceOrder.shippingInstructions,
      shippingCents: commercial ? commercial.preview.shippingCents : sourceOrder.shippingCents,
      shippingChargeDecision: redo ? redo.shipping?.decision ?? 'free' : sourceOrder.shippingChargeDecision === 'ups_rate' ? 'manual'
        : sourceOrder.shippingChargeDecision as 'unset' | 'manual' | 'free' | 'legacy',
      invoiceAuditSource: "order_created",
    });

    const newLineBySourceId = new Map(sourceLines.map((sourceLine, index) => [sourceLine.id, duplicated.lineItems[index]?.id]));
    for (const sourceLine of sourceLines) {
      if (!sourceLine.parentLineItemId) continue;
      const newLineId = newLineBySourceId.get(sourceLine.id);
      const newParentLineItemId = newLineBySourceId.get(sourceLine.parentLineItemId);
      if (newLineId && newParentLineItemId) {
        await tx.update(orderLineItems).set({ parentLineItemId: newParentLineItemId }).where(eq(orderLineItems.id, newLineId));
      }
    }

    const {reusableArtwork, sourceAttachments} = await artworkForCopy(tx,input.organizationId,sourceOrder.id,sourceLines.map(l=>l.id));

    for (const artwork of reusableArtwork) {
      const newLineItemId = newLineBySourceId.get(artwork.lineItemId);
      if (!newLineItemId) continue;
      await tx.insert(lineItemArtwork).values({
        organizationId: input.organizationId,
        orderId: duplicated.id,
        lineItemId: newLineItemId,
        fileRecordId: artwork.fileRecordId,
        role: "customer_source",
        status: "current",
        side: artwork.side,
        allocationQuantity: null,
        allocationGroupId: null,
        // Preserve the truthful original intake provenance.  The audit below
        // records that this relationship was reused for the duplicate.
        origin: artwork.origin,
        createdByUserId: input.actorUserId,
      });

      const attachment = sourceAttachments.find((candidate) => candidate.orderLineItemId === artwork.lineItemId && candidate.fileRecordId === artwork.fileRecordId);
      if (attachment) {
        await tx.insert(orderAttachments).values({
          orderId: duplicated.id,
          orderLineItemId: newLineItemId,
          fileRecordId: attachment.fileRecordId,
          uploadedByUserId: attachment.uploadedByUserId,
          uploadedByName: attachment.uploadedByName,
          fileName: attachment.fileName,
          fileUrl: attachment.fileUrl,
          fileSize: attachment.fileSize,
          mimeType: attachment.mimeType,
          description: attachment.description,
          originalFilename: attachment.originalFilename,
          storedFilename: attachment.storedFilename,
          relativePath: attachment.relativePath,
          storageProvider: attachment.storageProvider,
          extension: attachment.extension,
          sizeBytes: attachment.sizeBytes,
          checksum: attachment.checksum,
          thumbnailRelativePath: attachment.thumbnailRelativePath,
          thumbnailGeneratedAt: attachment.thumbnailGeneratedAt,
          thumbStatus: attachment.thumbStatus,
          thumbKey: attachment.thumbKey,
          previewKey: attachment.previewKey,
          thumbnailUrl: attachment.thumbnailUrl,
          role: "artwork",
          side: attachment.side,
          isPrimary: attachment.isPrimary,
          // Allocation, portal and customer-upload workflow state belong to
          // the source order and must not be copied into a fresh order.
          customerVisible: false,
        });
      }
    }

    const routingBlockers: Array<{ lineItemId: string; message: string }> = [];
    if (redo) {
      // Parent/child remapping changes invoice snapshots; synchronize through the canonical boundary.
      const finalized = await recalculateEditableOrderFinancialsInTransaction(tx, { organizationId: input.organizationId, orderId: duplicated.id, actorUserId: input.actorUserId, requireInvoiceParity:true });
      if (!finalized || Math.round(Number(finalized.total)*100) !== commercial!.preview.totalCents) throw new OrderDuplicationError("REDO_REVIEW_STALE", "Replacement totals changed. Review the customer total again.");
      for (const line of duplicated.lineItems) {
        if (line.lineItemRole === "parent") continue;
        // Same ownership transition used by Quote conversion; proof/design gates stay authoritative.
        try {
          // A savepoint keeps a legitimate intake blocker from losing the promised order.
          await tx.transaction(routingTx => transitionLineItemWorkflowState(routingTx, {
            organizationId: input.organizationId, lineItemId: line.id,
            toState: getInitialWorkflowState({ requiresDesign: line.requiresDesign, requiresPrepress: line.requiresPrepress, requiresProofApproval: line.requiresProofApproval }),
            actorUserId: input.actorUserId, metadata: { source: "redo_order_creation", sourceOrderId: sourceOrder.id },
          }));
        } catch (error: any) {
          const missingStation = error.statusCode === 409 && error.lineItemId === line.id && (error.stationKey || error.targetStationKey);
          if (!missingStation && !["PRODUCTION_CREDIT_HOLD", "PROOF_APPROVAL_REQUIRED"].includes(error.code)) throw error;
          const message = missingStation ? "Configure production station " + (error.stationKey || error.targetStationKey) + ". Then use Save & Route Jobs." : error.message + " Resolve the hold, then use Save & Route Jobs.";
          routingBlockers.push({ lineItemId: line.id, message });
          await tx.update(orderLineItems).set({ productionNotes: [line.productionNotes, "Action needed: " + message].filter(Boolean).join("\n") }).where(eq(orderLineItems.id, line.id));
        }
      }
    }
    const sourceNumber = sourceOrder.displayNumber || sourceOrder.orderNumber;
    const duplicateNumber = duplicated.displayNumber || duplicated.orderNumber;
    const auditMetadata = { sourceOrderId: sourceOrder.id, sourceOrderNumber: sourceNumber, reusedArtworkCount: reusableArtwork.length, ...(redo ? { rootOrderId: sourceOrder.redoRootOrderId ?? sourceOrder.id, routingBlockers, redoOrderId: duplicated.id, redoOrderNumber: duplicateNumber, lines: redo.lines.map(line => ({ sourceLineItemId: line.sourceLineItemId, redoLineItemId: newLineBySourceId.get(line.sourceLineItemId) ?? null, quantity: line.quantity, disposition: line.quantity > 0 ? "reproduce" : "reuse" })), reason: redo.reason, explanation: redo.explanation, promisedDate: redo.promisedDate, disposition: redo.disposition, pricing:commercial?.preview, actorUserId: input.actorUserId } : {}) };
    await tx.insert(auditLogs).values({
      organizationId: input.organizationId,
      userId: input.actorUserId,
      userName: input.actorName ?? null,
      actionType: "CREATE",
      entityType: "order",
      entityId: duplicated.id,
      entityName: duplicateNumber,
      description: `${redo ? "Created replacement for" : "Duplicated order"} ${sourceNumber} as ${duplicateNumber}.`,
      newValues: auditMetadata,
    });
    await tx.insert(orderAuditLog).values({
      orderId: duplicated.id,
      userId: input.actorUserId,
      userName: input.actorName ?? null,
      actionType: redo ? "redo_order_created" : "order_duplicated",
      fromStatus: null,
      toStatus: "new",
      note: `Duplicated from order ${sourceNumber}. Historical invoices, payments, production, fulfillment, proofs, and audit records were not copied.`,
      metadata: auditMetadata,
    });

    return redo ? repository.getOrderById(input.organizationId, duplicated.id) : duplicated;
  };
  return executor ? perform(executor) : withOperationalEventScope(() => db.transaction(perform));
}
