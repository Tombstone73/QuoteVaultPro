
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { orderDetailQueryKey, retryLineEditorRead, useUpdateOrder, useUpdateOrderLineItem, useUpdateOrderLineItemCommercialPricing } from './useOrders';
import { apiFetch } from '@/lib/queryClient';
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
jest.mock('react-router-dom', () => ({ useNavigate: () => jest.fn() }));
jest.mock('@/lib/queryClient', () => ({ apiFetch: jest.fn() }));
const toast = jest.fn();
jest.mock('@/hooks/use-toast', () => ({ useToast: () => ({ toast }) }));
let root: Root, mutate: any;
let client: QueryClient;
let commercial: ReturnType<typeof useUpdateOrderLineItemCommercialPricing>;
let header: ReturnType<typeof useUpdateOrder>;
function Harness() {
  header = useUpdateOrder('order');
  mutate = useUpdateOrderLineItem('order');
  commercial = useUpdateOrderLineItemCommercialPricing('order');
  return null;
}
const request = { id: 'line', data: { requiresDesign: false, requiresPrepress: false, requiresProofApproval: true, expectedUpdatedAt: '2026-10-28T00:00:00.000Z' } };
const line = { id: 'line', requiresDesign: false, requiresPrepress: false, requiresProofApproval: true, updatedAt: '2026-10-28T00:00:01.000Z' };
beforeEach(() => {
  jest.clearAllMocks(); (apiFetch as jest.Mock).mockReset();
  const host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host);
  client = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
  act(() => root.render(<QueryClientProvider client={client}><Harness /></QueryClientProvider>));
});
afterEach(() => { act(() => root.unmount()); document.body.innerHTML = ''; });

test('closing the Order observer while the header write is pending still marks its Invoice stale', async () => {
  const invoice = ['invoices', 'invoice'];
  client.setQueryData(invoice, { invoice: { orderId: 'order' } });
  let respond!: (value: unknown) => void;
  (apiFetch as jest.Mock).mockImplementationOnce(() => new Promise(resolve => { respond = resolve; }));
  let save!: Promise<unknown>;
  await act(async () => { save = header.mutateAsync({ label: 'Saved label' }); });
  act(() => root.render(null));
  respond({ ok: true, json: async () => ({ id: 'order', label: 'Saved label' }) });
  await save;
  expect(client.getQueryState(invoice)?.isInvalidated).toBe(true);
  expect(client.getQueryData(orderDetailQueryKey('order'))).toMatchObject({ label: 'Saved label' });
});

test('a missing header response uses authoritative readback and never resends the uncertain patch', async () => {
  const previous = { id: 'order', label: 'Before', updatedAt: '2026-10-28T00:00:00.000Z' };
  const saved = { ...previous, label: 'Saved', updatedAt: '2026-10-28T00:00:01.000Z' };
  client.setQueryData(orderDetailQueryKey('order'), previous);
  (apiFetch as jest.Mock).mockRejectedValueOnce(new Error('connection lost'))
    .mockResolvedValueOnce({ ok: true, json: async () => previous })
    .mockResolvedValueOnce({ ok: true, json: async () => saved });
  await act(async () => {
    await expect(header.mutateAsync({ label: 'Saved' })).rejects.toMatchObject({ code: 'ORDER_SAVE_UNCONFIRMED' });
    await expect(header.mutateAsync({ label: 'Saved' })).resolves.toEqual(saved);
  });
  expect((apiFetch as jest.Mock).mock.calls.map(([, options]) => options.method ?? 'GET')).toEqual(['PATCH', 'GET', 'GET']);
});

