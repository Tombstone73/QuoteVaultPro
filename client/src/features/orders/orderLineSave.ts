import type { QueryClient } from "@tanstack/react-query";
import { mergeArtworkSideIntentIntoSpecs } from "@shared/artworkSideAssignment";
import { navigationStep } from "@/lib/orderNavigationTrace";
import { apiFetch } from "@/lib/queryClient";
import { OrderLineItemApiError, parseOrderLineItemApiError } from "./orderLineItemApiError";
import { orderDetailQueryKey, type OrderWithRelations } from "./orderReadModel";
import { isEarlierOrderRevision, publishSavedOrder, readOrderForSave, refreshOrderBillingViews, refreshOrderSaveQueries } from "./orderSaveCache";

export type SaveOrderLineInput = { id: string; data: any; editor?: boolean };

export type CorrectOrderLinePricingInput = {
  id: string;
  editor?: boolean;
  data: {
    expectedUpdatedAt?: string;
    priceOverrideMode: string | null;
    priceOverrideValueCents?: number | null;
    priceOverrideValuePercent?: number | null;
  };
};

// A successful line PATCH is a durable, versioned receipt. A transport failure
// on the following GET does not undo it. Never use this path for a mismatched
// receipt, a contradictory Order read or a rejected write.
function savedBeforeRefresh(queryClient: QueryClient, orderId: string, id: string, submitted: any, receipt: any) {
  if (receipt?.id !== id || receipt.orderId !== orderId || !Number.isFinite(Date.parse(receipt.updatedAt)) ||
      (submitted.expectedUpdatedAt && Date.parse(receipt.updatedAt) < Date.parse(submitted.expectedUpdatedAt)) ||
      (submitted.quantity !== undefined && Number(receipt.quantity) !== Number(submitted.quantity))) {
    throw new OrderLineItemApiError("Could not confirm the saved line. Refresh and review it.", "LINE_SAVE_UNCONFIRMED");
  }
  const key = orderDetailQueryKey(orderId);
  void queryClient.cancelQueries({ queryKey: key, exact: true });
  queryClient.setQueryData<OrderWithRelations>(key, previous => {
    if (!previous) return previous;
    return { ...previous, lineItems: previous.lineItems.map(line => {
      if (line.id !== id || (line.updatedAt && Date.parse(String(line.updatedAt)) > Date.parse(receipt.updatedAt))) return line;
      // Compact receipts omit editor notes and the large PBV2 snapshot.
      const specs = { ...(submitted.specsJson ?? line.specsJson) };
      if (submitted.description !== undefined) specs.notes = submitted.description;
      if (submitted.productionNotes !== undefined) specs.lineItemNotes = { ...specs.lineItemNotes, descLong: submitted.productionNotes };
      return { ...line, ...receipt,
        ...(submitted.description !== undefined && { description: submitted.description }),
        specsJson: submitted.useSameArtworkBothSides === undefined ? specs : mergeArtworkSideIntentIntoSpecs(specs, submitted.useSameArtworkBothSides),
        ...(line.productId !== receipt.productId || line.pbv2TreeVersionId !== receipt.pbv2TreeVersionId ? { pbv2SnapshotJson: null } : {}),
      };
    }) };
  });
  return { ...receipt, refreshFailed: true };
}

export async function retryLineEditorRead(queryClient: QueryClient, orderId: string, lineId: string) {
  const order = await readEditedOrder(queryClient, orderId, true);
  if (!order.lineItems.some(line => line.id === lineId)) throw new Error("The saved line is unavailable in the current Order.");
  publishSavedOrder(queryClient, orderId, order);
  return order;
}

