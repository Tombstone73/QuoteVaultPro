import type { QueryClient } from "@tanstack/react-query";
import { mergeArtworkSideIntentIntoSpecs } from "@shared/artworkSideAssignment";
import { navigationStep } from "@/lib/orderNavigationTrace";
import { apiFetch } from "@/lib/queryClient";
import { OrderLineItemApiError, parseOrderLineItemApiError } from "./orderLineItemApiError";
import { orderDetailQueryKey, type OrderWithRelations } from "./orderReadModel";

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

export function retryLineEditorRead(queryClient: QueryClient, orderId: string, lineId: string) {
  return readEditedOrder(queryClient, orderId, true, lineId);
}

async function readEditedOrder(queryClient: QueryClient, orderId: string, compact: boolean, retryLineId?: string) {
  const key = orderDetailQueryKey(orderId);
  if (compact) await queryClient.cancelQueries({ queryKey: key, exact: true });
  const response = await apiFetch('/api/orders/' + orderId + (compact ? '?view=line-editor' : ''), { credentials: 'include', cache: 'no-store' });
  if (!response.ok) throw new Error('Order readback failed');
  const order: OrderWithRelations = await response.json();
  if (compact) {
    const previous = queryClient.getQueryData<OrderWithRelations>(key);
    const previousById = new Map(previous?.lineItems.map(line => [line.id, line]));
    if (retryLineId) {
      const line = order.lineItems.find(candidate => candidate.id === retryLineId);
      if (order.id !== orderId || !line || order.lineItems.some(candidate => {
        const cached = previousById.get(candidate.id);
        return cached && Date.parse(String(candidate.updatedAt)) < Date.parse(String(cached.updatedAt));
      })) throw new Error("Order refresh did not return the current saved version");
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
    queryClient.setQueryData(key, order);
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
  } catch {
    if (!editor) {
      throw new OrderLineItemApiError('The line was saved but its Order readback could not be confirmed. Refresh before retrying.', 'ROUTING_SAVE_UNCONFIRMED');
    }
    return { kind: "receipt", line: savedBeforeRefresh(queryClient, orderId, id, submitted, receipt) } as const;
  }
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

  const response = await apiFetch(`/api/order-line-items/${id}${editor ? "?view=line-editor" : ""}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    credentials: "include",
  });
  if (!response.ok) {
    throw await parseOrderLineItemApiError(response, "Failed to update line item");
  }
  const updatedLineItem = await response.json();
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
  return persisted;
}

// Commercial corrections send only the dedicated pricing payload.
export async function correctOrderLinePricing(
  queryClient: QueryClient,
  orderId: string,
  { id, data, editor = false }: CorrectOrderLinePricingInput,
) {
  const response = await apiFetch(`/api/order-line-items/${id}/commercial-pricing${editor ? "?view=line-editor" : ""}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(data),
    credentials: "include",
  });
  if (!response.ok) throw await parseOrderLineItemApiError(response, "Failed to correct line item pricing");
  const result = await response.json();
  if (!editor) return result;
  const readback = await readOrderAfterLineWrite(queryClient, orderId, id, data, result, editor);
  if (readback.kind === "receipt") return readback.line;
  const line = readback.order.lineItems.find(item => item.id === id);
  if (line) return line;
  throw new OrderLineItemApiError("The price was saved but readback could not be confirmed. Refresh before retrying.", "LINE_SAVE_UNCONFIRMED");
}