test('header validation errors preserve the server message and allow a corrected save', async () => {
  const fixed = { id: 'order', poNumber: 'Valid PO' };
  (apiFetch as jest.Mock).mockResolvedValueOnce({ ok: false, status: 400, json: async () => ({ message: 'Enter a purchase order number.' }) })
    .mockResolvedValueOnce({ ok: true, json: async () => fixed });
  await act(async () => {
    await expect(header.mutateAsync({ poNumber: null })).rejects.toThrow('Enter a purchase order number.');
    await expect(header.mutateAsync({ poNumber: 'Valid PO' })).resolves.toEqual(fixed);
  });
  expect((apiFetch as jest.Mock).mock.calls.map(([, options]) => options.method)).toEqual(['PATCH', 'PATCH']);
});
test('success waits for a fresh Order read confirming every requested requirement', async () => {
  (apiFetch as jest.Mock).mockResolvedValueOnce({ ok: true, json: async () => line })
    .mockResolvedValueOnce({ ok: true, json: async () => ({ id: 'order', lineItems: [line] }) });
  let result: any;
  await act(async () => { result = await mutate.mutateAsync(request); });
  expect(result).toEqual(line);
  expect((apiFetch as jest.Mock).mock.calls[1]).toEqual(['/api/orders/order', { credentials: 'include', cache: 'no-store', signal: expect.any(AbortSignal) }]);
  expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: 'Success' }));
});
test.each(['requiresProofApproval', 'requiresDesign', 'requiresPrepress'])('a discarded %s in the PATCH response cannot produce success', async field => {
  (apiFetch as jest.Mock).mockResolvedValueOnce({ ok: true, json: async () => ({ ...line, [field]: !line[field as keyof typeof line] }) });
  await act(async () => { await expect(mutate.mutateAsync(request)).rejects.toMatchObject({ code: 'ROUTING_SAVE_UNCONFIRMED' }); });
  expect(toast).not.toHaveBeenCalledWith(expect.objectContaining({ title: 'Success' }));
});
test('a later authoritative mismatch is an error rather than a success', async () => {
  (apiFetch as jest.Mock).mockResolvedValueOnce({ ok: true, json: async () => line })
    .mockResolvedValueOnce({ ok: true, json: async () => ({ id: 'order', lineItems: [{ ...line, requiresProofApproval: false }] }) });
  await act(async () => { await expect(mutate.mutateAsync(request)).rejects.toThrow('Proof approval'); });
  expect(toast).not.toHaveBeenCalledWith(expect.objectContaining({ title: 'Success' }));
});
test('a versioned editor receipt survives a rejected read without a second write or a success toast', async () => {
  const receipt = { ...line, orderId: 'order' };
  (apiFetch as jest.Mock).mockResolvedValueOnce({ ok: true, json: async () => receipt })
    .mockResolvedValueOnce({ ok: false, status: 503 });
  await act(async () => {
    await expect(mutate.mutateAsync({ ...request, editor: true })).resolves.toEqual({ ...receipt, refreshFailed: true });
  });
  expect((apiFetch as jest.Mock).mock.calls.map(([_, opts]) => opts.method ?? 'GET')).toEqual(['PATCH', 'GET']);
  expect(toast).not.toHaveBeenCalled();
});

test.each([{ id: 'another' }, { orderId: 'elsewhere' }, { updatedAt: null }, { requiresProofApproval: false }])(
  'an invalid editor receipt cannot mark a draft saved %j', async changed => {
    (apiFetch as jest.Mock).mockResolvedValueOnce({ ok: true, json: async () => ({ ...line, orderId: 'order', ...changed }) });
    if (!('requiresProofApproval' in changed)) (apiFetch as jest.Mock).mockRejectedValueOnce(new Error('offline'));
    await act(async () => {
      await expect(mutate.mutateAsync({ ...request, editor: true })).rejects.toThrow();
    });
    expect(toast).not.toHaveBeenCalledWith(expect.objectContaining({ title: 'Success' }));
  });

