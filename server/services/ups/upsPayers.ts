import { and, eq, gt, inArray, ne } from "drizzle-orm";
import { auditLogs, invoices, orders, shipmentOrders, shipments, upsLabelPurchases, upsShipmentRateQuotes, upsTransportationPayers } from "@shared/schema";
import { effectiveOrderFulfillmentMethod } from "@shared/orderFulfillmentMethod";
import { isCanceledOrder } from "@shared/operationalState";
import { upsCountryCode } from "@shared/upsAddress";
import { upsTransportationPayerInputSchema, type UpsPayerEvidence, type UpsPayerView,
  type UpsTransportationPayer, type UpsTransportationPayerInput } from "@shared/upsTransportationPayer";
import { db } from "../../db";
import { decryptAiSecret, encryptAiSecret } from "../ai/aiSecretsEncryption";
import { FulfillmentHttpError } from "../fulfillment/types";
import { repackSourceSql } from "../fulfillment/shipmentRepackEvidence";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Reader = Pick<Tx, "select">;
type Order = typeof orders.$inferSelect;
const company: UpsTransportationPayer = { mode: "company" };
const conflict = () => new FulfillmentHttpError(409,
  "Choose a UPS payer for the combined shipment before getting rates.",
  "UPS_PAYER_CONFLICT");
const billingReview = () => new FulfillmentHttpError(409,
  "Review the existing shipping charge in Billing before changing who pays UPS transportation.",
  "SHIPPING_BILLING_REVIEW");
const activeLabels = ["REQUESTING", "UNCERTAIN", "MAPPING_REQUIRED", "PURCHASED", "VOID_REQUESTING", "VOID_UNCERTAIN"] as const;

export function parseUpsPayerInput(value: unknown): UpsTransportationPayerInput {
  const parsed = upsTransportationPayerInputSchema.safeParse(value);
  if (!parsed.success) throw new FulfillmentHttpError(400,
    parsed.error.issues[0]?.message === "Enter the postal code registered on the UPS account."
      ? "Enter the postal code registered on the UPS account." : "Check the UPS billing mode, account number, postal code, and country.",
    "UPS_PAYER_INVALID");
  return parsed.data;
}

function decode(value: string | null | undefined): UpsTransportationPayer {
  if (!value) return company;
  try {
    const input = upsTransportationPayerInputSchema.parse(JSON.parse(decryptAiSecret(value)));
    if (input.mode !== "company" && input.accountNumber) return { ...input, accountNumber: input.accountNumber };
  } catch { /* Return a safe error without provider or encryption data. */ }
  throw new FulfillmentHttpError(409, "Saved UPS payer credentials are unavailable. Ask an administrator to check carrier credential encryption.", "UPS_PAYER_UNAVAILABLE");
}

function encode(payer: UpsTransportationPayer) {
  if (payer.mode === "company") return null;
  try { return encryptAiSecret(JSON.stringify(payer)).encrypted; }
  catch { throw new FulfillmentHttpError(503, "UPS payer credentials could not be saved securely. Check carrier credential configuration.", "UPS_PAYER_UNAVAILABLE"); }
}

function resolveInput(input: UpsTransportationPayerInput, previous: UpsTransportationPayer): UpsTransportationPayer {
  if (input.mode === "company") return company;
  const account = input.accountNumber ?? (previous.mode !== "company" ? previous.accountNumber : null);
  if (!account) throw new FulfillmentHttpError(400, "Enter the UPS account number for this payer.", "UPS_PAYER_INVALID");
  return { mode: input.mode, accountNumber: account, postalCode: input.postalCode, country: input.country };
}

export function sameUpsPayer(a: UpsTransportationPayer, b: UpsTransportationPayer) {
  if (a.mode === "company" || b.mode === "company") return a.mode === b.mode;
  return a.mode === b.mode && a.accountNumber === b.accountNumber && a.postalCode === b.postalCode && a.country === b.country;
}

