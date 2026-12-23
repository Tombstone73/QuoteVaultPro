import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { jest, test, expect } from '@jest/globals';
import { InboundWorkspaceStatus } from './InboundWorkspaceStatus';

jest.mock('@/hooks/useAutomaticPolling', () => ({ useAutomaticPolling: () => ({ allowed: false }) }));
jest.mock('@/lib/queryClient', () => ({ apiRequest: jest.fn(async (_method: string, url: string) => ({
  json: async () => url.includes('email-imports')
    ? { data: { jobs: [], counts: { waiting: 123, importing: 2, retrying: 3, needs_attention: 4, failed: 1 } } }
    : url.includes('gmail-acknowledgements')
      ? { counts: { pending: 20, failed: 1 }, jobs: [] }
      : { data: { enabled: true, job: { status: 'waiting' } } },
})) }));
jest.mock('./InboundEmailImportStatus', () => ({ InboundEmailImportStatus: () => <div>Import details</div> }));
jest.mock('./InboundGmailAcknowledgementStatus', () => ({ InboundGmailAcknowledgementStatus: () => <div>Gmail details</div> }));
jest.mock('./InboundEmailProcessingStatus', () => ({ InboundEmailProcessingStatus: () => <div>Draft details</div> }));

test('one collapsed row summarizes failures and keeps individual controls in the expanded view', async () => {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => { root.render(<QueryClientProvider client={client}><InboundWorkspaceStatus recordId="record" onOpenRecord={() => {}} /></QueryClientProvider>); });
  const row = host.querySelector('[data-testid="inbound-workspace-status"]')!;
  for (let attempt = 0; attempt < 20 && !row.textContent?.includes('Gmail updates · 20 pending, 1 needs attention'); attempt += 1) {
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
  }
  expect(row.querySelectorAll(':scope > button')).toHaveLength(1);
  expect(row.textContent).toContain('Gmail updates · 20 pending, 1 needs attention');
  expect(row.textContent).toContain('Email imports · 123 waiting, 2 importing, 3 waiting to retry, 5 need attention');
  expect(row.textContent).not.toContain('in progress');
  expect(row.querySelector(':scope > div[hidden]')).not.toBeNull();
  act(() => (row.querySelector('button') as HTMLButtonElement).click());
  expect(row.querySelector(':scope > div[hidden]')).toBeNull();
  expect(row.textContent).toContain('Import details');
  expect(row.textContent).toContain('Gmail details');
  expect(row.textContent).toContain('Draft details');
  act(() => root.unmount());
  host.remove();
});