test('a failed readback preserves the unconfirmed result as an error', async () => {
  (apiFetch as jest.Mock).mockResolvedValueOnce({ ok: true, json: async () => line }).mockRejectedValueOnce(new Error('offline'));
  await act(async () => { await expect(mutate.mutateAsync(request)).rejects.toMatchObject({ code: 'ROUTING_SAVE_UNCONFIRMED' }); });
  expect(toast).not.toHaveBeenCalledWith(expect.objectContaining({ title: 'Success' }));
});

const workflow = { toState: 'ready_for_production', activeOwnerJobId: 'next-job', activeOwnerStationKey: 'flatbed', activeOwnerStepKey: 'queued' };
const routed = { ...line, workflowState: workflow.toState, activeOwnerJobId: workflow.activeOwnerJobId, activeOwnerStationKey: workflow.activeOwnerStationKey, activeOwnerStepKey: workflow.activeOwnerStepKey };
test.each(['workflowState', 'activeOwnerJobId', 'activeOwnerStationKey', 'activeOwnerStepKey'])('withdrawal requires fresh matching %s before success', async field => {
  (apiFetch as jest.Mock).mockResolvedValueOnce({ ok: true, json: async () => ({ ...routed, withdrawalWorkflow: workflow }) })
    .mockResolvedValueOnce({ ok: true, json: async () => ({ id: 'order', lineItems: [{ ...routed, [field]: 'stale' }] }) });
  await act(async () => { await expect(mutate.mutateAsync(request)).rejects.toMatchObject({ code: 'ROUTING_SAVE_UNCONFIRMED' }); });
  expect(toast).not.toHaveBeenCalledWith(expect.objectContaining({ title: 'Success' }));
});
test('withdrawal success requires the confirmed successor on fresh readback', async () => {
  (apiFetch as jest.Mock).mockResolvedValueOnce({ ok: true, json: async () => ({ ...routed, withdrawalWorkflow: workflow }) })
    .mockResolvedValueOnce({ ok: true, json: async () => ({ id: 'order', lineItems: [routed] }) });
  await act(async () => { await expect(mutate.mutateAsync(request)).resolves.toEqual(routed); });
  expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: 'Success' }));
});

const replacementRequest = {
  id: 'line',
  data: {
    productId: 'selected-product', quantity: 28,
    priceOverrideMode: 'override_total_after_margin', priceOverrideValueCents: 16500,
    overridePriceCents: 16500,
  },
};
const replacementLine = {
  id: 'line', productId: 'selected-product', quantity: 28,
  unitPrice: '5.89', totalPrice: '165.00', overridePriceCents: 16500,
  width: 24, height: 18, pbv2TreeVersionId: 'selected-tree',
  optionSelectionsJson: { schemaVersion: 2, selected: { print: { value: 'single' } } },
  pbv2SnapshotJson: { treeVersionId: 'selected-tree' },
  attachments: [{ id: 'existing-artwork', role: 'artwork' }],
};

test('product replacement confirms product, options, quantity, exact total, and artwork in mocked readback', async () => {
  (apiFetch as jest.Mock).mockResolvedValueOnce({ ok: true, json: async () => replacementLine })
    .mockResolvedValueOnce({ ok: true, json: async () => ({ id: 'order', lineItems: [replacementLine] }) });
  let result: any;
  await act(async () => { result = await mutate.mutateAsync(replacementRequest); });
  expect(result).toMatchObject({
    productId: 'selected-product', quantity: 28, totalPrice: '165.00',
    optionSelectionsJson: replacementLine.optionSelectionsJson,
    attachments: replacementLine.attachments,
  });
  expect((apiFetch as jest.Mock).mock.calls[1][0]).toBe('/api/orders/order');
});

