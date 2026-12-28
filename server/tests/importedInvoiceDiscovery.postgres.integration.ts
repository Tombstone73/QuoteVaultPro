import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import express from 'express';
import request from 'supertest';
import { afterAll, beforeAll, expect, jest, test } from '@jest/globals';
import { inArray, sql } from 'drizzle-orm';
import { auditLogs, customers, invoices, orders, organizations, userOrganizations, users } from '@shared/schema';
import { db } from '../db';
import { listInvoicesPageForOrganization, searchStaffInvoices } from '../invoicesService';

jest.unstable_mockModule('sharp', () => ({
  default: () => { throw new Error('No image processing in invoice discovery fixtures'); },
}));

const examples = [
  { number: 15578, reference: '54254 PO - due 5/4 firm Salvat', descriptions: ['Yard signs', 'H stakes'] },
  { number: 16544, reference: 'Styrene - Revised', descriptions: ['PolyStyrene .030'] },
  { number: 14470, reference: 'Post Rd.', descriptions: ['Scotchcal vinyl', 'Intermediate Cut Vinyl'] },
  { number: 14449, reference: 'USDOT 3412501', descriptions: ['Gun Metal Grey'] },
  { number: 14515, reference: 'Urbana', descriptions: ['Truck Numbers', 'Intermediate Cut Vinyl'] },
  { number: 14878, reference: 'Rush Order', descriptions: ['Scotchcal vinyl', 'Intermediate Cut Vinyl'] },
  { number: 16529, reference: 'Braves Letters and cheer circl', descriptions: ['BRAVES LETTERS CUT TO SHAPE', 'Double Sided Cheer Circles'] },
];

type InvoicePatch = Partial<typeof invoices.$inferInsert>;
const ids = new Map<number, string>();
let org: string, foreignOrg: string, actor: string, buyer: string, foreignBuyer: string, app: express.Express;

function structuredLine(description: string, itemName = 'Synthetic product') {
  return { description, itemRef: { name: itemName }, parsedDetails: { productName: description.split('\n')[0] } };
}

async function seed(number: number, patch: InvoicePatch = {}) {
  const [row] = await db.insert(invoices).values({
    organizationId: org, customerId: buyer, invoiceNumber: number, numberCore: number,
    displayNumber: `INV-${number}`, status: 'paid', createdByUserId: actor, subtotal: '100.00', total: '100.00',
    subtotalCents: 10000, totalCents: 10000, importSource: 'quickbooks',
    importedAt: new Date(), historicalArState: 'historical_closed', isHistorical: true,
    qbInvoiceId: `fixture-qb-${number}`, qbDocNumber: String(number), ...patch,
  }).returning({ id: invoices.id });
  ids.set(number, row.id);
  return row.id;
}