export function upsPayerEvidence(payer: UpsTransportationPayer): UpsPayerEvidence {
  return payer.mode === "company" ? { mode: payer.mode } : { mode: payer.mode, accountLast4: payer.accountNumber.slice(-4) };
}

function payerView(payer: UpsTransportationPayer): UpsPayerView {
  return payer.mode === "company" ? { mode: payer.mode } : {
    mode: payer.mode, accountLast4: payer.accountNumber.slice(-4), postalCode: payer.postalCode, country: payer.country,
  };
}

export function upsTransportationCharge(companyAccount: string, payer: UpsTransportationPayer = company, destinationCountry?: string | null) {
  if (payer.mode === "company") return { Type: "01", BillShipper: { AccountNumber: companyAccount } };
  if (payer.mode === "receiver") {
    if (destinationCountry && upsCountryCode(destinationCountry) !== payer.country) throw new FulfillmentHttpError(409,
      "Receiver billing requires a UPS account in the destination country. Check the receiver or choose third-party billing.", "UPS_RECEIVER_COUNTRY_MISMATCH");
    return { Type: "01", BillReceiver: { AccountNumber: payer.accountNumber, Address: { PostalCode: payer.postalCode } } };
  }
  return { Type: "01", BillThirdParty: { AccountNumber: payer.accountNumber,
    Address: { PostalCode: payer.postalCode, CountryCode: payer.country } } };
}

async function orderPayer(runner: Reader, organizationId: string, orderId: string) {
  const [record] = await runner.select({ value: upsTransportationPayers.encryptedPayer }).from(upsTransportationPayers).where(and(
    eq(upsTransportationPayers.organizationId, organizationId), eq(upsTransportationPayers.orderId, orderId))).limit(1);
  return decode(record?.value);
}

export async function getOrderUpsPayerView(organizationId: string, orderId: string) {
  const [order] = await db.select({ id: orders.id }).from(orders)
    .where(and(eq(orders.organizationId, organizationId), eq(orders.id, orderId))).limit(1);
  if (!order) throw new FulfillmentHttpError(404, "Order not found.", "NOT_FOUND");
  return payerView(await orderPayer(db, organizationId, orderId));
}

async function assertOwnershipReview(tx: Tx, organizationId: string, order: Pick<Order, "id" | "shippingCents">,
  previous: UpsTransportationPayer, next: UpsTransportationPayer) {
  if ((previous.mode === "company") === (next.mode === "company")) return;
  const { lockInvoiceOrderCreation } = await import("../../invoicesService");
  await lockInvoiceOrderCreation(tx, organizationId, order.id);
  const [billed] = await tx.select({ id: invoices.id }).from(invoices).where(and(eq(invoices.organizationId, organizationId),
    eq(invoices.orderId, order.id), ne(invoices.status, "void"), gt(invoices.shippingCents, 0))).limit(1);
  if (billed || order.shippingCents > 0) throw billingReview();
}