test.each([
  ['product', { productId: 'old-product' }],
  ['quantity', { quantity: 1 }],
  ['exact total', { totalPrice: '164.92' }],
  ['selected options', { optionSelectionsJson: { schemaVersion: 2, selected: { old: { value: 'stale' } } } }],
])('product replacement rejects a mismatched %s in mocked readback', async (_field, patch) => {
  (apiFetch as jest.Mock).mockResolvedValueOnce({ ok: true, json: async () => replacementLine })
    .mockResolvedValueOnce({ ok: true, json: async () => ({ id: 'order', lineItems: [{ ...replacementLine, ...patch }] }) });
  await act(async () => { await expect(mutate.mutateAsync(replacementRequest)).rejects.toMatchObject({ code: 'LINE_SAVE_UNCONFIRMED' }); });
  expect(toast).not.toHaveBeenCalledWith(expect.objectContaining({ title: 'Success' }));
});

const prepressWorkflow = { toState: 'in_prepress', activeOwnerJobId: 'prepress-job', activeOwnerStationKey: 'prepress', activeOwnerStepKey: 'prepress' };
const returned = { ...line, requiresPrepress: true, workflowState: 'in_prepress', activeOwnerJobId: 'prepress-job', activeOwnerStationKey: 'prepress', activeOwnerStepKey: 'prepress' };
const returnRequest = { ...request, data: { ...request.data, requiresPrepress: true } };
test('Prepress return succeeds only after fresh checkbox, workflow and owner readback', async () => {
  (apiFetch as jest.Mock).mockResolvedValueOnce({ ok: true, json: async () => ({ ...returned, prepressReturnWorkflow: prepressWorkflow }) })
    .mockResolvedValueOnce({ ok: true, json: async () => ({ id: 'order', lineItems: [returned] }) });
  await act(async () => { await expect(mutate.mutateAsync(returnRequest)).resolves.toEqual(returned); });
  expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: 'Success' }));
});
test.each(['workflowState', 'activeOwnerJobId', 'activeOwnerStationKey', 'activeOwnerStepKey'])('Prepress return rejects unconfirmed %s', async field => {
  (apiFetch as jest.Mock).mockResolvedValueOnce({ ok: true, json: async () => ({ ...returned, prepressReturnWorkflow: prepressWorkflow }) })
    .mockResolvedValueOnce({ ok: true, json: async () => ({ id: 'order', lineItems: [{ ...returned, [field]: 'stale' }] }) });
  await act(async () => { await expect(mutate.mutateAsync(returnRequest)).rejects.toMatchObject({ code: 'ROUTING_SAVE_UNCONFIRMED' }); });
  expect(toast).not.toHaveBeenCalledWith(expect.objectContaining({ title: 'Success' }));
});
test('started-work rejection is shown without success or an extra save', async () => {
  (apiFetch as jest.Mock).mockResolvedValueOnce({ ok: false, status: 409, json: async () => ({ message: 'Production has a recorded start. Open in Production.', code: 'RETURN_TO_PREPRESS_STARTED' }) });
  await act(async () => { await expect(mutate.mutateAsync(returnRequest)).rejects.toThrow('recorded start'); });
  expect(apiFetch).toHaveBeenCalledTimes(1);
  expect(toast).not.toHaveBeenCalledWith(expect.objectContaining({ title: 'Success' }));
});

const priceCorrection = {
  id: 'line', editor: true,
  data: { expectedUpdatedAt: request.data.expectedUpdatedAt, priceOverrideMode: 'override_total_after_margin', priceOverrideValueCents: 16500 },
};
const priceReceipt = { ...line, orderId: 'order', totalPrice: '165.00' };

test('commercial corrections outside the editor return the PATCH receipt directly', async () => {
  (apiFetch as jest.Mock).mockResolvedValueOnce({ ok: true, json: async () => priceReceipt });
  await act(async () => {
    await expect(commercial.mutateAsync({ ...priceCorrection, editor: false })).resolves.toEqual(priceReceipt);
  });
  expect(apiFetch).toHaveBeenCalledTimes(1);
  expect(apiFetch).toHaveBeenCalledWith('/api/order-line-items/line/commercial-pricing',
    expect.objectContaining({ method: 'PATCH', body: JSON.stringify(priceCorrection.data) }));
});