beforeAll(async () => {
  const suffix = randomUUID();
  [org, foreignOrg] = (await db.insert(organizations).values([
    { name: 'Synthetic discovery tenant', slug: `discovery-${suffix}` },
    { name: 'Isolated foreign tenant', slug: `discovery-foreign-${suffix}` },
  ]).returning({ id: organizations.id })).map(row => row.id);
  [actor] = (await db.insert(users).values({ email: `${suffix}@example.test`, role: 'admin' }).returning({ id: users.id })).map(row => row.id);
  await db.insert(userOrganizations).values({ organizationId: org, userId: actor, role: 'admin' });
  const [customer, foreignCustomer, bulkCustomer] = await db.insert(customers).values([
    { organizationId: org, companyName: 'Synthetic Historical Print Customer' },
    { organizationId: foreignOrg, companyName: 'Foreign invoice discovery customer' },
    { organizationId: org, companyName: 'Generated load fixture customer' },
  ]).returning({ id: customers.id });
  buyer = customer.id;
  foreignBuyer = foreignCustomer.id;
  for (const example of examples) {
    const openAr = example.number === 16529;
    await seed(example.number, {
      customerPoNumber: example.reference,
      qbPoSource: 'custom_field_sales1',
      qbLineItemsSnapshot: example.descriptions.map(description => structuredLine(description)),
      ...(openAr && {
        status: 'billed', isHistorical: false, balanceDue: '72.00', historicalArState: 'historical_open_ar_reconciled',
        historicalArApprovedAt: new Date(), historicalArApprovedByUserId: actor, historicalArSourceBalanceCents: 7200,
        qbInvoiceId: '25803', historicalArApprovalEvidence: {
          customerId: buyer, sourceInvoiceId: '25803', sourceStatus: 'open', sourceDate: '2026-09-09',
          originalCents: 10000, remainingCents: 7200, paymentEvidence: 'quickbooks_invoice_balance',
        },
      }),
    });
  }
  const [order] = await db.insert(orders).values({
    organizationId: org, customerId: buyer, createdByUserId: actor, orderNumber: 'SYNTH-NATIVE',
    label: 'Native Order Label', poNumber: 'Native PO fallback',
  }).returning({ id: orders.id });
  await seed(20001, { orderId: order.id, importSource: null, importedAt: null, isHistorical: false,
    historicalArState: null, qbInvoiceId: null, qbDocNumber: null, status: 'billed' });
  await seed(20002, { customerPoNumber: 'Same Imported Label', qbPoSource: 'line_description',
    qbLineItemsSnapshot: [structuredLine('Same Imported Label'), structuredLine('same imported label'),
      structuredLine('Shipping'), structuredLine('Actual Second Work Line')] });
  await seed(20003, { customerPoNumber: 'Sales3 reference', qbPoSource: 'custom_field_sales3',
    qbLineItemsSnapshot: [structuredLine('SubTotal'), structuredLine('Job heading\nFull later phrase')] });
  await seed(20004, { qbLineItemsSnapshot: [
    { DetailType: 'SubTotalLineDetail', Description: 'Hidden legacy non-sale line' },
    { DetailType: 'SalesItemLineDetail', Description: ' \r\n ', SalesItemLineDetail: { ItemRef: { name: 'Retained Product Description' } } },
  ] });
  await seed(20005, { qbLineItemsSnapshot: [structuredLine('Subtotal', 'Shipping')] });
  await seed(20006, { customerPoNumber: 'Hidden extracted reference', qbPoSource: 'private_note',
    notesInternal: 'Hidden private invoice note', qbLineItemsSnapshot: [
      { description: { internalNote: 'Hidden nested object' } }, structuredLine('Public Work Title'),
    ] });
  await seed(20007, { organizationId: foreignOrg, customerId: foreignBuyer, customerPoNumber: 'Foreign Confidential Label',
    qbLineItemsSnapshot: [structuredLine('Foreign Confidential Line')] });
  await seed(20008, { customerPoNumber: 'Identical Work', qbPoSource: 'line_description',
    qbLineItemsSnapshot: [structuredLine('Identical Work', 'Identical Work'), structuredLine('identical work', 'identical work')] });

  await db.execute(sql`insert into ${invoices} (organization_id, customer_id, created_by_user_id, invoice_number,
    display_number, qb_doc_number, qb_invoice_id, status, import_source, is_historical, historical_ar_state,
    qb_line_items_snapshot, subtotal, total, subtotal_cents, total_cents)
    select ${org}, ${bulkCustomer.id}, ${actor}, 100000 + n, 'LOAD-' || n, (100000+n)::text,
      'fixture-load-' || n, 'paid', 'quickbooks', true, 'historical_closed',
      jsonb_build_array(jsonb_build_object('description','Synthetic display title ' || n),
        jsonb_build_object('description', case when n = 10000 then 'Endpoint-scale searchable later line' else 'Common synthetic second line ' || n end)),
      100, 100, 10000, 10000
    from generate_series(1,10000) as n`);

  app = express();
  app.use(express.json());
  const auth = (req: any, _res: any, next: any) => {
    req.organizationId = org;
    req.orgRole = 'admin';
    req.actorOrgRole = 'admin';
    req.user = { id: actor };
    next();
  };
  const { registerMvpInvoicingRoutes } = await import('../routes/mvpInvoicing.routes');
  const { registerSearchRoutes } = await import('../routes/search.routes');
  await registerMvpInvoicingRoutes(app, { isAuthenticated: auth, tenantContext: auth });
  registerSearchRoutes(app, { isAuthenticated: auth, tenantContext: auth });
}, 180000);

