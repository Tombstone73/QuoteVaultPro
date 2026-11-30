import type { AssistantConversationDetailRecord } from "./assistantService";
import { orderSearchReadDescriptor } from "./readToolDescriptors";
import { isAuthorizedForAssistantTool } from "./toolRegistry";

export type DisplayedOrderGroup = {
  source: "orders.search";
  capturedAt: string;
  records: Array<{ orderId: string; orderNumber: string }>;
};

const object = (v: unknown): Record<string, unknown> => v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : {};

// Match the identity cell at the start of each displayed row, never numbers
// inside dates, amounts, prose, hidden card details, or the user's prompt.
const normalizeHeading = (text: string) => text.trim().toLowerCase().replace(/[_-]/g, ' ');

function visibleRows(content: string, candidates: DisplayedOrderGroup['records'], statuses: Set<string>) {
  if (content.length > 16000) return null;
  const rows: DisplayedOrderGroup['records'] = [];
  for (const line of content.split('\n')) {
    const tokens = line.match(/[A-Za-z0-9_-]+/g) ?? [];
    const mentioned = candidates.filter(candidate => tokens.some(token => token === candidate.orderNumber));
    if (mentioned.length > 1) return null;
    const heading = line.trim().replace(/^#{1,6}\s+/, '').replace(/\*\*/g, '').replace(/:$/, '');
    if (!mentioned.length && statuses.has(normalizeHeading(heading))) continue;
    const match = /^\s*(?:[-*+]\s+|\d+[.)]\s+|\|\s*)?(?:\*\*)?(?:Order\s+)?#?([A-Za-z0-9_-]*\d[A-Za-z0-9_-]*)(?=$|[\s:*|,])/i.exec(line.trimEnd());
    if (!match) {
      // A partially understood list would shift every following ordinal.
      const trimmed = line.trim();
      if (/^\|\s*:?-+/.test(trimmed) || (!rows.length && /^\|\s*Order(?:\s+(?:number|#))?\s*\|/i.test(trimmed))) continue;
      if (mentioned.length || /^(?:[-*+]\s+|\d+[.)]\s+|\|)/.test(trimmed) || (rows.length && trimmed)) return null;
      continue;
    }
    const row = candidates.find(candidate => candidate.orderNumber === match[1]);
    if (!row || rows.includes(row)) return null;
    rows.push(row);
  }
  return rows;
}

export const mayReadOrderEvidence = (permissions: readonly string[]) => isAuthorizedForAssistantTool(orderSearchReadDescriptor.requiredPermission, { permissions });

export function containsOrderReadEvidence(conversation: AssistantConversationDetailRecord): boolean {
  return conversation.messages.some(message => message.role === 'assistant' && message.structuredCards?.some(value => {
    const card = object(value);
    return card.title === 'Orders' || card.kind === 'order_summary' || (Array.isArray(card.sourceLinks) && card.sourceLinks.some(link => object(link).entityType === 'order'));
  }));
}

export function displayedOrderGroup(conversation: AssistantConversationDetailRecord, scope: {organizationId: string; userId: string}, permissions: readonly string[], now = Date.now()): DisplayedOrderGroup | undefined {
  if (conversation.organizationId !== scope.organizationId || conversation.userId !== scope.userId || !mayReadOrderEvidence(permissions)) return;
  let group: DisplayedOrderGroup | undefined;
  const statuses = new Set<string>();
  for (const message of conversation.messages.slice(-12)) {
    if (message.conversationId !== conversation.id) return;
    if (message.role !== 'assistant') continue;
    if (message.provider !== 'operator_runtime') { group = undefined; continue; }
    const cards = (message.structuredCards ?? []).map(object);
    const searches = cards.filter(card => card.title === 'Orders'); // native orders.search presentation
    if (!searches.length) {
      if (!group) continue;
      const members = new Set(group.records.map(row => row.orderId));
      const links = cards.flatMap(card => Array.isArray(card.sourceLinks) ? card.sourceLinks.map(object) : []);
      if (links.some(link => link.entityType === 'order' && !members.has(String(link.entityId))) || cards.some(card => card.kind === 'permission_denied' || card.kind === 'product_summary' || card.kind === 'customer_summary')) {
        group = undefined;
      } else {
        const tokens = new Set(message.content.match(/[A-Za-z0-9_-]+/g) ?? []);
        // Expanding a single member is not a new list, even if the detail is multiline.
        if (group.records.filter(row => tokens.has(row.orderNumber)).length < 2) continue;
        const reordered = visibleRows(message.content, group.records, statuses);
        if (!reordered) group = undefined;
        else if (reordered.length >= 2) group = { ...group, records: reordered };
      }
      continue;
    }
    group = undefined; // Never fall back to an older search when the new one cannot be resolved.
    statuses.clear();
    const [card] = searches;
    if (searches.length !== 1 || card.kind !== 'partial_result' || card.toolStatus !== 'succeeded' || typeof card.freshness !== 'string') continue;
    const age = now - Date.parse(card.freshness);
    if (!Number.isFinite(age) || age < 0 || age > 30 * 60_000) continue;
    const raw = object(card.details).orders;
    if (!Array.isArray(raw) || raw.length > 20) continue;
    const candidates: DisplayedOrderGroup['records'] = [];
    for (const entry of raw) {
      const {orderNumber, orderId, status} = object(entry);
      if (typeof orderNumber !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(orderNumber) || typeof orderId !== 'string' || !/^[A-Za-z0-9:_-]{1,128}$/.test(orderId) || candidates.some(row => row.orderId === orderId || row.orderNumber === orderNumber)) break;
      candidates.push({orderId, orderNumber});
      if (typeof status === 'string' && status.length <= 80) statuses.add(normalizeHeading(status));
    }
    if (candidates.length !== raw.length) continue;
    const records = visibleRows(message.content, candidates, statuses);
    if (records && records.length >= 2) group = { source: 'orders.search', capturedAt: card.freshness, records };
  }
  return group;
}