export async function writeOrderUpsPayer(tx: Tx, organizationId: string, order: Order,
  actorUserId: string, input: UpsTransportationPayerInput, creating = false) {
  const previous = await orderPayer(tx, organizationId, order.id);
  const next = resolveInput(input, previous);
  if (sameUpsPayer(previous, next)) return;
  if (isCanceledOrder(order) || (next.mode !== "company" && effectiveOrderFulfillmentMethod(order.shippingMethod) !== "ship"))
    throw new FulfillmentHttpError(409, "Customer UPS billing is available on active Shipping Orders.", "UPS_ORDER_INELIGIBLE");
  if (!creating) {
    const [active] = await tx.select({ id: upsLabelPurchases.id }).from(shipmentOrders)
      .innerJoin(upsLabelPurchases, and(eq(upsLabelPurchases.organizationId, organizationId),
        eq(upsLabelPurchases.shipmentId, shipmentOrders.shipmentId)))
      .where(and(eq(shipmentOrders.organizationId, organizationId), eq(shipmentOrders.orderId, order.id),
        inArray(upsLabelPurchases.status, [...activeLabels]))).limit(1);
    if (active) throw new FulfillmentHttpError(409, "A linked UPS label exists or is unresolved. Review its history before changing the payer.", "UPS_PURCHASE_EXISTS");
    await assertOwnershipReview(tx, organizationId, order, previous, next);
  }
  if (next.mode === "company") {
    await tx.delete(upsTransportationPayers).where(and(eq(upsTransportationPayers.organizationId, organizationId),
      eq(upsTransportationPayers.orderId, order.id)));
  } else {
    const encryptedPayer = encode(next);
    await tx.insert(upsTransportationPayers).values({ organizationId, orderId: order.id, encryptedPayer })
      .onConflictDoUpdate({ target: upsTransportationPayers.orderId, set: { encryptedPayer } });
  }
  if (!creating) {
    const linkedShipments = tx.select({ id: shipmentOrders.shipmentId }).from(shipmentOrders)
      .where(and(eq(shipmentOrders.organizationId, organizationId), eq(shipmentOrders.orderId, order.id)));
    const now = new Date();
    await tx.update(upsShipmentRateQuotes).set({ expiresAt: now }).where(and(
      eq(upsShipmentRateQuotes.organizationId, organizationId), inArray(upsShipmentRateQuotes.shipmentId, linkedShipments),
      gt(upsShipmentRateQuotes.expiresAt, now)));
  }
  await tx.insert(auditLogs).values({ organizationId, userId: actorUserId, actionType: "ups_payer_changed",
    entityType: "order", entityId: order.id, description: "Updated the Order UPS transportation payer.",
    oldValues: upsPayerEvidence(previous), newValues: upsPayerEvidence(next) });
}

async function linkedPayerOrders(runner: Reader, organizationId: string, shipmentId: string, lock = false) {
  const query = runner.select({ id: orders.id, shippingCents: orders.shippingCents })
    .from(shipmentOrders).innerJoin(orders, and(eq(orders.organizationId, organizationId), eq(orders.id, shipmentOrders.orderId)))
    .where(and(eq(shipmentOrders.organizationId, organizationId), eq(shipmentOrders.shipmentId, shipmentId))).orderBy(orders.id);
  return lock ? query.for("update", { of: orders }) : query;
}

async function shipmentOverride(runner: Reader, organizationId: string, shipmentId: string) {
  const visited = new Set<string>();
  // A replacement inherits the nearest explicit shipment override, including
  // an explicit company choice. Repeated repacks retain the original decision.
  let id: string | null = shipmentId;
  while (id) {
    if (visited.has(id)) throw new FulfillmentHttpError(409, "Review the replacement shipment history before selecting a UPS payer.", "UPS_PAYER_UNAVAILABLE");
    visited.add(id);
    const [row]: Array<{ payerShipmentId: string | null; value: string | null; sourceId: string | null }> = await runner.select({
      payerShipmentId: upsTransportationPayers.shipmentId, value: upsTransportationPayers.encryptedPayer, sourceId: repackSourceSql,
    }).from(shipments).leftJoin(upsTransportationPayers, and(eq(upsTransportationPayers.organizationId, organizationId),
      eq(upsTransportationPayers.shipmentId, shipments.id))).where(and(eq(shipments.organizationId, organizationId),
      eq(shipments.id, id))).limit(1);
    if (row?.payerShipmentId) return { value: row.value };
    id = row?.sourceId ?? null;
  }
  return undefined;
}

export async function readShipmentUpsPayer(runner: Reader, organizationId: string, shipmentId: string, orderIds?: string[]) {
  const override = await shipmentOverride(runner, organizationId, shipmentId);
  if (override) return decode(override.value);
  const ids = orderIds ?? (await linkedPayerOrders(runner, organizationId, shipmentId)).map(order => order.id);
  if (!ids.length) return company;
  const rows = await runner.select({ value: upsTransportationPayers.encryptedPayer })
    .from(upsTransportationPayers).where(and(eq(upsTransportationPayers.organizationId, organizationId), inArray(upsTransportationPayers.orderId, ids)));
  // An Order can authorize use of its account for itself. A combined draft
  // requires a shipment-level choice whenever a linked Order uses an external payer.
  if (ids.length > 1 && rows.length) throw conflict();
  return decode(rows[0]?.value);
}

