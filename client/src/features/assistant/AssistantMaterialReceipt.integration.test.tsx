import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { readFileSync } from 'node:fs';
import { expect, jest, test } from '@jest/globals';
import { ApiRequestError, apiRequest } from '@/lib/queryClient';
import { AssistantOverlay } from './AssistantWorkspace';
import { AssistantWorkspaceProvider, useAssistantWorkspace } from './AssistantWorkspaceProvider';

jest.mock('react-router-dom', () => ({ useLocation: () => ({ pathname: '/materials' }) }));
jest.mock('@/hooks/useAuth', () => ({ useAuth: () => ({ isAuthenticated: true, isPortalCustomer: false }) }));
jest.mock('@/hooks/use-mobile', () => ({ useIsMobile: () => false }));
jest.mock('@/lib/apiConfig', () => ({ apiUrl: (path: string) => path, resolveCanonicalApiRequestUrl: (path: string) => path }));
jest.mock('@/lib/queryClient', () => ({
  ...jest.requireActual<typeof import('@/lib/queryClient')>('@/lib/queryClient'),
  apiRequest: jest.fn(),
}));
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const conversation = { id: 'receipt-chat', title: 'Material review', status: 'active', createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString() };
const fixtureMaterial = { id: 'fixture-banner-stand', name: 'MC Economy Banner Stand fixture', sku: 'FIXTURE-STAND', created: true };
type Receipt = { status: string; summary: string; steps: unknown[]; details: { material: typeof fixtureMaterial } };
const fixtureReceipt: Receipt = { status: 'succeeded', summary: 'Material created.', steps: [], details: { material: fixtureMaterial } };
const tracePath = process.env.PH_SYNTHETIC_MATERIAL_GO_TRACE;
const capturedReceipts: { go: Receipt; reopened: Receipt } = tracePath
  ? JSON.parse(readFileSync(tracePath, 'utf8')) : { go: fixtureReceipt, reopened: fixtureReceipt };
const material = capturedReceipts.go.details.material;
const operation = 'materials.create';
const snapshot = { version: '1', revision: 'revision-1', input: { material: { name: material.name, sku: material.sku } },
  effects: ['Create the reviewed material'], preview: { summary: 'Create material', details: {} } };
const native = { action: 'native.reviewed_operation', operation, proposalFingerprint: 'a'.repeat(64), snapshot };
const proposal = (turnId: string) => ({ kind: 'action_proposal', title: 'Material review', summary: 'Prepare a material', plan: native,
  proposal: { ...native, turnId }, sourceLinks: [] });
const messages = ['older-turn', 'material-turn'].map(turnId => ({
  id: turnId, role: 'assistant', content: 'Review the material.', createdAt: new Date(0).toISOString(), structuredCards: [proposal(turnId)],
}));
const awaiting = { id: 'material-plan', conversationId: conversation.id, turnId: 'material-turn', action: native.action,
  status: 'awaiting_confirmation', planVersion: 2, riskLevel: 'high', confirmationAvailable: true,
  preview: { summary: snapshot.preview.summary, sideEffects: snapshot.effects,
    nativeReview: { operation, input: snapshot.input, details: {}, revision: snapshot.revision } } };
const terminal = { ...awaiting, status: 'succeeded', planVersion: 6, confirmationAvailable: false,
  preview: { title: 'Completed action', summary: 'Reviewed operation: succeeded.', sideEffects: [] } };
const json = (data: unknown) => ({ json: async () => ({ success: true, data }) }) as Response;

async function until(assertion: () => boolean, explain: () => string) {
  for (let attempt = 0; attempt < 80; attempt++) {
    if (assertion()) return;
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
  }
  throw new Error(explain());
}