afterAll(async () => {
  const orgs = [org, foreignOrg].filter(Boolean);
  if (orgs.length) {
    await db.delete(auditLogs).where(inArray(auditLogs.organizationId, orgs));
    await db.delete(invoices).where(inArray(invoices.organizationId, orgs));
    await db.delete(orders).where(inArray(orders.organizationId, orgs));
    await db.delete(customers).where(inArray(customers.organizationId, orgs));
    await db.delete(organizations).where(inArray(organizations.id, orgs));
  }
  if (actor) await db.delete(users).where(inArray(users.id, [actor]));
});

test('historical, active and native rows use the same compact display across lists and detail', async () => {
  const list = await request(app).get('/api/invoices').query({ customerId: buyer, customerInvoiceFilter: 'all', includePaidHistorical: '1', pageSize: 50 }).expect(200);
  const rows = new Map<number, any>(list.body.data.map((row: any) => [row.invoiceNumber, row]));
  expect(rows.get(15578)).toMatchObject({ jobName: 'Yard signs', orderId: null, purchaseOrderNumber: examples[0].reference, qbPoSource: 'custom_field_sales1' });
  expect(rows.get(16529)).toMatchObject({ jobName: 'BRAVES LETTERS CUT TO SHAPE', purchaseOrderNumber: examples[6].reference, customerReceivable: { remainingCents: 7200, paymentBlockReason: null } });
  expect(rows.get(20001)).toMatchObject({ jobName: 'Native Order Label', purchaseOrderNumber: 'Native PO fallback' });
  expect(rows.get(20002)).toMatchObject({ jobName: 'Actual Second Work Line', purchaseOrderNumber: 'Same Imported Label', qbPoSource: 'line_description' });
  expect(rows.get(20003)).toMatchObject({ jobName: 'Job heading', purchaseOrderNumber: 'Sales3 reference', qbPoSource: 'custom_field_sales3' });
  expect(rows.get(20004)).toMatchObject({ jobName: 'Retained Product Description', purchaseOrderNumber: null });
  expect(rows.get(20005)).toMatchObject({ jobName: null, purchaseOrderNumber: null });
  expect(rows.get(20006)).toMatchObject({ jobName: 'Public Work Title', purchaseOrderNumber: null });
  expect(rows.get(20008)).toMatchObject({ jobName: null, purchaseOrderNumber: 'Identical Work' });
  expect(list.body.data.every((row: any) => !('qbLineItemsSnapshot' in row))).toBe(true);
  const detail = await request(app).get(`/api/invoices/${ids.get(16529)}`).expect(200);
  expect(detail.body.data.importedInvoiceDiscovery).toEqual({ reference: examples[6].reference, referenceSource: 'custom_field_sales1', jobDescription: 'BRAVES LETTERS CUT TO SHAPE' });
  expect(detail.body.data.importedQuickBooksLineItems.map((row: any) => row.description)).toEqual(examples[6].descriptions);
  const privateDetail = await request(app).get(`/api/invoices/${ids.get(20006)}`).expect(200);
  expect(privateDetail.body.data.importedInvoiceDiscovery).toMatchObject({ reference: null, jobDescription: 'Public Work Title' });
});

test.each([
  ['54254', 15578], ['H stakes', 15578], ['Styrene', 16544], ['Post Rd', 14470],
  ['USDOT 3412501', 14449], ['Urbana', 14515], ['Truck Numbers', 14515], ['Rush Order', 14878],
  ['Cheer Circles', 16529], ['BRAVES', 16529], ['16544', 16544],
  ['Synthetic Historical Print Customer', 15578], ['Retained Product Description', 20004], ['Full later phrase', 20003],
] as const)('finds %s through both lists and the staff global search', async (search, number) => {
  const [globalList, customerList, shortcut] = await Promise.all([
    request(app).get('/api/invoices').query({ search, pageSize: 50 }),
    request(app).get('/api/invoices').query({ search, customerId: buyer, customerInvoiceFilter: 'all', includePaidHistorical: '1', pageSize: 50 }),
    request(app).get('/api/search').query({ q: search }),
  ]);
  for (const response of [globalList, customerList, shortcut]) expect(response.status).toBe(200);
  expect(globalList.body.data.map((row: any) => row.id)).toContain(ids.get(number));
  expect(customerList.body.data.map((row: any) => row.id)).toContain(ids.get(number));
  if (search === 'Synthetic Historical Print Customer') {
    expect(shortcut.body.invoices).toHaveLength(5);
    expect(shortcut.body.invoices.every((row: any) => row.subtitle.includes(search))).toBe(true);
  } else {
    expect(shortcut.body.invoices.map((row: any) => row.id)).toContain(ids.get(number));
  }
});