export async function getShipmentUpsPayerView(organizationId: string, shipmentId: string): Promise<UpsPayerView> {
  const [shipment] = await db.select({ id: shipments.id }).from(shipments)
    .where(and(eq(shipments.organizationId, organizationId), eq(shipments.id, shipmentId))).limit(1);
  if (!shipment) throw new FulfillmentHttpError(404, "Shipment not found.", "NOT_FOUND");
  try { return payerView(await readShipmentUpsPayer(db, organizationId, shipmentId)); }
  catch (error) { if (error instanceof FulfillmentHttpError && error.code === "UPS_PAYER_CONFLICT") return { mode: "conflict" }; throw error; }
}

export async function saveShipmentUpsPayer(organizationId: string, shipmentId: string, actorUserId: string, input: UpsTransportationPayerInput, runner: Pick<typeof db,'transaction'> = db) {
  return runner.transaction(async tx => {
    const [row] = await tx.select({ status: shipments.status }).from(shipments)
      .where(and(eq(shipments.organizationId, organizationId), eq(shipments.id, shipmentId))).for("update").limit(1);
    if (!row) throw new FulfillmentHttpError(404, "Shipment not found.", "NOT_FOUND");
    if (row.status !== "DRAFT") throw new FulfillmentHttpError(409, "UPS payer changes require a saved DRAFT shipment.", "UPS_INVALID_SHIPMENT");
    const [active] = await tx.select({ id: upsLabelPurchases.id }).from(upsLabelPurchases).where(and(
      eq(upsLabelPurchases.organizationId, organizationId), eq(upsLabelPurchases.shipmentId, shipmentId),
      inArray(upsLabelPurchases.status, [...activeLabels]))).limit(1);
    if (active) throw new FulfillmentHttpError(409, "Review the purchased or unresolved label before changing the payer.", "UPS_PURCHASE_EXISTS");

    const links = await linkedPayerOrders(tx, organizationId, shipmentId, true);
    let previous: UpsTransportationPayer | null;
    try { previous = await readShipmentUpsPayer(tx, organizationId, shipmentId, links.map(order => order.id)); }
    catch (error) { if (!(error instanceof FulfillmentHttpError) || error.code !== "UPS_PAYER_CONFLICT") throw error; previous = null; }
    const next = resolveInput(input, previous ?? company);
    if (previous && sameUpsPayer(previous, next)) return payerView(next);
    for (const order of links) {
      await assertOwnershipReview(tx, organizationId, order, previous ?? await orderPayer(tx, organizationId, order.id), next);
    }
    const encryptedPayer = encode(next);
    await tx.insert(upsTransportationPayers).values({ organizationId, shipmentId, encryptedPayer })
      .onConflictDoUpdate({ target: upsTransportationPayers.shipmentId, set: { encryptedPayer } });
    const now = new Date();
    await tx.update(upsShipmentRateQuotes).set({ expiresAt: now }).where(and(
      eq(upsShipmentRateQuotes.organizationId, organizationId), eq(upsShipmentRateQuotes.shipmentId, shipmentId),
      gt(upsShipmentRateQuotes.expiresAt, now)));
    await tx.update(shipments).set({ updatedAt: now }).where(and(eq(shipments.organizationId, organizationId), eq(shipments.id, shipmentId)));
    await tx.insert(auditLogs).values({ organizationId, userId: actorUserId, actionType: "ups_payer_changed", entityType: "shipment",
      entityId: shipmentId, description: "Updated the shipment UPS transportation payer.",
      oldValues: previous ? upsPayerEvidence(previous) : { mode: "conflict" }, newValues: upsPayerEvidence(next) });
    return payerView(next);
  });
}
