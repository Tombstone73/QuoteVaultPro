import { afterEach, expect, jest, test } from '@jest/globals';
import { assistantContextEnvelopeSchema } from '@shared/assistantContracts';
import type { OrganizationAiSettings } from '@shared/schema';
import { StaffOperationRegistry } from '../operations';

const execute = jest.fn(async () => ({ rows: [{}] }));
jest.unstable_mockModule('../db', () => ({ db: { execute }, pool: {}, hasQuoteAttachmentPagesTable: () => false, hasPageCountStatusColumn: () => false }));
afterEach(() => { jest.restoreAllMocks(); });

test.each(['ai.capabilities', 'ai.settings'])('%s: ordinary availability turn reloads only under unchanged data and authority', async operation => {
  const { AssistantService } = await import('../services/assistant/assistantService');
  const { aiCapabilities, aiSettings } = await import('../operations/aiAdministration');
  const { DrizzleAiFoundationRepository } = await import('../storage/aiFoundation.repo');
  const registry = new StaffOperationRegistry();
  registry.register(aiCapabilities);
  registry.register(aiSettings);
  const scope = { organizationId: 'fixture-org', userId: 'fixture-user' };
  const actor = { userId: scope.userId, email: null, ipAddress: null, userAgent: null, organizationRole: 'admin', permissions: ['assistant.internal_staff'] };
  const row = { id: 'fixture-settings', orgId: scope.organizationId, mode: 'bring_your_own', isEnabled: true, assistantEnabled: true,
    provider: 'openai', model: 'fixture-model', encryptedApiKey: 'private-key-material', apiKeyLast4: 'ZZZZ', encryptionKeyId: 'private-key-id',
    createdAt: new Date('2026-02-01'), updatedAt: new Date('2026-02-02') } as OrganizationAiSettings;
  jest.spyOn(DrizzleAiFoundationRepository.prototype, 'getSettings').mockImplementation(async id => id === scope.organizationId ? row : null);
  execute.mockResolvedValue({ rows: [{}] });
  const conversation = { id: 'fixture-chat', ...scope, operatorMode: 'model_driven_v1', messages: [] as unknown[] };
  const repo = {
    getConversation: async () => structuredClone(conversation),
    withTurnReservation: async (_key: unknown, run: (signal: AbortSignal) => Promise<unknown>) => run(new AbortController().signal),
    createFoundationTurn: async (input: any) => {
      const userMessage = { role: 'user', content: input.message }, assistantMessage = { role: 'assistant', content: input.response, cleanEvidence: input.cleanEvidence };
      conversation.messages.push(...JSON.parse(JSON.stringify([userMessage, assistantMessage])));
      return { conversation, userMessage, assistantMessage };
    },
  };
  const decide = jest.fn(async ({ observations }: any) => observations.length ? { kind: 'complete', response: 'AI is available.' } :
    { kind: 'call_tools', calls: [{ toolName: 'application.dispatch', arguments: { operation, arguments: {} } }] });
  const service = new AssistantService(repo as any, { getCapabilities: async () => ({ enabled: true, toolsEnabled: true, providerConfigured: true }) },
    () => ({ decide }) as any, { resolveProvider: async () => ({ enabled: true, provider: 'openai', model: 'fixture-model' }) } as any, registry);
  const context = assistantContextEnvelopeSchema.parse({ contextVersion: 'v1', route: '/assistant', pageTitle: 'Assistant', capturedAt: '2026-03-01T00:00:00Z', unsavedChanges: false });
  await service.createTurn(scope, conversation.id, actor, { message: 'Is AI available?', context });
  const data = decide.mock.calls[1][0].observations[0].result.data;
  expect(data).toMatchObject({ hasApiKey: true, features: { assistant: true } });
  if (operation === 'ai.settings') expect(data.updatedAt).toBe(row.updatedAt.toISOString());
  expect(JSON.stringify(data)).not.toMatch(/private-key|ZZZZ/);
  const saved = conversation.messages[1] as any;
  expect(saved.cleanEvidence.nativeChecks).toMatchObject([{ kind: 'nativeRead', operation, receipt: { projection: { exact: { selectors: [] } } } }]);
  expect(JSON.stringify(saved.cleanEvidence.nativeChecks)).not.toMatch(/fixture-model|private-key|ZZZZ/);
  const reload = () => service.getConversation(scope, conversation.id, actor);
  await expect(reload()).resolves.toMatchObject({ messages: [expect.anything(), { content: 'AI is available.' }] });
  const denied = { code: 'ASSISTANT_READ_HISTORY_FORBIDDEN', statusCode: 403 };
  row.assistantEnabled = false;
  await expect(reload()).rejects.toMatchObject(denied);
  row.assistantEnabled = true;
  execute.mockResolvedValue({ rows: [] });
  await expect(reload()).rejects.toMatchObject(denied);
});