test('commercial editor fallback patches the cached line after a read failure and skips the success toast', async () => {
  const key = orderDetailQueryKey('order');
  const existing = { ...line, totalPrice: '160.00', updatedAt: request.data.expectedUpdatedAt, specsJson: { notes: 'Keep notes' } };
  const otherLine = { ...line, id: 'other' };
  client.setQueryData(key, { id: 'order', lineItems: [existing, otherLine] });
  (apiFetch as jest.Mock).mockResolvedValueOnce({ ok: true, json: async () => priceReceipt })
    .mockResolvedValueOnce({ ok: false, status: 503 });
  await act(async () => {
    await expect(commercial.mutateAsync(priceCorrection)).resolves.toEqual({ ...priceReceipt, refreshFailed: true });
  });
  expect(client.getQueryData(key)).toEqual({ id: 'order', lineItems: [{ ...existing, ...priceReceipt }, otherLine] });
  expect((apiFetch as jest.Mock).mock.calls.map(([path, options]) => [path, options.method ?? 'GET'])).toEqual([
    ['/api/order-line-items/line/commercial-pricing?view=line-editor', 'PATCH'],
    ['/api/orders/order?view=line-editor', 'GET'],
  ]);
  expect(toast).not.toHaveBeenCalled();
});

test('a successful commercial readback missing the edited line cannot fall back to the PATCH receipt', async () => {
  (apiFetch as jest.Mock).mockResolvedValueOnce({ ok: true, json: async () => priceReceipt })
    .mockResolvedValueOnce({ ok: true, json: async () => ({ id: 'order', lineItems: [] }) });
  await act(async () => {
    await expect(commercial.mutateAsync(priceCorrection)).rejects.toMatchObject({
      code: 'LINE_SAVE_UNCONFIRMED', message: 'The price was saved but readback could not be confirmed. Refresh before retrying.',
    });
  });
  expect(toast).not.toHaveBeenCalledWith(expect.objectContaining({ title: 'Pricing corrected' }));
});

test('refresh retry ignores an older sibling and only restores a cached PBV2 tree at the matching version', async () => {
  const key = orderDetailQueryKey('order');
  const savedLine = { ...line, productId: 'product', pbv2TreeVersionId: 'v1', pbv2SnapshotJson: { treeJson: { nodes: ['v1'] } } };
  const otherLine = { ...savedLine, id: 'other', updatedAt: '2026-10-28T00:00:02.000Z' };
  const existing = { id: 'order', lineItems: [savedLine, otherLine] };
  client.setQueryData(key, existing);
  const compactLine = { ...savedLine, pbv2SnapshotJson: { selected: { print: 'single' } } };
  const currentSibling = { ...compactLine, id: 'other', updatedAt: otherLine.updatedAt, pbv2TreeVersionId: 'v2' };
  (apiFetch as jest.Mock)
    .mockResolvedValueOnce({ ok: true, json: async () => ({ id: 'order', lineItems: [compactLine, { ...currentSibling, updatedAt: line.updatedAt }] }) })
    .mockResolvedValueOnce({ ok: true, json: async () => ({ id: 'order', lineItems: [compactLine, currentSibling] }) });

  await expect(retryLineEditorRead(client, 'order', 'line')).rejects.toThrow('current saved version');
  expect(client.getQueryData(key)).toEqual(existing);
  await expect(retryLineEditorRead(client, 'order', 'line')).resolves.toEqual({
    id: 'order', lineItems: [{ ...compactLine, pbv2SnapshotJson: { ...compactLine.pbv2SnapshotJson, treeJson: savedLine.pbv2SnapshotJson.treeJson } }, currentSibling],
  });
  expect((apiFetch as jest.Mock).mock.calls).toEqual(Array.from({ length: 2 }, () =>
    ['/api/orders/order?view=line-editor', { credentials: 'include', cache: 'no-store', signal: expect.any(AbortSignal) }]));
});