async function readEditedOrder(queryClient: QueryClient, orderId: string, compact: boolean) {
  const key = orderDetailQueryKey(orderId);
  const order = await readOrderForSave(orderId, compact ? "line-editor" : undefined);
  if (compact) {
    const previous = queryClient.getQueryData<OrderWithRelations>(key);
    const previousById = new Map(previous?.lineItems.map(line => [line.id, line]));
    if (isEarlierOrderRevision(order.updatedAt, previous?.updatedAt)
      || order.lineItems.some(line => isEarlierOrderRevision(line.updatedAt, previousById.get(line.id)?.updatedAt))) {
      throw new OrderLineItemApiError("Order refresh did not return the current saved version. Review the Order before retrying.", "LINE_SAVE_UNCONFIRMED");
    }
    order.lineItems = order.lineItems.map(line => {
      const cached = previousById.get(line.id);
      if (!cached?.pbv2SnapshotJson || !line.pbv2SnapshotJson || cached.productId !== line.productId) return line;
      // A compact readback includes the latest pricing and selections but omits
      // the versioned tree. Reuse a cached tree only for its exact saved version.
      const snapshot = line.pbv2SnapshotJson as Record<string, unknown>;
      const cachedSnapshot = cached.pbv2SnapshotJson as Record<string, unknown>;
      const version = line.pbv2TreeVersionId ?? snapshot.treeVersionId;
      const cachedVersion = cached.pbv2TreeVersionId ?? cachedSnapshot.treeVersionId;
      if (version ? version !== cachedVersion : String(line.pricedAt) !== String(cached.pricedAt)) return line;
      return { ...line, pbv2SnapshotJson: { ...snapshot, treeJson: cachedSnapshot.treeJson } };
    });
  }
  return order;
}

async function readOrderAfterLineWrite(
  queryClient: QueryClient,
  orderId: string,
  id: string,
  submitted: SaveOrderLineInput["data"],
  receipt: any,
  editor: boolean,
) {
  if (editor) navigationStep("written");
  try {
    if (editor) navigationStep("reading");
    return { kind: "readback", order: await readEditedOrder(queryClient, orderId, editor) } as const;
  } catch (error) {
    // A contradictory read must never be treated as a transport failure.
    if (error instanceof OrderLineItemApiError) throw error;
    if (!editor) {
      throw new OrderLineItemApiError('The line was saved but its Order readback could not be confirmed. Refresh before retrying.', 'ROUTING_SAVE_UNCONFIRMED');
    }
    const line = savedBeforeRefresh(queryClient, orderId, id, submitted, receipt);
    void queryClient.invalidateQueries({ queryKey: orderDetailQueryKey(orderId), exact: true, refetchType: "none" });
    return { kind: "receipt", line } as const;
  }
}

async function writeOrderLine(queryClient: QueryClient, orderId: string, path: string, data: unknown, failure: string) {
  const response = await apiFetch(path, {
    method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data), credentials: "include",
  }).catch(() => null);
  if (response && !response.ok && response.status < 500) throw await parseOrderLineItemApiError(response, failure);
  // A write can commit before the response or a post-commit projection fails.
  // Reconcile the views, retain the draft, and let the existing version check
  // reject a stale retry. Never send a second write from this path.
  refreshOrderBillingViews(queryClient, orderId);
  const receipt = response?.ok ? await response.json().catch(() => null) : null;
  if (receipt) return receipt;
  refreshOrderSaveQueries(queryClient, { queryKey: orderDetailQueryKey(orderId), exact: true });
  throw new OrderLineItemApiError("Could not confirm the write. Check the saved line and current version before retrying.", "LINE_SAVE_UNCONFIRMED");
}

