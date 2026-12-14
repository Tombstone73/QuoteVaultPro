import { createHash, randomUUID } from "node:crypto";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import {
  auditLogs, customerContacts, customers, fileRecords, lineItemArtwork, orderAttachments,
  orderLineItems, orders, organizations, products, productVariants, quotes,
} from "@shared/schema";
import { isCommerciallyRemovedLine } from "./lineItemBundles";
import { StaffOperationError, type StaffOperationActor, type StaffOperationTransaction } from "../operations";
import { linkCanonicalQuoteArtwork } from "../operations/quoteArtwork";
import { getPersistedBaseCalculatedTotalCents, resolvePersistedLineItemPricing } from "../lib/lineItemPricingPersistence";
import { hydrateLineItemEditPricingState } from "@shared/lineItemPriceOverrides";
import { calculateQuoteAggregateTotals } from "../routes/helpers/quoteTotals.helpers";
import { canonicalQuoteOperations } from "./quotes/canonicalQuoteOperations";
import { artworkForCopy, loadOrderCopySource } from "./orderDuplicationService";
import { loadDuplicatePrinterChoices } from "./orderLinePrinterService";
import type { OrderQuoteCopyContext, QuotesRepository } from "../storage/quotes.repo";

type QuotePayload = Parameters<QuotesRepository["createQuote"]>[1];
type OrderLine = typeof orderLineItems.$inferSelect;
type Input = { orderId: string; idempotencyKey: string };
type QuoteSide = "front" | "back" | "both" | "na";
type ArtworkInstruction = {
  lineId: string;
  fileId: string;
  description: string | null;
  side: QuoteSide;
  productionRole: "artwork" | "reference";
  productionQuantity: number | null;
  productionGroupId: string | null;
};

export function canDuplicateOrderAsQuote(actor: StaffOperationActor) {
  return actor.permissions.includes("assistant.quotes.create_draft");
}

function cents(value: string | number) {
  return Math.round(Number(value) * 100);
}

function lineError(line: OrderLine, number: number, reason: string): never {
  throw new StaffOperationError(422, `Line ${number} (${line.description || "untitled"}): ${reason}`);
}

async function readQuoteArtwork(tx: StaffOperationTransaction, organizationId: string, orderId: string, lines: OrderLine[]) {
  const ids = lines.map(line => line.id);
  const { reusableArtwork } = await artworkForCopy(tx, organizationId, orderId, ids);
  const knownArtwork = await tx.select({ lineId: lineItemArtwork.lineItemId, fileId: lineItemArtwork.fileRecordId })
    .from(lineItemArtwork).where(and(eq(lineItemArtwork.organizationId, organizationId), eq(lineItemArtwork.orderId, orderId),
      inArray(lineItemArtwork.lineItemId, ids)));
  const attachments = await tx.select().from(orderAttachments).where(and(eq(orderAttachments.orderId, orderId),
    inArray(orderAttachments.orderLineItemId, ids), inArray(orderAttachments.role, ["artwork", "reference"])))
    .orderBy(asc(orderAttachments.createdAt), asc(orderAttachments.id)).for("update");

  const artKey = (lineId: string, fileId: string) => JSON.stringify([lineId, fileId]);
  const knownKeys = new Set(knownArtwork.map(row => artKey(row.lineId, row.fileId)));
  const mirrors = new Map<string, typeof attachments>();
  for (const attachment of attachments) {
    if (!attachment.orderLineItemId || !attachment.fileRecordId || attachment.role !== "artwork") continue;
    const key = artKey(attachment.orderLineItemId, attachment.fileRecordId);
    const matches = mirrors.get(key) ?? [];
    matches.push(attachment);
    mirrors.set(key, matches);
  }

  const instructions: ArtworkInstruction[] = [];
  for (const original of reusableArtwork) {
    const candidates = mirrors.get(artKey(original.lineItemId, original.fileRecordId)) ?? [];
    const mirror = candidates.find(row => row.side === original.side) ?? candidates[0];
    const side = original.side === "front" || original.side === "back" || original.side === "both"
      ? original.side : mirror?.side ?? "na";
    instructions.push({
      lineId: original.lineItemId, fileId: original.fileRecordId, side, description: mirror?.description ?? null,
      productionRole: "artwork", productionQuantity: original.allocationQuantity ?? mirror?.productionQuantity ?? null,
      productionGroupId: original.allocationGroupId ?? mirror?.productionGroupId ?? null,
    });
  }

  for (const attachment of attachments) {
    const lineId = attachment.orderLineItemId!;
    const reference = attachment.role === "reference";
    if (!reference && attachment.fileRecordId && knownKeys.has(artKey(lineId, attachment.fileRecordId))) continue;
    if (!attachment.fileRecordId) {
      const index = lines.findIndex(line => line.id === lineId);
      lineError(lines[index], index + 1, `the original for "${attachment.fileName}" has no verified storage link.`);
    }
    instructions.push({
      lineId, fileId: attachment.fileRecordId, side: reference ? "na" : attachment.side ?? "na", description: attachment.description,
      productionRole: reference ? "reference" : "artwork", productionQuantity: reference ? null : attachment.productionQuantity,
      productionGroupId: reference ? null : attachment.productionGroupId,
    });
  }

  if (!instructions.length) return [];
  const originals = await tx.select().from(fileRecords)
    .where(and(eq(fileRecords.organizationId, organizationId), inArray(fileRecords.id, instructions.map(row => row.fileId))));
  const byId = new Map(originals.map(file => [file.id, file]));
  const deduped = new Map(instructions.map(row => [
    JSON.stringify([row.lineId, row.fileId, row.productionRole, row.side, row.productionGroupId]), row,
  ]));
  return Array.from(deduped.values()).map(row => {
    const file = byId.get(row.fileId);
    if (!file || file.lifecycleState === "deleted" || file.lifecycleState === "upload_pending") {
      const index = lines.findIndex(line => line.id === row.lineId);
      lineError(lines[index], index + 1, "a linked artwork original is unavailable in this organization.");
    }
    return { ...row, file };
  });
}

