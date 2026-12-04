import { expect, jest, test } from '@jest/globals';
import { assistantToolRegistry } from '../services/assistant/toolRegistry';
import type { AssistantOperatorTrustedContext } from '../services/assistant/operatorRuntime';
import type { AssistantOperatorSemanticTool } from '../services/assistant/operatorToolExecutor';

jest.unstable_mockModule('../db', () => ({ db: {}, pool: {}, hasQuoteAttachmentPagesTable: () => false, hasPageCountStatusColumn: () => false }));
const { createCleanCapabilityGateway } = await import('../services/assistant/cleanCapabilityGateway');
const context = { permissions: ['assistant.internal_staff', 'catalog.read', 'finance.read', 'assistant.quotes.update_draft'], scope: { organizationId: 'one', userId: 'staff' }, actor: { userId: 'staff', email: null }, context: { route: '/quotes' }, goal: 'inspect', conversationId: 'conv', correlationId: 'turn' } as AssistantOperatorTrustedContext;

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
    expect(names.has(name)).toBe(true);
    const inspected = await gateway.execute({ toolName: 'application.inspect', arguments: { operation: name }, context });
    expect(inspected.result?.data).toMatchObject({ name, kind: 'read', inputSchema: expect.any(Object) });
  }
  expect(names.has('quotes.prepare_create')).toBe(false);
  const editor = await gateway.execute({ toolName: 'application.inspect', arguments: { operation: 'quotes.editor_save' }, context });
  expect(editor.result?.data).toMatchObject({ choiceReads: ['quotes.inspect_editor', 'quotes.inspect_configuration'], confirmation: 'GO after review' });
  for (const vision of [false, true]) {
    const inspect = await createCleanCapabilityGateway({ vision }).execute({ toolName: 'application.inspect', arguments: { operation: 'attachments.inspect' }, context });
    expect(Object.keys((inspect.result?.data as any).inputSchema.properties).includes('pages')).toBe(vision);
  }
});

test.each(['read', 'preparation'] as const)('new %s shares generic discovery, contract and authorized dispatch', async kind => {
  const execute = jest.fn<AssistantOperatorSemanticTool['execute']>(async ({ context }) => ({ status: 'succeeded', result: { status: 'succeeded', data: context.scope.organizationId } }));
  const tool = { name: 'future.example', description: 'A future operation', inputSchema: { type: 'object', properties: {} }, execute };
  const gateway = createCleanCapabilityGateway({ vision: false, bindings: () => [{ tool, kind, permits: grants => grants.includes('custom') }] });
  const granted = { ...context, permissions: [...context.permissions, 'custom'] };
  const call = (door: string, args: Record<string, unknown>, ctx = granted as AssistantOperatorTrustedContext) => gateway.execute({ toolName: door, arguments: args, context: ctx });
  expect((await call('application.discover', { query: 'future' })).result?.data).toMatchObject({ operations: [{ name: tool.name, kind }] });
  expect((await call('application.inspect', { operation: tool.name })).result?.data).toMatchObject({ inputSchema: tool.inputSchema });
  expect(execute).not.toHaveBeenCalled();
    expect((await call('application.dispatch', { operation: tool.name, arguments: {} }, context)).status).toBe('rejected');
  expect((await call(tool.name, {})).status).toBe('rejected');
  expect(execute).not.toHaveBeenCalled();
  expect(await call('application.dispatch', { operation: tool.name, arguments: {} })).toMatchObject({ toolName: tool.name, status: 'succeeded', result: { data: 'one' } });
  expect(execute).toHaveBeenCalledTimes(1);
});

test('exclusions are not dispatch addresses; old attachments are not active evidence', async () => {
  const gateway = createCleanCapabilityGateway({ vision: true });
  const ctx = { ...context, permissions: [...context.permissions, 'assistant.production.update_job_status'], activeAttachmentIds: ['new-document'] };
  const call = (door: string, args: Record<string, unknown>) => gateway.execute({ toolName: door, arguments: args, context: ctx });
  const operation = 'production.complete_job';
  const found = (await call('application.discover', { query: operation })).result?.data as { operations: unknown[]; unavailable: unknown[] };
  expect(found.unavailable).toContainEqual({ name: operation, reason: expect.any(String) });
  expect(found.operations).not.toContainEqual(expect.objectContaining({ name: operation }));
  expect((await call('application.dispatch', { operation, arguments: {} })).status).toBe('rejected');
  expect(await call('application.dispatch', { operation: 'attachments.inspect', arguments: { attachmentId: 'replaced-document' } })).toMatchObject({ status: 'rejected', warning: expect.stringContaining('active attachment') });
});

test('all portable native preparations expose review contracts only to actors with their grants', async () => {
  const gateway = createCleanCapabilityGateway({ vision: false });
  const grantCases = [
    ['orders.prepare_create', 'assistant.orders.create'],
    ['quotes.prepare_create', 'assistant.quotes.create_draft'],
    ['quotes.editor_save', 'assistant.quotes.update_draft'],
    ['products.apply_existing_operations', 'assistant.products.update_existing_product'],
    ['products.clone_to_inactive_draft', 'assistant.products.clone_to_inactive_draft'],
    ['materials.prepare_action', 'assistant.materials.create'],
  ];
  for (const [operation, grant] of grantCases) {
    const authorized = { ...context, permissions: ['assistant.internal_staff', grant] };
    const revoked = { ...authorized, permissions: ['assistant.internal_staff'] };
    const inspected = await gateway.execute({ toolName: 'application.inspect', arguments: { operation }, context: authorized });
    expect(inspected.result?.data).toMatchObject({ name: operation, kind: 'preparation', confirmation: 'GO after review', inputSchema: expect.any(Object) });
    expect((await gateway.execute({ toolName: 'application.dispatch', arguments: { operation, arguments: {} }, context: revoked })).status).toBe('rejected');
  }
});
