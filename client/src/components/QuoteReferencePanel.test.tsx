import React from 'react';
import { expect, jest, test } from '@jest/globals';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { TextDecoder, TextEncoder } from 'util';
import { QuoteAttachmentsPanel } from './QuoteAttachmentsPanel';

jest.mock('@/components/AttachmentViewerDialog', () => ({ AttachmentViewerDialog: () => null }));
jest.mock('@/components/CustomerUploadReviewPanel', () => ({ CustomerUploadReviewPanel: () => null }));
jest.mock('@/lib/assetUrlCache', () => ({ invalidateCachedAssetUrl: jest.fn() }));
jest.mock('@/lib/getThumbSrc', () => ({ getThumbSrc: () => null }));
Object.assign(globalThis, { TextEncoder, TextDecoder });
const { renderToStaticMarkup } = require('react-dom/server') as typeof import('react-dom/server');

test('saved quote reference is a user-opened external link, not a proxy or preview request', () => {
  const client = new QueryClient();
  client.setQueryData(['/api/quotes/q/attachments'], [
    { id:'old', fileName:'Supplier proof', fileUrl:'https://supplier.invalid/proof.pdf' },
    { id:'unsafe', fileName:'Missing proof', fileUrl:'file:///invalid' },
  ]);
  const html = renderToStaticMarkup(<QueryClientProvider client={client}><QuoteAttachmentsPanel quoteId="q" /></QueryClientProvider>);
  expect(html).toContain('href="https://supplier.invalid/proof.pdf"');
  expect(html).toContain('rel="noopener noreferrer"');
  expect(html).toContain('Missing proof (unavailable)');
  expect(html).not.toMatch(/download\/proxy|src="https:\/\/supplier|file:\/\/\/invalid/);
  client.clear();
});
