import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { TextEncoder, TextDecoder } from 'node:util';
import { expect, jest, test } from '@jest/globals';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { projectPaymentReceipt, type PaymentReceipt } from '@shared/paymentReceiptHistory';

Object.assign(globalThis,{TextEncoder,TextDecoder,IS_REACT_ACT_ENVIRONMENT:true});
const {MemoryRouter}=require('react-router-dom');
const {WorkspaceBoundary}=require('@/contexts/WorkspaceContext');
const {WorkspaceLinkActions}=require('@/features/workspaces/WorkspaceLinkActions');
jest.mock('@/hooks/useOrders', () => ({ orderTimelineQueryKey: (id: string) => ['timeline', id] }));
jest.mock('@/components/TimelinePanel.module.css', () => ({ messageClamp2: 'message-clamp' }));
const {TimelinePanel}=require('@/components/TimelinePanel');
const {PaymentReceiptDialog, PaymentReceiptView}=require('./PaymentReceiptView');
jest.mock('@/lib/queryClient',()=>({apiFetch:(...args:any[])=>(fetch as any)(...args)}));
jest.mock('@/components/CustomerSelect',()=>({CustomerSelect:()=> <div>Customer filter</div>}));
const {PaymentReceiptDetails}=require('./PaymentReceiptDetails');
const {default:FinancePage}=require('@/pages/finance');
const {default:TransactionsTab}=require('@/features/customers/TransactionsTab');
const receipt=projectPaymentReceipt({id:'batch-receipt',batchId:'receipt',creditId:null,paymentId:null,appliedAt:'2026-06-15T14:30:00Z',amountCents:50000,retainedCents:50000,method:'other',provider:'manual',status:'succeeded',reference:'CashApp-REF',notes:'Cash App',customerId:'customer-1',customerName:'Test Buyer',linkageWarning:null,allocations:[20000,17500,12500].map((amountCents,i)=>({paymentId:`payment-${i}`,invoiceId:`invoice-${i}`,invoiceNumber:`INV-${i}`,amountCents,status:'succeeded',reference:null,orderId:null,orderNumber:null,jobName:null}))});
const history={rows:[receipt],summary:{totalPayments:1,totalCollectedCents:50000},pagination:{page:1,pageSize:50,totalCount:1,totalPages:1},timezone:'America/New_York'};
const transactions={rows:[{id:receipt.id,date:receipt.appliedAt,type:'payment',referenceNumber:receipt.reference,description:receipt.notes,status:'succeeded',amount:'500.00',method:'other',linkId:null,linkType:null,receipt}],summary:{invoicedTotal:'500.00',paidTotal:'500.00',refundedTotal:'0',openBalance:'0',creditsTotal:'0'},pagination:{total:1,page:1,pageSize:50,totalPages:1,hasNextPage:false,hasPreviousPage:false}};
async function mount(content:React.ReactNode, initialEntry = "/"){const client=new QueryClient({defaultOptions:{queries:{retry:false}}});const host=document.createElement('div');document.body.append(host);const root=createRoot(host);await act(async()=>root.render(<MemoryRouter initialEntries={[initialEntry]}><QueryClientProvider client={client}>{content}</QueryClientProvider></MemoryRouter>));await act(async()=>{await new Promise(resolve=>setTimeout(resolve,25));});return {host,close:()=>{act(()=>root.unmount());client.clear();host.remove();}};}

test('shared receipt disclosure has one original amount, canonical invoice links and allocation statuses',async()=>{const view=await mount(<PaymentReceiptDetails receipt={receipt}/>);try{expect(view.host.querySelector('details')!.open).toBe(false);expect(view.host.querySelector('summary')!.textContent).toContain('3 invoice allocations');expect(view.host.querySelectorAll('a')).toHaveLength(3);expect(view.host.querySelector('a')!.getAttribute('href')).toBe('/invoices/invoice-0');expect(view.host.textContent).toContain('$200.00');expect(view.host.textContent).toContain('$175.00');expect(view.host.textContent).toContain('$125.00');expect(view.host.textContent).toContain('Unapplied: $0.00');}finally{view.close();}});

