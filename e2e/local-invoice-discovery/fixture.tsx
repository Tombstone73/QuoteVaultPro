import React from 'react';
import { createRoot } from 'react-dom/client';
import { Link, MemoryRouter, Route, Routes } from 'react-router-dom';
import { QueryClientProvider } from '@tanstack/react-query';
import { normalizeInvoiceAccountingDisplay } from '@shared/invoiceAccountingDisplay';
import { AssistantWorkspaceProvider } from '@/features/assistant/AssistantWorkspaceProvider';
import { NavigationGuardProvider } from '@/contexts/NavigationGuardContext';
import { ThemeProvider } from '@/hooks/useTheme';
import { TooltipProvider } from '@/components/ui/tooltip';
import { TitanTopBar } from '@/components/layout/TitanTopBar';
import { InvoicesTable } from '@/features/customers/EnhancedCustomerView';
import InvoiceDetail from '@/pages/invoice-detail';
import Invoices from '@/pages/invoices';
import { queryClient } from '@/lib/queryClient';
import '@/index.css';

const user = { id: 'fixture-staff', role: 'admin', isAdmin: true, lastActiveOrgId: 'fixture-org' };
const customerId = 'fixture-customer';
const customerName = 'Synthetic Print Customer';
const descriptions = ['BRAVES LETTERS CUT TO SHAPE', 'Double Sided Cheer Circles'];
const reference = 'Braves Letters and cheer circl';
const accountingInputs = {
  customerId, status: 'paid', totalCents: 7200, total: '72.00', amountPaid: '0.00',
  historicalArState: 'historical_closed', importSource: 'quickbooks', isHistorical: true,
};
const imported = {
  ...accountingInputs, ...normalizeInvoiceAccountingDisplay(accountingInputs),
  id: 'fixture-import', invoiceNumber: 16529, displayNumber: '16529', numberCore: 16529,
  orderId: null, importedAt: '2026-12-17T16:15:45Z', qbDocNumber: '16529', qbInvoiceId: '25803',
  customerPoNumber: reference, qbPoSource: 'custom_field_sales1', purchaseOrderNumber: reference,
  jobName: descriptions[0], companyName: customerName, customerName,
  issueDate: '2026-09-09T12:00:00Z', createdAt: '2026-12-17T16:15:45Z', currency: 'USD',
  customerReceivable: { remainingCents: 0, currency: 'USD', dueDate: null, daysOverdue: null, paymentBlockReason: 'Already paid.' },
};
const native = {
  ...imported, ...normalizeInvoiceAccountingDisplay({ status: 'billed', totalCents: 7200, balanceDue: '72.00' }),
  id: 'fixture-native', invoiceNumber: 11111, displayNumber: 'INV-11111', status: 'billed',
  importSource: null, importedAt: null, historicalArState: null, qbPoSource: null, qbInvoiceId: null,
  orderId: 'fixture-order', orderNumber: 'ORD-11111',
  jobName: 'Native Order Label', purchaseOrderNumber: 'Native PO', customerPoNumber: 'Native PO',
  customerReceivable: { remainingCents: 7200, currency: 'USD', dueDate: null, daysOverdue: null, paymentBlockReason: null },
};
const rows = [imported, native];

