import { expect, jest, test } from '@jest/globals';
import type { AssistantConversationDetailRecord, AssistantMessageRecord } from '../services/assistant/assistantService';
import { displayedOrderGroup } from '../services/assistant/displayedOrderGroup';
import { mayReplayRegisteredReads } from '../services/assistant/historicalReadAuthority';

const scope = { organizationId: 'org', userId: 'actor' };
const now = Date.UTC(2026, 0, 1);
const freshness = new Date(now).toISOString();
const order = (n: string) => ({ orderNumber: n, orderId: `id-${n}` });
const orders = ['1001', '1002', '1003'].map(n => ({ ...order(n), privateNote: 'omit', total: 99 }));
const card = { kind: 'partial_result', title: 'Orders', toolStatus: 'succeeded', details: { orders }, freshness };
const message = (content: string, structuredCards: unknown[] = []): AssistantMessageRecord => ({ id: 'message', conversationId: 'chat', role: 'assistant', provider: 'operator_runtime', turnId: 'turn', content, structuredCards, createdAt: freshness });
const list = message('1. **Order #1003**\n2. **Order #1001**', [card]);
const chat = (messages: AssistantMessageRecord[]): AssistantConversationDetailRecord => ({ ...scope, messages, id: 'chat', title: 'Synthetic', status: 'active', createdAt: freshness, updatedAt: freshness, lastActivityAt: freshness });
const grants = ['assistant.internal_staff'];
const context = (...messages: AssistantMessageRecord[]) => displayedOrderGroup(chat(messages), scope, grants, now);

test('maps only displayed records in visible order, not tool page order or hidden details', () => {
  expect(context(list)).toEqual({ source: 'orders.search', capturedAt: freshness, records: [order('1003'), order('1001')] });
});
test('a selected detail and its audit do not overwrite the group; explicit redisplay can reorder it', () => {
  const detail = message('Detailed record', [{ kind: 'order_summary', sourceLinks: [{ entityType: 'order', entityId: 'id-1003' }] }]);
  const audit = message('Audit timeline', [{ kind: 'partial_result', sourceLinks: [] }]);
  expect(context(list, detail, audit)).toEqual(context(list));
  expect(context(list, detail, audit, message('| Order |\n| --- |\n| 1001 |\n| 1003 |'))?.records).toEqual([order('1001'), order('1003')]);
});
test.each(['See the cards.', '- #1001 and #1002\n- #1003', '- Order #1001\n- unknown\n- Order #1002', '- #9999\n- #1001\n- #1002', '- #1001\n- #1001'])('no inferred fallback for ambiguous newer answer: %s', content => {
  expect(context(list, message(content, [card]))).toBeUndefined();
});
test('clears on an explicit new order subject or unrelated business record', () => {
  expect(context(list, message('Another order', [{ kind: 'order_summary', sourceLinks: [{ entityType: 'order', entityId: 'outside' }] }]))).toBeUndefined();
  expect(context(list, message('Another subject', [{ kind: 'product_summary' }]))).toBeUndefined();
});
test('rechecks scope, role and freshness, and never trusts a user or foreign message', () => {
  for (const other of [{ ...scope, organizationId: 'other' }, { ...scope, userId: 'other' }]) expect(displayedOrderGroup(chat([list]), other, grants, now)).toBeUndefined();
  expect(displayedOrderGroup(chat([list]), scope, [], now)).toBeUndefined();
  expect(displayedOrderGroup(chat([list]), scope, ['internal_staff'], now)).toBeUndefined(); // policy ID is not a grant
  expect(displayedOrderGroup(chat([list]), scope, grants, now + 31 * 60000)).toBeUndefined();
  expect(context({ ...list, role: 'user' })).toBeUndefined();
  expect(context({ ...list, conversationId: 'other' })).toBeUndefined();
  expect(context(list, ...Array.from({ length: 12 }, () => message('Later')))).toBeUndefined();
});

test('two status headings do not interrupt the verified displayed order', () => {
  const grouped = { ...card, details: { orders: orders.map((row, index) => ({ ...row, status: index === 0 ? 'open' : 'in_production' })) } };
  expect(context(message('### In Production\n- #1003\n- #1002\n**Open:**\n- #1001', [grouped]))?.records).toEqual(['1003','1002','1001'].map(order));
});