test('filtering occurs before pagination and keeps selection and tenant restrictions', async () => {
  const page = (number: number) => request(app).get('/api/invoices').query({
    search: 'Intermediate Cut Vinyl', pageSize: 1, page: number, sortBy: 'invoiceNumber', sortDir: 'asc',
  }).expect(200);
  const first = await page(1), third = await page(3);
  expect(first.body.pagination).toMatchObject({ totalCount: 3, totalPages: 3 });
  expect(first.body.data[0].id).toBe(ids.get(14470));
  expect(third.body.data[0].id).toBe(ids.get(14878));
  const jobOrder = await request(app).get('/api/invoices').query({ customerId: buyer, customerInvoiceFilter: 'paid',
    search: 'Intermediate Cut Vinyl', sortBy: 'jobOrder', sortDir: 'asc', pageSize: 5 }).expect(200);
  expect(jobOrder.body.data.map((row: any) => row.jobName)).toEqual(['Scotchcal vinyl', 'Scotchcal vinyl', 'Truck Numbers']);
  const column = await request(app).get('/api/invoices').query({ jobName: 'H stakes', purchaseOrderNumber: '54254' }).expect(200);
  expect(column.body.data.map((row: any) => row.id)).toEqual([ids.get(15578)]);
  const excluded = await request(app).get('/api/invoices').query({ search: 'H stakes', includePaidHistorical: '0' }).expect(200);
  expect(excluded.body.data).toEqual([]);
  const matching = await request(app).get('/api/invoices/customer-payment/matching').query({ customerId: buyer, filter: 'outstanding_ar', search: 'Cheer Circles' }).expect(200);
  expect(matching.body.data).toEqual([{ invoiceId: ids.get(16529), remainingCents: 7200, currency: 'USD' }]);
  for (const search of ['Hidden extracted reference', 'Hidden private invoice note', 'Hidden legacy non-sale line', 'Hidden nested object', 'Foreign Confidential']) {
    const list = await request(app).get('/api/invoices').query({ search }).expect(200);
    const shortcut = await request(app).get('/api/search').query({ q: search }).expect(200);
    expect(list.body.data).toEqual([]);
    expect(shortcut.body.invoices).toEqual([]);
  }
  await request(app).get(`/api/invoices/${ids.get(20007)}`).expect(404);
});

test('searches 10,000 imports before limiting the payload, with measured loopback timings', async () => {
  // A match in the last generated row verifies lookup beyond visible pages.
  const find = 'Endpoint-scale searchable later line';
  const samples: Array<{ shortcutMs: number; listMs: number }> = [];
  for (let iteration = 0; iteration < 4; iteration++) {
    const shortcutStart = performance.now();
    const shortcut = await searchStaffInvoices(org, find);
    const listStart = performance.now();
    const list = await listInvoicesPageForOrganization({ organizationId: org, search: find, includePaidHistorical: true, includeSummary: true, limit: 25 });
    const end = performance.now();
    expect(shortcut.map(row => row.invoiceNumber)).toEqual([110000]);
    expect(list.items.map(row => row.invoiceNumber)).toEqual([110000]);
    expect(list.totalCount).toBe(1);
    if (iteration > 0) samples.push({ shortcutMs: Math.round(listStart - shortcutStart), listMs: Math.round(end - listStart) });
  }
  expect(await searchStaffInvoices(org, 'Common synthetic second line')).toHaveLength(5);
  console.info('Imported invoice discovery loopback timing (10,000 generated invoices)', samples);
}, 60000);