export async function prepareOrderQuoteCopy(tx: StaffOperationTransaction, actor: StaffOperationActor, orderId: string) {
  const { organizationId, userId } = actor;
  const { sourceOrder: order, allSourceLines } = await loadOrderCopySource(tx, { organizationId, sourceOrderId: orderId });
  const lines = allSourceLines.filter(line => !isCommerciallyRemovedLine(line));
  if (!lines.length) throw new StaffOperationError(422, "This order has no current commercial lines to quote.");

  const [catalog, variants, [org], buyers, contacts] = await Promise.all([
    tx.select().from(products).where(and(eq(products.organizationId, organizationId), inArray(products.id, lines.map(line => line.productId)))),
    tx.select().from(productVariants).innerJoin(products, and(eq(productVariants.productId, products.id), eq(products.organizationId, organizationId)))
      .where(inArray(productVariants.id, lines.flatMap(line => line.productVariantId ? [line.productVariantId] : []))),
    tx.select({ taxEnabled: organizations.taxEnabled }).from(organizations).where(eq(organizations.id, organizationId)),
    order.customerId ? tx.select({ id: customers.id, name: customers.companyName }).from(customers)
      .where(and(eq(customers.organizationId, organizationId), eq(customers.id, order.customerId))) : [],
    order.contactId ? tx.select({ id: customerContacts.id }).from(customerContacts)
      .where(and(eq(customerContacts.organizationId, organizationId), eq(customerContacts.id, order.contactId))) : [],
  ]);
  if ((order.customerId && !buyers.length) || (order.contactId && !contacts.length) || (!order.customerId && !order.contactId)) {
    throw new StaffOperationError(422, "The order's customer or contact is unavailable. Verify the buyer before copying the order.");
  }

  const [printers, artwork] = await Promise.all([
    loadDuplicatePrinterChoices(tx, organizationId, orderId, lines),
    readQuoteArtwork(tx, organizationId, orderId, lines),
  ]);
  const productsById = new Map(catalog.map(product => [product.id, product]));
  const variantsById = new Map(variants.map(row => [row.product_variants.id, row.product_variants]));
  const draftIds = new Map(lines.map(line => [line.id, randomUUID()]));
  const orderCopy: OrderQuoteCopyContext = { sourceOrderId: orderId, lines: [] };
  const lineItems: QuotePayload["lineItems"] = lines.map((line, index) => {
    const number = index + 1;
    const product = productsById.get(line.productId);
    if (!product) lineError(line, number, "the saved product is unavailable in this organization.");
    const variant = line.productVariantId ? variantsById.get(line.productVariantId) : null;
    if (line.productVariantId && variant?.productId !== product.id) lineError(line, number, "the saved variant is no longer available for this product.");
    if (line.parentLineItemId && !draftIds.has(line.parentLineItemId)) lineError(line, number, "the bundle's parent is unavailable.");
    const width = Number(line.width ?? 0), height = Number(line.height ?? 0);
    const price = cents(line.totalPrice);
    if (![width, height, price].every(value => Number.isFinite(value) && value >= 0) || !Number.isSafeInteger(line.quantity) || line.quantity < 1) {
      lineError(line, number, "the saved size, quantity, or selling price cannot be represented in a quote.");
    }
    const {
      artworkSideAssignment: _previousArtwork, staffReviewedDraft: _intake, redoAssembly: _redo,
      prepressProductionDestination: _prepress, ...specsJson
    } = line.specsJson ?? {};
    const base = getPersistedBaseCalculatedTotalCents(line);
    const pricing = resolvePersistedLineItemPricing({
      baseCalculatedTotalCents: base, quantity: line.quantity, specsJson,
      legacyOverridePriceCents: line.overridePriceCents,
    });
    const item: QuotePayload["lineItems"][number] = {
      productId: line.productId, productName: product.name, productType: line.productType,
      variantId: line.productVariantId, variantName: variant?.name ?? null,
      description: line.description, quantity: line.quantity, width, height, displayOrder: index,
      specsJson, optionSelectionsJson: line.optionSelectionsJson, selectedOptions: line.selectedOptions ?? [],
      pbv2TreeVersionId: line.pbv2TreeVersionId, pbv2SnapshotJson: line.pbv2SnapshotJson ?? {},
      pricedAt: line.pricedAt ?? undefined, linePrice: price / 100,
      priceBreakdown: { basePrice: base / 100, optionsPrice: 0, total: price / 100, formula: "Saved order price" },
      overridePriceCents: line.overridePriceCents, overrideReason: line.overrideReason,
      materialUsages: line.materialUsages, requiresDesign: line.requiresDesign, requiresPrepress: line.requiresPrepress,
      isTaxableSnapshot: line.isTaxableSnapshot ?? true, taxAmount: line.taxAmount,
    };
    if (pricing.effectiveTotalCents !== price || hydrateLineItemEditPricingState(item).effectiveTotalCents !== price) {
      lineError(line, number, "the saved price and override cannot be reproduced. Review the original line's pricing.");
    }
    orderCopy.lines.push({
      id: draftIds.get(line.id), parentLineItemId: line.parentLineItemId ? draftIds.get(line.parentLineItemId) : null,
      lineItemRole: line.lineItemRole, childDisplayMode: line.childDisplayMode, parentPriceMode: line.parentPriceMode,
      childCalculatedTotalCents: line.childCalculatedTotalCents, plannedPrinter: printers.get(line.id) ?? null,
    });
    return item;
  });

  const taxRate = Number(order.taxRate ?? 0);
  const discountAmount = Number(order.discount);
  const sourceTax = cents(order.taxAmount ?? order.tax ?? "0");
  if (!Number.isFinite(taxRate) || taxRate < 0 || taxRate > 1 || (sourceTax > 0 && (!taxRate || org?.taxEnabled === false))) {
    throw new StaffOperationError(422, "The order's saved tax cannot be represented by the current quote tax settings.");
  }
  if (!Number.isFinite(discountAmount) || discountAmount < 0 || !Number.isSafeInteger(order.shippingCents) || order.shippingCents < 0) {
    throw new StaffOperationError(422, "The order's saved discount or shipping charge cannot be represented in a quote.");
  }
  if (order.shippingMethod && !["pickup", "ship", "deliver"].includes(order.shippingMethod)) {
    throw new StaffOperationError(422, "The order's fulfillment method is unavailable on quotes. Review shipping before copying.");
  }
  const totals = calculateQuoteAggregateTotals({ lineItems: lineItems.map((line, index) => ({ ...line, ...orderCopy.lines[index] })),
    taxRate, discountAmount, shippingCents: order.shippingCents });
  if (cents(totals.subtotal) !== cents(order.subtotal)) {
    throw new StaffOperationError(422, "The current lines do not reproduce the saved order subtotal. Review the original bundle prices or adjustments before copying.");
  }
  if (cents(totals.taxAmount) !== sourceTax || cents(totals.totalPrice) !== cents(order.total)) {
    throw new StaffOperationError(422, `The saved order total is ${Number(order.total).toFixed(2)}. Quote rules produce ${totals.totalPrice.toFixed(2)} with the same prices, discount and shipping. Review the order's tax or adjustments before copying.`);
  }

  const payload: QuotePayload = {
    userId, customerId: order.customerId, contactId: order.contactId, customerName: buyers[0]?.name,
    label: order.label, source: "internal", visibleInCustomerPortal: false, taxRate, discountAmount,
    shippingMethod: order.shippingMethod, shippingMode: order.shippingMode, shippingCents: order.shippingCents,
    billToName: order.billToName, billToCompany: order.billToCompany, billToAddress1: order.billToAddress1,
    billToAddress2: order.billToAddress2, billToCity: order.billToCity, billToState: order.billToState,
    billToPostalCode: order.billToPostalCode, billToCountry: order.billToCountry, billToPhone: order.billToPhone, billToEmail: order.billToEmail,
    shipToName: order.shipToName, shipToCompany: order.shipToCompany, shipToAddress1: order.shipToAddress1,
    shipToAddress2: order.shipToAddress2, shipToCity: order.shipToCity, shipToState: order.shipToState,
    shipToPostalCode: order.shipToPostalCode, shipToCountry: order.shipToCountry, shipToPhone: order.shipToPhone, shipToEmail: order.shipToEmail,
    carrier: order.carrier, shippingInstructions: order.shippingInstructions, lineItems,
  };
  return { order, payload, orderCopy, draftIds, artwork, totals, sourceLineIds: lines.map(line => line.id) };
}