test('multiple detail cards do not freeze old ordinals, and a subsequent single detail is not a new group', () => {
  const cards = ['1003','1001'].map(n => ({ kind: 'order_summary', sourceLinks: [{ entityType: 'order', entityId: order(n).orderId }] }));
  const reorder = message('- Order #1001: changed\n- Order #1003: changed', cards);
  expect(context(list, reorder, message('Order #1003\n- One detail\n- Another detail', [cards[0]]))?.records).toEqual(['1001','1003'].map(order));
  expect(context(list, message('Order #1003 and #1001 compare as follows', cards))).toBeUndefined();
});

test('retained pricing, finance-only fields, unclassified results and orphaned prose fail closed', () => {
  const title = (name: string) => name;
  expect(mayReplayRegisteredReads(chat([message('Lookup unavailable', [{ kind: 'tool_warning', title: 'Assistant result', toolStatus: 'failed', sourceLinks: [] }])]), null, grants, () => 'Assistant result')).toBe(true);
  const task = (semanticChanges: object) => ({ semanticChanges } as any);
  const reviewed = chat([message('Protected answer', [{ title: 'analytics.customer_balance', toolStatus: 'succeeded' }]), message('Derived answer')]);
  const snapshot = task({ recentCompletedOperatorTurn: { response: 'Derived answer' }, trustedReadObservations: [{ toolName: 'products.get_pricing', data: { rate: 100 } }] });
  expect(mayReplayRegisteredReads(reviewed, snapshot, ['assistant.internal_staff', 'finance.read'], title)).toBe(true);
  expect(mayReplayRegisteredReads(reviewed, null, grants, title)).toBe(false);
  expect(mayReplayRegisteredReads(chat([]), snapshot, grants, title)).toBe(false);
  expect(mayReplayRegisteredReads(chat([]), task({ recentOperatorOperations: ['analytics.invoice_activity'] }), grants, title)).toBe(false);
  expect(mayReplayRegisteredReads(chat([]), task({ recentCompletedOperatorTurn: {response: 'Missing source'} }), grants, title)).toBe(false);
  expect(mayReplayRegisteredReads(chat([message('Private', [{ title: 'unknown', toolStatus: 'succeeded' }])]), null, grants, title)).toBe(false);
  expect(mayReplayRegisteredReads(chat([message('Private', [{ title: 'orders.get_summary', details: { operational: {orderTotal: 42} } }])]), null, grants, title)).toBe(false);
});

test('a revoked order read cannot be replayed to the provider as text history or task state', async () => {
  jest.unstable_mockModule('../db', () => ({ db: {}, pool: {}, hasQuoteAttachmentPagesTable: () => false, hasPageCountStatusColumn: () => false }));
  jest.doMock('../db', () => ({ db: {} }));
  jest.doMock('../services/assistantAttachmentExtraction', () => ({}));
  jest.doMock('../services/assistant/fulfillmentOperationsService', () => ({}));
  const { AssistantService } = await import('../services/assistant/assistantService');
  const { assistantContextEnvelopeSchema } = await import('@shared/assistantContracts');
  const repo = { getConversation: jest.fn(async () => chat([list, message('This repeats a protected record from earlier.')])) };
  const provider = jest.fn(() => ({ decide: jest.fn(async () => ({ kind: 'complete', response: 'Unused.' })) }));
  const getActive = jest.fn<() => Promise<unknown>>();
  const service = new AssistantService(repo as any, { getCapabilities: async () => ({ enabled: true, toolsEnabled: true }) }, undefined, undefined, undefined, undefined, undefined, provider, { getActive } as any);
  const context = assistantContextEnvelopeSchema.parse({ contextVersion: 'v1', route: '/orders', pageTitle: 'Orders', selectedRecordIds: [], activeFilters: [], capturedAt: freshness, unsavedChanges: false });
  await expect(service.createTurn(scope, 'chat', { userId: scope.userId, email: null, ipAddress: null, userAgent: null, permissions: [] }, { message: 'Which one?', context })).rejects.toMatchObject({ code: 'ASSISTANT_ORDER_HISTORY_FORBIDDEN' });
  expect(provider).not.toHaveBeenCalled();
  expect(getActive).not.toHaveBeenCalled();
  repo.getConversation.mockResolvedValue(chat([message('Private balance', [{ title: 'Current invoice outstanding', toolStatus: 'succeeded' }]), message('An abbreviated balance answer.')]));
  getActive.mockResolvedValue({ semanticChanges: {}, workingSummary: 'Protected summary' });
  await expect(service.createTurn(scope, 'chat', { userId: scope.userId, email: null, ipAddress: null, userAgent: null, permissions: grants }, { message: 'Repeat it.', context })).rejects.toMatchObject({ code: 'ASSISTANT_READ_HISTORY_FORBIDDEN' });
  expect(provider).not.toHaveBeenCalled();
});
