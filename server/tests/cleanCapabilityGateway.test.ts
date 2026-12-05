import { expect, jest, test } from '@jest/globals';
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

test('without mounted routes the generic doors have no business operations', async () => {
  const gateway = createCleanCapabilityGateway({ vision: false });
  expect(gateway.catalog().map(t => t.name)).toEqual(['application.discover', 'application.inspect', 'application.dispatch']);
  expect((await gateway.execute({toolName:'application.discover',arguments:{},context})).result?.data).toEqual({operations:[], total:0, nextOffset:null});
  for (const operation of ['quotes.search','orders.current_status','orders.prepare_create','analysis.run','vendors.get']) {
    expect((await gateway.execute({toolName:'application.inspect',arguments:{operation}, context})).status).toBe('rejected');
    expect((await gateway.execute({toolName:'application.dispatch',arguments:{operation, arguments:{}}, context})).status).toBe('rejected');
  }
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
