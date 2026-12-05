import { expect, jest, test } from '@jest/globals';
import { assistantToolRegistry } from '../services/assistant/toolRegistry';
import type { AssistantOperatorTrustedContext } from '../services/assistant/operatorRuntime';

jest.unstable_mockModule('../db', () => ({ db: {}, pool: {}, hasQuoteAttachmentPagesTable: () => false, hasPageCountStatusColumn: () => false }));
const { createCleanCapabilityGateway } = await import('../services/assistant/cleanCapabilityGateway');
const context = { permissions: ['assistant.internal_staff', 'catalog.read', 'finance.read', 'assistant.quotes.update_draft'], scope: { organizationId: 'one', userId: 'staff' }, actor: { userId: 'staff', email: null }, context: { route: '/quotes' }, goal: 'inspect', conversationId: 'conv', correlationId: 'turn' } as AssistantOperatorTrustedContext;

test.each(['application.discover','application.inspect','application.dispatch'])('%s refuses mismatched authenticated actor and conversation owner', async toolName => {
  const gateway = createCleanCapabilityGateway({vision:false});
  const observation = await gateway.execute({toolName, context:{...context,actor:{...context.actor,userId:'other'}}, arguments:toolName==='application.discover'?{}:{operation:'quotes.search',...(toolName==='application.dispatch'?{arguments:{}}:{})}});
  expect(observation).toMatchObject({status:'permission_denied'});
  expect(observation.result).toBeUndefined();
});

test('registered reads are all discoverable and inspectable without executing a read', async () => {
  const gateway = createCleanCapabilityGateway({ vision: false });
  expect(gateway.catalog().map(t => t.name)).toEqual(['application.discover', 'application.inspect', 'application.dispatch']);
  const names = new Set<string>();
  let offset: number | null = 0;
  do {
    const page = await gateway.execute({ toolName: 'application.discover', arguments: { offset, limit: 8 }, context });
    const data = page.result!.data as { operations: { name: string }[]; nextOffset: number | null };
    for (const operation of data.operations) { names.add(operation.name); expect(operation).not.toHaveProperty('inputSchema'); }
    offset = data.nextOffset;
  } while (offset !== null);
  for (const name of Array.from(assistantToolRegistry.keys())) {
    if (name === 'search.global' || name.startsWith('investigation.')) {
      expect(names.has(name)).toBe(false); // No native search routes mounted in this fixture.
      const denied = await gateway.execute({ toolName: 'application.dispatch', arguments: { operation: name, arguments: {} }, context });
      expect(denied.status).toBe('rejected');
      continue;
    }
    expect(names.has(name)).toBe(true);
    const inspected = await gateway.execute({ toolName: 'application.inspect', arguments: { operation: name }, context });
    expect(inspected.result?.data).toMatchObject({ name, kind: 'read', inputSchema: expect.any(Object) });
  }
  expect(names.has('quotes.prepare_create')).toBe(false);
  const editor = await gateway.execute({ toolName: 'application.inspect', arguments: { operation: 'quotes.editor_save' }, context });
  expect(editor.status).toBe('rejected'); // no quote routes mounted
  expect(names.has('attachments.inspect')).toBe(false); // requires native attachment mount
});

test('exclusions are not dispatch addresses; old attachments are not active evidence', async () => {
  const gateway = createCleanCapabilityGateway({ vision: true });
  const ctx = { ...context, permissions: [...context.permissions, 'assistant.production.update_job_status'], activeAttachmentIds: ['new-document'] };
  const call = (door: string, args: Record<string, unknown>) => gateway.execute({ toolName: door, arguments: args, context: ctx });
  const operation = 'production.complete_job';
  const found = (await call('application.discover', { query: operation })).result?.data as { operations: unknown[] };
  expect(found).not.toHaveProperty('unavailable');
  expect(found.operations).not.toContainEqual(expect.objectContaining({ name: operation }));
  expect((await call('application.dispatch', { operation, arguments: {} })).status).toBe('rejected');
  expect(await call('application.dispatch', { operation: 'attachments.inspect', arguments: { attachmentId: 'replaced-document' } })).toMatchObject({ status: 'rejected' });
});

test('all portable native preparations expose review contracts only to actors with their grants', async () => {
  const gateway = createCleanCapabilityGateway({ vision: false });
  const grantCases = [
    ['orders.prepare_create', 'assistant.orders.create'],
    ['products.apply_existing_operations', 'assistant.products.update_existing_product'],
    ['products.clone_to_inactive_draft', 'assistant.products.clone_to_inactive_draft'],
  ];
  for (const [operation, grant] of grantCases) {
    const authorized = { ...context, permissions: ['assistant.internal_staff', grant] };
    const revoked = { ...authorized, permissions: ['assistant.internal_staff'] };
    const inspected = await gateway.execute({ toolName: 'application.inspect', arguments: { operation }, context: authorized });
    expect(inspected.result?.data).toMatchObject({ name: operation, kind: 'preparation', confirmation: 'GO after review', inputSchema: expect.any(Object) });
    expect((await gateway.execute({ toolName: 'application.dispatch', arguments: { operation, arguments: {} }, context: revoked })).status).toBe('rejected');
  }
});
