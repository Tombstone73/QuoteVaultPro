import { assistantOrderSearchResultSchema, assistantOrderSummaryResultSchema, investigationGetResultSchema, investigationRelatedResultSchema, investigationSearchResultSchema } from "@shared/assistantContracts";
import { canonicalOrderNumberLookup } from "@shared/documentNumbering";
import { mayReadOrderEvidence } from "./displayedOrderGroup";
import type { AssistantOperatorTrustedContext } from "./operatorRuntime";

export const TARGET_BINDING_REJECTED = "target_binding_rejected";
type BoundTarget = { ok: true; arguments: Record<string, unknown> } | { ok: false; warning: string };
export type GatewayTargetBinding = (context: AssistantOperatorTrustedContext, args: Record<string, unknown>) => BoundTarget;

type OrderEvidence = { numbers: Set<string>; lines?: string[] };
function numberKey(value: string) {
  return canonicalOrderNumberLookup(value)?.databaseValue ?? value.trim().toLowerCase();
}

// Read only registered result DTOs in this turn. A link, matching customer
// name, bounded relationship list, or visible DOM row is not a whole order.
function orderEvidence(ctx: AssistantOperatorTrustedContext) {
  const orders = new Map<string, OrderEvidence>();
  const add = (id: string, ...numbers: (string | undefined)[]) => {
    const row: OrderEvidence = orders.get(id) ?? { numbers: new Set() };
    for (const number of numbers) if (number) row.numbers.add(numberKey(number));
    orders.set(id, row);
    return row;
  };
  if (!mayReadOrderEvidence(ctx.permissions)) return orders;
  for (const r of ctx.task?.displayedOrderGroup?.records ?? []) add(r.orderId, r.orderNumber);
  for (const obs of ctx.analysisObservations ?? []) {
    if (obs.status !== "succeeded" || obs.result?.status !== "succeeded") {
      // Failed reads do not carry trusted target arguments. No older order
      // snapshot can safely stand in for the read that just failed.
      if (obs.toolName === "orders.get_summary") orders.clear();
      continue;
    }
    const data = obs.result.data;
    if (obs.toolName === "orders.search") {
      const parsed = assistantOrderSearchResultSchema.safeParse(data);
      if (parsed.success) for (const r of parsed.data.orders) {
        const old = orders.get(r.orderId);
        if (old?.lines && typeof r.summary?.lineItemsCount === "number" && r.summary.lineItemsCount !== old.lines.length) old.lines = undefined;
        if (parsed.data.returnedOrders === parsed.data.totalMatchingOrders) add(r.orderId, r.orderNumber, r.canonicalOrderNumber, r.displayNumber);
      }
    } else if (obs.toolName === "orders.get_summary") {
      const parsed = assistantOrderSummaryResultSchema.safeParse(data);
      if (!parsed.success || parsed.data.order.entityType !== "order") { orders.clear(); continue; }
      const { order, canonicalOrderNumber, displayNumber, operational } = parsed.data;
      if (canonicalOrderNumber || displayNumber) orders.delete(order.recordId);
      const row = add(order.recordId, canonicalOrderNumber, displayNumber);
      const ids = operational?.lineItems.map(line => line.lineItemId);
      if (operational?.coverage?.lineItems !== "complete" || !ids?.every((id): id is string => !!id) || new Set(ids).size !== ids.length || !operational.lineItems.every((line, i) => line.sequence === i + 1)) { row.lines = undefined; continue; }
      row.lines = ids;
    } else if (obs.toolName === "investigation.search") {
      const parsed = investigationSearchResultSchema.safeParse(data);
      if (!parsed.success || parsed.data.resolution !== "resolved" || parsed.data.matches.length !== 1) continue;
      const [match] = parsed.data.matches;
      if (match.match === "exact" && match.resource.type === "order") add(match.resource.id, match.resource.canonicalOrderNumber, match.resource.displayNumber);
    } else if (obs.toolName === "investigation.get") {
      const parsed = investigationGetResultSchema.safeParse(data);
      if (!parsed.success) continue;
      const s = parsed.data.snapshot;
      if (s.type === "order" && s.resource.type === "order") add(s.resource.id, s.orderNumber, s.resource.canonicalOrderNumber, s.resource.displayNumber);
      if (s.type === "order_line" && s.resource.type === "order_line" && s.order.type === "order") add(s.order.id, s.order.canonicalOrderNumber, s.order.displayNumber);
    } else if (obs.toolName === "investigation.related") {
      const parsed = investigationRelatedResultSchema.safeParse(data);
      if (!parsed.success || parsed.data.truncated || parsed.data.root.type !== "order") continue;
      const root = parsed.data.root;
      add(root.id, root.canonicalOrderNumber, root.displayNumber);
    }
  }
  return orders;
}

