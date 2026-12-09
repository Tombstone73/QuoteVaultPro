export const routes = [
  { pathname: '/materials', heading: 'Materials', ready: 'QA Material 001' },
  { pathname: '/vendors', heading: 'Vendors', ready: 'Synthetic Supplier' },
  { pathname: '/purchase-orders', heading: 'Purchase Orders', ready: 'QA-PO-001' },
  { pathname: '/payments', heading: 'Payments', ready: 'QA-PAY-001' },
  { pathname: '/settings/integrations', heading: 'Integrations', ready: 'Sync customers, invoices, and orders with QuickBooks', settings: true },
  { pathname: '/system/admin', heading: 'Dashboard' },
  { pathname: '/settings/customer-portal', heading: 'Customer Portal', settings: true },
  { pathname: '/mini-apps/ink-master', heading: 'Ink Master' },
];

const date = '2026-11-25T12:00:00.000Z';
const envelope = data => ({ success: true, data });
const pagination = { page: 1, pageSize: 50, totalCount: 1, totalPages: 1 };
const org = { id: 'qa-org', name: 'Synthetic Workspace Company', slug: 'qa-org', role: 'owner' };
const vendor = { id: 'qa-vendor', name: 'Synthetic Supplier', email: 'vendor@example.invalid', paymentTerms: 'Net 30', isActive: true, createdAt: date, updatedAt: date };
const materials = Array.from({ length: 76 }, (_, index) => {
  const number = String(index + 1).padStart(3, '0');
  return {
    id: `qa-material-${number}`, name: `QA Material ${number}`, sku: `QA-STOCK-${number}`,
    type: 'sheet', materialForm: 'sheet', inventoryUnit: 'sheet', unitOfMeasure: 'sheet', width: '48', height: '96',
    stockQuantity: '750', minStockAlert: '10', costPerUnit: '37.50', isActive: true,
    preferredVendorId: vendor.id, preferredVendorName: vendor.name,
    createdAt: date, updatedAt: date,
  };
});
const purchaseOrder = {
  id: 'qa-po', poNumber: 'QA-PO-001', vendorId: vendor.id, vendorName: vendor.name, vendor,
  version: 1, revision: 1, status: 'draft', subtotal: '150.00', tax: '0.00', grandTotal: '150.00', issueDate: date, createdAt: date, updatedAt: date,
};
const payment = {
  id: 'qa-payment', customerName: 'Synthetic Buyer', method: 'check', provider: 'manual', status: 'succeeded',
  appliedAt: date, reference: 'QA-PAY-001', amountCents: 15000, allocations: [],
};
const queueItem = {
  id: 'qa-qb', resourceType: 'invoice', displayNumber: 'QA-QB-001', customerName: 'Synthetic Buyer',
  queueState: 'unsynced', eligibility: 'queueable', eligible: true, amountCents: 15000,
  status: 'open', syncStatus: 'unsynced', accountingUpdatedAt: date,
};

const fixtureResponses = {
  '/api/me/orgs': envelope({ orgs: [org], lastActiveOrgId: org.id }),
  '/api/organization/current': org,
  '/api/organization/preferences': { sidebar: { showOperationalBadges: false } },
  '/api/inbound-orders/email-settings': envelope(null),
  '/api/internal/portal-follow-ups': envelope({ unresolvedCount: 0, items: [] }),
  '/api/tools/bulk-file-renamer/status': { enabled: false },
  '/api/system/environment': envelope({ appRuntime: 'local', apiRuntime: 'local', databaseRuntime: 'unknown', databaseLabel: 'No database (synthetic fixture)', canMutateSharedDevData: false, migrationRunsOnStartup: false, warningMessage: null, buildFingerprint: { gitSha: null, buildId: null, environment: 'local', operatorArchitectureVersion: 'fixture' } }),
  '/api/assistant/capabilities': envelope({ enabled: false, conversationsEnabled: false, toolsEnabled: false }),
  '/api/payment-settings': envelope({ stripeEnabled: false, epsEnabled: false }),
  '/api/materials': envelope(materials),
  '/api/materials/low-stock': envelope([]),
  '/api/material-families': envelope([]),
  '/api/vendors': envelope([vendor]),
  '/api/vendors/qa-vendor': envelope({ ...vendor, name: 'Synthetic Supplier With a Long Vendor Name', email: `${'vendor'.repeat(12)}@example.invalid`, website: `https://example.invalid/${'vendor'.repeat(24)}` }),
  '/api/purchase-orders': envelope([purchaseOrder]),
  '/api/payments': envelope({ rows: [payment], summary: { totalPayments: 1, totalCollectedCents: 15000 }, pagination, timezone: 'UTC' }),
  '/api/integrations/quickbooks/status': envelope({ connected: false }),
  '/api/integrations/quickbooks/jobs': envelope([]),
  '/api/integrations/stripe/status': envelope({ connected: false }),
  '/api/integrations/quickbooks/queue/items': envelope({ items: [queueItem], total: 1, ...pagination }),
  '/api/integrations/quickbooks/queue': envelope({ invoices: { unsynced: 1, pending: 0, failed: 0, synced: 0 }, payments: { unsynced: 0, pending: 0, failed: 0, synced: 0 } }),
  '/api/customer-portal-onboarding/companies': envelope({ rows: [], summary: {} }),
  '/api/customer-portal-onboarding/batches': envelope([]),
  '/api/mini-apps/ink-master/printers': envelope([]),
  '/api/mini-apps/ink-master/specs': envelope([]),
  '/api/orders': { items: [], total: 0, page: 1, pageSize: 50 },
  '/api/products': [],
  '/api/product-types': [],
  '/api/customers': [],
  '/api/quotes/pending-approvals/count': { count: 0 },
  '/api/portal/me': envelope({
    userId: 'qa-portal', customerId: 'qa-customer', customerName: 'Synthetic Buyer', portalEmail: 'portal@example.invalid',
    accountPricing: { supported: false, unsupportedFields: [] }, permissions: { canViewOrders: true, canViewInvoices: true, canViewQuotes: true },
  }),
  '/api/portal/dashboard': envelope({
    summary: { openInvoiceCount: 0, outstandingBalance: 0, activeOrderCount: 0, quotesNeedingAction: 0, proofsAwaitingApproval: 0 },
    invoices: [], quotes: [], activeOrders: [], proofs: [], recentFiles: [], recentActivity: [],
  }),
};

export function responses(pathname, portal) {
  if (pathname === '/api/auth/session') return {
    authenticated: true,
    user: {
      id: portal ? 'qa-portal' : 'qa-staff', email: 'workspace-qa@example.invalid',
      accountType: portal ? 'PORTAL_CUSTOMER' : 'STAFF', firstName: 'Synthetic', lastName: 'Tester',
      lastActiveOrgId: org.id, role: portal ? 'customer' : 'admin', isAdmin: !portal,
    },
  };
  return fixtureResponses[pathname];
}