export async function duplicateOrderAsQuote(tx: StaffOperationTransaction, actor: StaffOperationActor, input: Input) {
  const { organizationId, userId } = actor;
  const requestHash = createHash("sha256").update(JSON.stringify([input.orderId, input.idempotencyKey])).digest("hex");
  const lock = JSON.stringify(["orders.duplicate_as_quote", organizationId, userId, requestHash]);
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${lock}, 0))`);
  const [previous] = await tx.select({ quoteId: auditLogs.entityId }).from(auditLogs)
    .where(and(eq(auditLogs.organizationId, organizationId), eq(auditLogs.userId, userId), eq(auditLogs.entityType, "quote"),
      eq(auditLogs.actionType, "CREATE"), sql`${auditLogs.newValues}->>'orderQuoteCopyRequest' = ${requestHash}`))
    .limit(1);
  if (previous) {
    if (!previous.quoteId) throw new StaffOperationError(409, "The quote created by this request was removed.");
    const [quote] = await tx.select({ id: quotes.id, quoteNumber: quotes.displayNumber }).from(quotes)
      .where(and(eq(quotes.organizationId, organizationId), eq(quotes.id, previous.quoteId)));
    if (!quote) throw new StaffOperationError(409, "The quote created by this request was removed.");
    return { ...quote, replayed: true };
  }

  const { order, payload, orderCopy, draftIds, artwork, totals } = await prepareOrderQuoteCopy(tx, actor, input.orderId);
  const orderNumber = order.displayNumber || order.orderNumber;
  const quote = await canonicalQuoteOperations.createDraft({
    organizationId, actorUserId: userId, payload, orderCopy, transaction: tx,
    auditDescription: `Created a draft from order ${orderNumber}.`,
    auditMetadata: { sourceOrderId: order.id, sourceOrderNumber: orderNumber, orderQuoteCopyRequest: requestHash },
  });
  if (quote.customerId !== order.customerId || quote.contactId !== order.contactId || cents(quote.totalPrice) !== cents(totals.totalPrice)) {
    throw new StaffOperationError(422, "The draft could not retain the order's buyer and prices. Review the original order before copying.");
  }
  for (const item of artwork) {
    const { file } = item;
    await linkCanonicalQuoteArtwork(tx, {
      organizationId, quoteId: quote.id, lineItemId: draftIds.get(item.lineId)!, userId, userName: actor.email, description: item.description,
      copyInstruction: { side: item.side, productionRole: item.productionRole,
        productionQuantity: item.productionQuantity, productionGroupId: item.productionGroupId },
    }, file.id, { originalFilename: file.originalFilename, mimeType: file.mimeType, sizeBytes: file.sizeBytes,
      checksum: file.checksum, storedFilename: null, extension: null, bucket: null });
  }
  return { id: quote.id, quoteNumber: quote.displayNumber, replayed: false };
}