export async function saveOrderLine(
  queryClient: QueryClient,
  orderId: string,
  { id, data, editor = false }: SaveOrderLineInput,
) {
  const coerceOptionalNumber = (value: unknown) => {
    if (value === null) return null;
    if (value === undefined || value === "") return undefined;
    return Number(value);
  };
  // Ensure numeric values are sent as numbers, not strings
  const payload = {
    ...data,
    unitPrice: coerceOptionalNumber(data.unitPrice),
    totalPrice: coerceOptionalNumber(data.totalPrice),
    quantity: coerceOptionalNumber(data.quantity),
    width: coerceOptionalNumber(data.width),
    height: coerceOptionalNumber(data.height),
    sqft: coerceOptionalNumber(data.sqft),
  };

  const updatedLineItem = await writeOrderLine(queryClient, orderId,
    `/api/order-line-items/${id}${editor ? "?view=line-editor" : ""}`, payload, "Failed to update line item");
  const fields = ['requiresDesign', 'requiresPrepress', 'requiresProofApproval'] as const;
  const requested = fields.filter(field => typeof data[field] === 'boolean');
  const productSave = data.productId !== undefined;
  if (!editor && !requested.length && !productSave) return updatedLineItem;
  const labels = { requiresDesign: 'Design', requiresPrepress: 'Prepress', requiresProofApproval: 'Proof approval' };
  const failed = (line: any) => requested.filter(field => line?.[field] !== data[field]);
  const productMismatch = (line: any) => productSave && (
    String(line?.productId ?? '') !== String(data.productId) ||
    (data.quantity !== undefined && Number(line?.quantity) !== Number(data.quantity)) ||
    (data.priceOverrideMode === 'override_total_after_margin' &&
      (Math.round(Number(line?.totalPrice) * 100) !== data.priceOverrideValueCents ||
        Number(line?.overridePriceCents) !== data.priceOverrideValueCents))
  );
  const responseMismatch = failed(updatedLineItem);
  if (responseMismatch.length) throw new OrderLineItemApiError('Saved line did not confirm: ' + responseMismatch.map(field => labels[field]).join(', ') + '. Refresh and review the line.', 'ROUTING_SAVE_UNCONFIRMED');
  if (productMismatch(updatedLineItem)) throw new OrderLineItemApiError('Saved line did not confirm the selected product, quantity, or exact total. Review the line before retrying.', 'LINE_SAVE_UNCONFIRMED');
  const result = await readOrderAfterLineWrite(queryClient, orderId, id, payload, updatedLineItem, editor);
  if (result.kind === "receipt") return result.line;
  const { order } = result;
  const persisted = Array.isArray(order?.lineItems) ? order.lineItems.find(line => String(line.id) === id) : undefined;
  const mismatched = failed(persisted);
  if (!persisted || mismatched.length) throw new OrderLineItemApiError('Saved line did not confirm: ' + (mismatched.length ? mismatched : requested).map(field => labels[field]).join(', ') + '. Refresh and review the line.', 'ROUTING_SAVE_UNCONFIRMED');
  const confirmedLine = persisted as typeof persisted & {
    optionSelectionsJson?: { selected?: Record<string, unknown> } | null;
  };
  if (productMismatch(persisted) || (productSave && (
    String(persisted.pbv2TreeVersionId ?? '') !== String(updatedLineItem.pbv2TreeVersionId ?? '') ||
    JSON.stringify(confirmedLine.optionSelectionsJson?.selected ?? {}) !== JSON.stringify(updatedLineItem.optionSelectionsJson?.selected ?? {})
  ))) throw new OrderLineItemApiError('The selected product, quantity, options, or exact total could not be confirmed in the saved Order. Refresh and review the line.', 'LINE_SAVE_UNCONFIRMED');
  const workflow = updatedLineItem.prepressReturnWorkflow ?? updatedLineItem.withdrawalWorkflow;
  if (workflow && (persisted.workflowState !== workflow.toState
    || persisted.activeOwnerJobId !== workflow.activeOwnerJobId
    || persisted.activeOwnerStationKey !== workflow.activeOwnerStationKey
    || persisted.activeOwnerStepKey !== workflow.activeOwnerStepKey)) {
    throw new OrderLineItemApiError('The requirement was saved but its workflow ownership could not be confirmed. Refresh and review the line.', 'ROUTING_SAVE_UNCONFIRMED');
  }
  if (isEarlierOrderRevision(persisted.updatedAt, updatedLineItem.updatedAt)) {
    throw new OrderLineItemApiError("Order readback was older than the saved line. Refresh and review it.", "LINE_SAVE_UNCONFIRMED");
  }
  if (editor) publishSavedOrder(queryClient, orderId, order);
  return persisted;
}

// Commercial corrections send only the dedicated pricing payload.
export async function correctOrderLinePricing(
  queryClient: QueryClient,
  orderId: string,
  { id, data, editor = false }: CorrectOrderLinePricingInput,
) {
  const result = await writeOrderLine(queryClient, orderId,
    `/api/order-line-items/${id}/commercial-pricing${editor ? "?view=line-editor" : ""}`, data, "Failed to correct line item pricing");
  if (!editor) return result;
  const readback = await readOrderAfterLineWrite(queryClient, orderId, id, data, result, editor);
  if (readback.kind === "receipt") return readback.line;
  const line = readback.order.lineItems.find(item => item.id === id);
  if (line && !isEarlierOrderRevision(line.updatedAt, result.updatedAt)) {
    publishSavedOrder(queryClient, orderId, readback.order);
    return line;
  }
  throw new OrderLineItemApiError("The price was saved but readback could not be confirmed. Refresh before retrying.", "LINE_SAVE_UNCONFIRMED");
}