test('linked partial refund retains one invoice count and does not invent unapplied money',async()=>{
 const original=receipt.allocations[0];
 const value=projectPaymentReceipt({...receipt,amountCents:20000,retainedCents:20000,allocations:[original,{...original,paymentId:'refund',status:'refunded',originalPaymentId:original.paymentId,amountCents:2500}]});
 const view=await mount(<PaymentReceiptDetails receipt={value}/>);
 try{expect(view.host.querySelector('summary')!.textContent).toBe('1 invoice allocation · $200.00 allocated · $25.00 refunded');expect(view.host.textContent).toContain('Unapplied: $0.00');expect(view.host.textContent).not.toContain('Requires review');expect(view.host.querySelectorAll('a')).toHaveLength(2);}finally{view.close();}
});

test.each(['customer','global'])('%s history uses the shared grouped disclosure and server totals',async screen=>{global.fetch=jest.fn<typeof fetch>().mockResolvedValue({ok:true,json:async()=>screen==='customer'?transactions:{success:true,data:history}} as Response);const view=await mount(screen==='customer'?<TransactionsTab customerId="customer-1" customer={{companyName:'Test Buyer'} as any}/>:<FinancePage/>);try{expect(view.host.querySelectorAll('details')).toHaveLength(1);expect(view.host.querySelectorAll('details a')).toHaveLength(3);expect(view.host.textContent).toContain('CashApp-REF');expect(view.host.textContent).toContain('$500.00');expect(view.host.querySelector('summary')!.textContent).toContain('$500.00 allocated');expect(view.host.querySelector('button')?.disabled).not.toBe(true);}finally{view.close();}});

test.each([
 {...receipt,amountCents:55000},
 {...receipt,unappliedCents:10000},
 {...receipt,refundedCents:10000},
 {...receipt,linkageWarning:'Original receipt linkage requires review',unappliedCents:null},
])('remainder/refund/change/ambiguous history stays visible without any mutation controls',async value=>{const view=await mount(<PaymentReceiptDetails receipt={value}/>);try{expect(view.host.querySelectorAll('button')).toHaveLength(0);expect(view.host.textContent).toContain(value.amountCents>value.retainedCents?'Returned change':value.refundedCents?'Refund entries':value.linkageWarning?'Requires review':'Unapplied: $100.00');}finally{view.close();}});

const check = projectPaymentReceipt({
  ...receipt,
  id: 'batch-check-022833', amountCents: 32300, retainedCents: 32300,
  method: 'check', reference: '022833', notes: 'June check',
  allocations: [7500, 12000, 4400, 8400].map((amountCents, index) => ({
    ...receipt.allocations[0], paymentId: 'allocation-' + index,
    invoiceId: 'invoice-' + index, invoiceNumber: ['20914', '20946', '20964', '20965'][index], amountCents,
  })),
});
const asResponse = (payload: unknown, status = 200) => ({ status, ok: status === 200, json: async () => payload }) as Response;
const checkResponse = () => asResponse({ success: true, data: { receipt: check, timezone: history.timezone } });

test('the Invoice receipt dialog shows the original amount, all Invoice links and the exact Payments workspace destination', async () => {
  const navigate = jest.fn();
  const openWorkspace = jest.fn();
  const close = jest.fn();
  const path = '/invoices/invoice-3';
  global.fetch = jest.fn<typeof fetch>().mockResolvedValue(checkResponse());
  const view = await mount(
    <WorkspaceBoundary workspaceId="invoice-3" route={{ location: { pathname: path, search: '', hash: '', key: '1', state: null } }} onNavigate={navigate}>
      <WorkspaceLinkActions navigate={navigate} openInNewTab={openWorkspace}>
        <PaymentReceiptDialog receiptId={check.id} invoiceId="invoice-3" onClose={close} />
      </WorkspaceLinkActions>
    </WorkspaceBoundary>, path,
  );
  try {
    const dialog = document.querySelector('[role=dialog]')!;
    expect(dialog.textContent).toContain('Check #022833 · $323.00 total');
    expect(dialog.textContent).toContain('June check');
    expect(dialog.textContent).toContain('$84.00');
    expect([...dialog.querySelectorAll('li a')].map(link => [link.textContent, link.getAttribute('href')])).toEqual(
      check.allocations.map(row => ['Invoice ' + row.invoiceNumber, '/invoices/' + row.invoiceId]),
    );
    expect(fetch).toHaveBeenCalledWith('/api/payments/receipts/' + check.id + '?invoiceId=invoice-3', expect.anything());
    const open = [...dialog.querySelectorAll('a')].find(link => link.textContent === 'Open in Payments')!;
    expect(open.getAttribute('href')).toBe('/payments?receipt=' + check.id);
    act(() => open.click());
    expect(openWorkspace).toHaveBeenCalledWith('/payments?receipt=' + check.id);
    expect(navigate).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
  } finally { view.close(); }
});

