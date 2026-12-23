import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { jest, test, expect } from '@jest/globals';
import { InboundIgnoreDialog } from './InboundIgnoreDialog';

jest.mock('@/components/ui/dialog', () => ({
  Dialog: ({ open, children }: any) => open ? <div>{children}</div> : null,
  DialogContent: ({ children }: any) => <div role="dialog">{children}</div>,
  DialogDescription: ({ children }: any) => <p>{children}</p>,
  DialogFooter: ({ children }: any) => <div>{children}</div>,
  DialogHeader: ({ children }: any) => <div>{children}</div>,
  DialogTitle: ({ children }: any) => <h2>{children}</h2>,
}));
jest.mock('@/components/ui/button', () => ({ Button: ({ children, ...props }: any) => <button {...props}>{children}</button> }));
jest.mock('@/components/ui/input', () => ({ Input: (props: any) => <input {...props} /> }));

test('bulk domain blocking shows both domains and applies Spam / marketing without typing', () => {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const apply = jest.fn();
  act(() => root.render(<InboundIgnoreDialog request={{ action: 'ignore_domain', recordIds: ['one', 'two'], affected: ['news.example', 'offers.example'], scope: 'ignore domain', bulk: true }} busy={false} onClose={() => {}} onApply={apply} />));
  expect(host.textContent).toContain('2 selected messages');
  expect(host.textContent).toContain('Ignores every sender at news.example.');
  expect(host.textContent).toContain('Ignores every sender at offers.example.');
  const button = Array.from(host.querySelectorAll('button')).find(element => element.textContent === 'Apply ignore rule')!;
  act(() => button.click());
  expect(apply).toHaveBeenCalledWith('Spam / marketing');
  act(() => root.unmount());
  host.remove();
});