test('Material GO keeps the receipt visible through refetch and reload without another plan preparation', async () => {
  let completed = false;
  let omitReadbackReceipt = true;
  let holdPlanRead: Promise<void> | undefined;
  const requests: string[] = [];
  jest.mocked(apiRequest).mockImplementation(async (method, url, body) => {
    requests.push(`${method} ${url}${method === 'POST' && url.endsWith('/plans') ? ` ${(body as {turnId:string}).turnId}` : ''}`);
    if (url.endsWith('/capabilities')) return json({ enabled: true, toolsEnabled: true, conversationsEnabled: true });
    if (url.includes('status=archived')) return json([]);
    if (url.endsWith('/conversations')) return json([conversation]);
    if (method === 'GET' && url.endsWith(conversation.id)) return json({ ...conversation, messages });
    if (method === 'GET' && url.endsWith('/plans')) {
      await holdPlanRead;
      return json(completed ? [{ ...terminal, ...(!omitReadbackReceipt && { executionResult: capturedReceipts.reopened }) }] : []);
    }
    if (method === 'POST' && url.endsWith('/plans')) {
      if (completed || (body as {turnId:string}).turnId !== 'material-turn') {
        throw new ApiRequestError('409: {"error":{"message":"Review is no longer available."}}', 409, 'plan_stale', null);
      }
      return json({ plan: awaiting, confirmationToken: 'synthetic-token' });
    }
    if (url.endsWith('/confirmations')) {
      completed = true;
      return json({ plan: terminal, result: capturedReceipts.go });
    }
    throw new Error(`Unexpected assistant request ${method} ${url}`);
  });

  const container = document.createElement('div');
  let root = createRoot(container), client = new QueryClient();
  let workspace!: ReturnType<typeof useAssistantWorkspace>;
  const Harness = () => { workspace = useAssistantWorkspace(); return <AssistantOverlay />; };
  const mount = async () => {
    await act(async () => root.render(<QueryClientProvider client={client}><AssistantWorkspaceProvider><Harness /></AssistantWorkspaceProvider></QueryClientProvider>));
    await act(async () => workspace.setPresentation('floating'));
  };
  const go = () => container.querySelector<HTMLButtonElement>('button[aria-label^="GO:"]');
  const link = () => container.querySelector(`a[href="/materials/${material.id}"]`);
  const preparations = () => requests.filter(line => line.startsWith('POST ') && line.includes('/plans '));
  const trace = (stage: string) => () => `${stage}: ${requests.join(', ')}\n${container.textContent}`;
  let releaseRead: (() => void) | undefined;
  try {
    await mount();
    await until(() => Boolean(go()), trace('Waiting for the original GO'));
    const before = preparations();
    expect(before).toEqual([`POST /api/assistant/conversations/${conversation.id}/plans material-turn`]);
    const plansBeforeGo = requests.filter(line => line.startsWith('GET ') && line.endsWith('/plans')).length;
    const transcriptBeforeGo = requests.filter(line => line === `GET /api/assistant/conversations/${conversation.id}`).length;
    await act(async () => go()!.click());
    await until(() => completed && !go(), trace('Waiting for successful GO'));
    await until(() => requests.filter(line => line.startsWith('GET ') && line.endsWith('/plans')).length > plansBeforeGo, trace('Waiting for plan refetch'));
    expect(requests.filter(line => line === `GET /api/assistant/conversations/${conversation.id}`)).toHaveLength(transcriptBeforeGo);
    expect(preparations()).toEqual(before);
    await until(() => Boolean(link()), trace('Waiting for the Material link after GO'));
    expect(container.textContent).toContain(material.sku);
    expect(container.textContent).not.toContain('Preparing changes');
    expect(requests.filter(line => line.endsWith('/confirmations'))).toHaveLength(1);

    await act(async () => root.unmount());
    client.clear();
    root = createRoot(container);
    client = new QueryClient();
    omitReadbackReceipt = false;
    holdPlanRead = new Promise<void>(resolve => { releaseRead = resolve; });
    await mount();
    await until(() => container.textContent?.includes('Review the material.') === true, trace('Waiting for chat history before plans return'));
    expect(preparations()).toEqual(before);
    releaseRead?.();
    await until(() => Boolean(link()), trace('Waiting for the restored Material link'));
    expect(go()).toBeNull();
    expect(preparations()).toEqual(before);
  } finally {
    releaseRead?.();
    await act(async () => root.unmount());
    client.clear();
    jest.mocked(apiRequest).mockReset();
  }
});