// Browser coverage exercises the actual components against synthetic HTTP.
// The PostgreSQL integration suite separately verifies real search and projection.
const originalFetch = window.fetch.bind(window);
window.fetch = async (input, init) => {
  const url = new URL(typeof input === 'string' ? input : input instanceof Request ? input.url : input.toString(), location.origin);
  if (url.origin !== location.origin) throw new Error('Invoice fixture blocks external requests');
  if (!url.pathname.startsWith('/api/')) return originalFetch(input, init);
  if ((init?.method || 'GET') !== 'GET') throw new Error('Invoice fixture only supports read requests');
  if (url.pathname === '/api/auth/session') return Response.json({ authenticated: true, user });
  if (url.pathname === '/api/me/orgs') return Response.json({ success: true, data: { orgs: [{ id: user.lastActiveOrgId, name: 'Synthetic', slug: 'synthetic', role: 'admin' }], lastActiveOrgId: user.lastActiveOrgId } });
  if (url.pathname === '/api/system/environment') return Response.json({ success: true, data: {
    appRuntime: 'local', apiRuntime: 'local', databaseRuntime: 'local', databaseLabel: 'Synthetic fixture',
    migrationRunsOnStartup: false, canMutateSharedDevData: false,
    buildFingerprint: { gitSha: null, buildId: null, operatorArchitectureVersion: 'fixture' },
  } });
  if (url.pathname === '/api/invoices/bulk-action-permissions') return Response.json({ data: { send: false, markSent: false, approve: false, payment: true } });
  if (url.pathname === '/api/invoices/customer-payment/matching') return Response.json({ data: [{ invoiceId: native.id, remainingCents: 7200, currency: 'USD' }] });
  if (url.pathname === '/api/invoices') {
    const search = url.searchParams.get('search')?.toLowerCase();
    const data = rows.filter(row => !search || [row.jobName, row.purchaseOrderNumber, row.displayNumber,
      ...(row.id === imported.id ? descriptions : [])].some(value => value.toLowerCase().includes(search)));
    return Response.json({ success: true, data, customerReceivableTotals: [],
      summary: { totalInvoices: data.length, totalOutstandingCents: 7200, overdueCount: 0, paidThisMonthCents: 0 },
      pagination: { page: 1, pageSize: 50, totalCount: data.length, totalPages: 1 } });
  }
  if (url.pathname === '/api/search') {
    const query = url.searchParams.get('q')?.toLowerCase();
    const isMatch = query && [reference, ...descriptions].some(value => value.toLowerCase().includes(query));
    return Response.json({ customers: [], contacts: [], orders: [], quotes: [], jobs: [], invoices: isMatch
      ? [{ id: imported.id, title: 'Invoice 16529', subtitle: reference, url: '/invoices/fixture-import' }] : [] });
  }
  if (url.pathname === '/api/invoices/fixture-import') {
    return Response.json({
      success: true,
      data: {
        invoice: imported, customer: { id: customerId, companyName: customerName }, lineItems: [], payments: [],
        importedInvoiceDiscovery: { reference, referenceSource: imported.qbPoSource, jobDescription: imported.jobName },
        importedQuickBooksLineItems: descriptions.map((description, lineNum) => ({ description, lineNum, quantity: 1, amount: 36 })),
      },
    });
  }
  return Response.json({ success: true, data: [] });
};

function CustomerInvoices() {
  const [search, setSearch] = React.useState('');
  return <>
    <label>Search customer invoices<input value={search} onChange={event => setSearch(event.target.value)} /></label>
    <InvoicesTable customerId={customerId} customerName={customerName} searchQuery={search} statusFilter="all" />
  </>;
}

createRoot(document.getElementById('root')!).render(
  <ThemeProvider><QueryClientProvider client={queryClient}><MemoryRouter initialEntries={['/invoices']}>
    <NavigationGuardProvider><AssistantWorkspaceProvider><TooltipProvider>
      <TitanTopBar />
      <nav className="flex gap-4 px-4">
        <Link to="/invoices">Accounting invoices fixture</Link>
        <Link to="/customers/fixture-customer">Customer invoices fixture</Link>
      </nav>
      <Routes>
        <Route path="/invoices" element={<Invoices />} />
        <Route path="/invoices/:id" element={<InvoiceDetail />} />
        <Route path="/customers/:id" element={<CustomerInvoices />} />
      </Routes>
    </TooltipProvider></AssistantWorkspaceProvider></NavigationGuardProvider>
  </MemoryRouter></QueryClientProvider></ThemeProvider>,
);