export const hasGatewayOrderEvidence = (ctx: AssistantOperatorTrustedContext) => orderEvidence(ctx).size > 0;
function uniqueOrder(orders: Map<string, OrderEvidence>, number: string) {
  const matches = Array.from(orders).filter(([, row]) => row.numbers.has(numberKey(number)));
  return matches.length === 1 ? matches[0][0] : undefined;
}

// For operations that already have a typed order reference and line ordinal.
// This is target evidence only, never selection of an operation or write intent.
export function resolveVerifiedOrderLine(ctx: AssistantOperatorTrustedContext, orderNumber: string, lineNumber: number) {
  const orders = orderEvidence(ctx);
  const orderId = uniqueOrder(orders, orderNumber);
  const lineItemId = orderId && Number.isSafeInteger(lineNumber) && lineNumber > 0 ? orders.get(orderId)?.lines?.[lineNumber - 1] : undefined;
  return orderId && lineItemId ? { orderId, lineItemId } : undefined;
}
const reject = (warning: string): BoundTarget => ({ ok: false, warning });

export const bindOrderLineTarget: GatewayTargetBinding = (ctx, args) => {
  if (!mayReadOrderEvidence(ctx.permissions)) return reject("Order read permission is required. Nothing was submitted.");
  const orders = orderEvidence(ctx);
  const current = ctx.context.entityType === "order" && ctx.context.route === `/orders/${ctx.context.entityId}` ? ctx.context.entityId : undefined;
  const ordinals: number[] = [];
  let text = ctx.goal.replace(/\blines?\s+#?\d+(?:(?:\s*,\s*(?:and\s+)?|\s+and\s+)#?\d+)*\b/gi, selection => {
    ordinals.push(...Array.from(selection.matchAll(/\d+/g), m => Number(m[0])));
    return " ";
  });
  const references: (string | undefined)[] = [];
  text = text.replace(/\b(?:this|current|open) order\b|(?:\border\s+#?\s*|#|\b(?=ord[\s_-]*\d))((?:ord\s+)?[\w-]*\d[\w-]*)\b/gi, (_, number: string | undefined) => {
    if (!number) references.push(current ?? undefined);
    else {
      references.push(uniqueOrder(orders, number));
    }
    return " ";
  });
  const [orderId] = references;
  if (references.length !== 1 || !orderId || (args.orderId !== undefined && args.orderId !== orderId)) return reject("Verify one exact requested order using orders.get_summary or open the intended order. Nothing was submitted.");

  // Unsupported selection qualifiers must not silently become 'all'. This
  // grammar only recognizes whole-order scope or explicit visible ordinals;
  // the native adapter independently checks whether change intent was given.
  const wholeSelection = /\ball (?:the )?(?:line items|lines|items)\b/i;
  if (ordinals.length && wholeSelection.test(text)) return reject("Choose either explicit lines or the whole order. Nothing was submitted.");
  const remainder = text.replace(wholeSelection, " ").replace(/\bwhat would happen if\b|\bdo not schedule anything\b/gi, " ").replace(/\b(?:please|can|could|would|you|get|put|send|schedule|scheduled|were|route|start|move|review|inspect|check|for|into|in|to|on|of|the|production|intake|now)\b/gi, " ");
  if (!/^[\s.!?]*$/.test(remainder)) return reject("Clarify the intended order and line selection. Nothing was submitted.");
  const row = orders.get(orderId);
  const displayed = current === orderId ? ctx.context.displayedOrderLineIds : undefined;
  let expected: (string | undefined)[];
  if (ordinals.length) {
    expected = ordinals.map(n => (displayed ?? row?.lines)?.[n - 1]);
    if (row?.lines && !expected.every(id => !!id && row.lines!.includes(id))) return reject("The visible selection conflicts with the order read. Refresh the order before reviewing intake.");
  } else {
    if (!row?.lines?.length) return reject("Read orders.get_summary for complete line identities before reviewing the whole order. Nothing was submitted.");
    expected = row.lines;
  }
  const selected = args.lineItemIds;
  const exactSelection = selected === undefined ? expected.length === 1
    : Array.isArray(selected) && selected.length === expected.length && expected.every((id, i) => ordinals.length ? selected[i] === id : selected.includes(id));
  if (!exactSelection || expected.some(id => !id) || new Set(expected).size !== expected.length) return reject("Select exactly the requested lines. A whole-order review cannot silently omit lines. Nothing was submitted.");
  return { ok: true, arguments: { ...args, orderId, lineItemIds: selected ?? expected } };
};