test('Payments resolves a directly opened receipt independently of filters and handles an unavailable receipt', async () => {
  const fetcher = jest.fn<typeof fetch>().mockImplementation(async path => {
    const url = String(path);
    if (url === '/api/payments/receipts/' + check.id) return checkResponse();
    if (url.startsWith('/api/payments/receipts/')) return asResponse({}, 404);
    return asResponse({ success: true, data: { ...history, rows: [] } });
  });
  global.fetch = fetcher;
  const path = '/payments?receipt=' + check.id + '&search=unrelated&datePreset=today';
  const opened = await mount(<FinancePage />, path);
  try {
    expect(opened.host.textContent).toContain('Check #022833 · $323.00 total');
    expect(opened.host.textContent).toContain('No payments found');
    expect(opened.host.querySelectorAll('[aria-label="Invoice allocations"] a')).toHaveLength(4);
    expect(fetcher.mock.calls.some(([url]) => String(url).startsWith('/api/payments?search=unrelated&datePreset=today&'))).toBe(true);
    expect(fetcher.mock.calls.some(([url]) => String(url).startsWith('/api/payments?') && String(url).includes('receipt='))).toBe(false);
  } finally { opened.close(); }
  const missing = await mount(<FinancePage />, '/payments?receipt=batch-missing');
  try { expect(missing.host.textContent).toContain('Payment receipt unavailable.'); }
  finally { missing.close(); }
});

test('only native Timeline payment events for this Invoice with a verified receipt open it', async () => {
  const onOpen = jest.fn();
  const native = {
    id: 'payment:allocation-3', occurredAt: check.appliedAt, actorName: 'Test Collector',
    entityType: 'payment', eventType: 'applied', message: 'Applied $84.00 to Invoice #20965',
    metadata: { invoiceId: 'invoice-3', paymentId: 'allocation-3' },
  };
  global.fetch = jest.fn<typeof fetch>().mockResolvedValue(asResponse({ data: [
    native,
    { ...native, id: 'legacy-log', message: 'Historical payment with matching amount' },
    { ...native, id: 'payment:allocation-2', metadata: { invoiceId: 'invoice-2', paymentId: 'allocation-2' } },
    { ...native, id: 'payment:unlinked', metadata: { invoiceId: 'invoice-3', paymentId: 'unlinked' } },
  ] }));
  const links = new Map(check.allocations.map(row => [row.paymentId, { id: check.id, reference: check.reference }]));
  const view = await mount(<TimelinePanel invoiceId="invoice-3" paymentReceipts={links} onOpenPaymentReceipt={onOpen} />);
  try {
    expect(view.host.textContent).toContain(native.message);
    expect(view.host.textContent).toContain('Historical payment with matching amount');
    const actions = [...view.host.querySelectorAll('button')].filter(button => button.textContent === 'View Payment Receipt');
    expect(actions).toHaveLength(1);
    act(() => actions[0].click());
    expect(onOpen).toHaveBeenCalledWith(check.id);
  } finally { view.close(); }
});

test('an individual credit application is shown as customer credit and retains recorded void information', async () => {
  const credit = { ...check, id: 'payment-credit', batchId: null, provider: 'customer_credit', reference: null,
    allocations: [{ ...check.allocations[3], status: 'voided' }], amountCents: 8400, retainedCents: 8400, allocatedCents: 0 };
  global.fetch = jest.fn<typeof fetch>().mockResolvedValue(asResponse({ success: true, data: { receipt: credit, timezone: history.timezone } }));
  const view = await mount(<PaymentReceiptView receiptId={credit.id} />);
  try {
    expect(view.host.textContent).toContain('Customer credit application');
    expect(view.host.textContent).toContain('Applied from the customer credit balance.');
    expect(view.host.textContent).toContain('Voided or reversed amount: $84.00');
  } finally { view.close(); }
});
