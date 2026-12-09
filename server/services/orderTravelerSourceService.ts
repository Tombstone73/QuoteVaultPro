import { customLineTitle } from "@shared/lineItemTitle";
import { readPickupTravelerStatus, loadSavedPickupTraveler } from "./pickupTravelerLifecycle";
import { and, eq, inArray } from "drizzle-orm";
import { db } from "../db";
import {
  customerContacts,
  customers,
  materials,
  orderLineItems,
  orders,
  products,
} from "@shared/schema";
import {
  collectLineItemProductionMaterialIds,
} from "../routes/flatStockNesting.shared";
import { resolveTravelerLineConfiguration } from "./orderTravelerLineConfiguration";
import { isCommerciallyRemovedLine } from "./lineItemBundles";
import type { OrderTravelerSource, PickupTravelerPrintContext } from "@shared/productionTicket";

/**
 * The single server-side projection used by both an authenticated browser and
 * a claimed local print job. Rendering remains in the existing Traveler page;
 * this only provides its canonical source data.
 */
export async function getOrderTravelerSource(
  organizationId: string,
  orderId: string,
  pickupPrintContext?: PickupTravelerPrintContext | null,
  executor: Pick<typeof db, 'select'> = db,
): Promise<OrderTravelerSource | null> {
  let handoffId = pickupPrintContext?.pickupHandoffId;
  if (pickupPrintContext?.reprintOf) {
    const original = await loadSavedPickupTraveler(executor, organizationId, orderId, pickupPrintContext.reprintOf);
    if (!original) return null;
    handoffId = original.pickupHandoffId;
  }
  const pickupStatus = handoffId ? await readPickupTravelerStatus(executor, organizationId, orderId, handoffId) : undefined;
  if (pickupPrintContext?.documentSnapshot) {
    if (pickupPrintContext.documentSnapshot.orderId !== orderId) return null;
    return { ...pickupPrintContext.documentSnapshot, pickupPrintContext, pickupStatus };
  }
  const orderRows = await executor
    .select({
      id: orders.id,
      orderNumber: orders.orderNumber,
      poNumber: orders.poNumber,
      jobLabel: orders.label,
      dueDate: orders.dueDate,
      deadlineJson: orders.deadlineJson,
      priority: orders.priority,
      contactId: orders.contactId,
      customerName: customers.companyName,
    })
    .from(orders)
    .leftJoin(customers, and(eq(orders.customerId, customers.id), eq(customers.organizationId, organizationId)))
    .where(and(eq(orders.organizationId, organizationId), eq(orders.id, orderId)))
    .limit(1);
  const order = orderRows[0];
  if (!order) return null;

  let contactName: string | null = null;
  if (order.contactId) {
    const [contact] = await executor
      .select({ firstName: customerContacts.firstName, lastName: customerContacts.lastName })
      .from(customerContacts)
      .where(and(eq(customerContacts.organizationId, organizationId), eq(customerContacts.id, order.contactId)))
      .limit(1);
    if (contact) contactName = `${contact.firstName ?? ""} ${contact.lastName ?? ""}`.trim() || null;
  }

  const lineItemRows = await executor
    .select({
      id: orderLineItems.id,
      status: orderLineItems.status,
      description: orderLineItems.description,
      quantity: orderLineItems.quantity,
      width: orderLineItems.width,
      height: orderLineItems.height,
      materialId: orderLineItems.materialId,
      productPrimaryMaterialId: products.primaryMaterialId,
      pbv2SnapshotJson: orderLineItems.pbv2SnapshotJson,
      materialUsageJson: orderLineItems.materialUsageJson,
      materialUsages: orderLineItems.materialUsages,
      specsJson: orderLineItems.specsJson,
      optionSelectionsJson: orderLineItems.optionSelectionsJson,
      selectedOptions: orderLineItems.selectedOptions,
      productionNotes: orderLineItems.productionNotes,
      sortOrder: orderLineItems.sortOrder,
      createdAt: orderLineItems.createdAt,
    })
    .from(orderLineItems)
    .leftJoin(products, and(eq(orderLineItems.productId, products.id), eq(products.organizationId, organizationId)))
    .where(eq(orderLineItems.orderId, orderId))
    .orderBy(orderLineItems.sortOrder, orderLineItems.createdAt);

  // Historical cancellations retain their Order line rows and production
  // evidence. A current traveler may only instruct work for active lines.
  const activeLineItemRows = lineItemRows.filter((lineItem) => !isCommerciallyRemovedLine(lineItem));
  if (activeLineItemRows.length === 0) return null;

  const materialIds = Array.from(new Set(activeLineItemRows.flatMap((lineItem) =>
    collectLineItemProductionMaterialIds({
      lineItem,
      productPrimaryMaterialId: lineItem.productPrimaryMaterialId ?? null,
    }),
  )));
  const materialNameById = new Map<string, string>();
  if (materialIds.length) {
    const materialRows = await executor
      .select({ id: materials.id, name: materials.name })
      .from(materials)
      .where(and(eq(materials.organizationId, organizationId), inArray(materials.id, materialIds)));
    for (const material of materialRows) materialNameById.set(material.id, material.name);
  }

  const requestedPickupQuantityByLine = pickupPrintContext
    ? new Map(pickupPrintContext.lineQuantities.map((item) => [item.orderLineItemId, item.quantity]))
    : null;
  const travelerLineItems = activeLineItemRows
    .filter((lineItem) => !requestedPickupQuantityByLine || requestedPickupQuantityByLine.has(lineItem.id))
    .map((lineItem) => {
      const configuration = resolveTravelerLineConfiguration(lineItem, materialNameById);
      return {
        orderLineItemId: lineItem.id,
        pickupProgress: pickupPrintContext?.progressSnapshot?.lines.find(item => item.orderLineItemId === lineItem.id) ?? null,
        description: customLineTitle(lineItem.specsJson) || lineItem.description || "",
        quantity: requestedPickupQuantityByLine?.get(lineItem.id) ?? (Number(lineItem.quantity) || 0),
        size: lineItem.width && lineItem.height ? `${lineItem.width} × ${lineItem.height}` : null,
        material: configuration.material,
        selectedOptions: configuration.selectedOptions,
        productionNotes: lineItem.productionNotes ?? null,
      };
    });

  return {
    pickupStatus,
    orderId: order.id,
    orderNumber: order.orderNumber,
    poNumber: order.poNumber ?? null,
    jobLabel: order.jobLabel ?? null,
    customerName: String(order.customerName || "—"),
    contactName,
    dueDate: order.dueDate ?? null,
    deadlineJson: order.deadlineJson,
    priority: order.priority ?? null,
    pickupPrintContext: pickupPrintContext ?? null,
    lineItems: travelerLineItems,
  };
}
