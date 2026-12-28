import express from 'express';
import request from 'supertest';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { expect, test } from '@jest/globals';
import { eq } from 'drizzle-orm';
import { db } from '../db';
import * as schema from '@shared/schema';
import { registerOrderRoutes } from '../routes/orders.routes';
import { registerQuoteRoutes } from '../routes/quotes.routes';
import { priceLineItem } from '../services/pricing/PricingService';
import { createInvoiceFromOrderInTransaction } from '../invoicesService';

test('Order Details saves measured sparse edits through the browser and persists canonical pricing', async () => {
  const suffix = randomUUID();
  const [org] = await db.insert(schema.organizations).values({ name: 'Line edit fixture', slug: suffix }).returning();
  const [actor] = await db.insert(schema.users).values({ email: suffix + '@example.invalid', role: 'admin' }).returning();
  const [customer] = await db.insert(schema.customers).values({ organizationId: org.id, companyName: 'Fixture buyer' }).returning();
  const [product] = await db.insert(schema.products).values({
    organizationId: org.id, name: 'Fixture panel', description: 'Synthetic panel', measurementMode: 'dimensions', isTaxable: false, requiresProductionJob: false,
  } as any).returning();
  const [tree] = await db.insert(schema.pbv2TreeVersions).values({
    organizationId: org.id, productId: product.id, status: 'ACTIVE', schemaVersion: 2,
    treeJson: { schemaVersion: 2, rootNodeIds: ['finish'], nodes: {
      finish: { id: 'finish', label: 'Finish', kind: 'question', input: { type: 'select', required: false, selectionKey: 'finish', constraints: { select: { allowEmpty: true } } },
        choices: [{ id: 'gloss', value: 'gloss', label: 'Gloss' }, { id: 'matte', value: 'matte', label: 'Matte' }] },
      ...Object.fromEntries(Array.from({ length: 40 }, (_, index) => {
        const id = 'configuration-' + index;
        return [id, { id, kind: 'question', label: 'Optional finish ' + index, input: { type: 'select', selectionKey: id, required: false },
          choices: Array.from({ length: 4 }, (_, n) => ({ id: 'choice-' + n, value: 'choice-' + n, label: 'Finish specification '.repeat(3) + n })) }];
      })),
    }, meta: { pricingV2: { base: { perSqftCents: 200 } } } },
  }).returning();
  await db.update(schema.products).set({ pbv2ActiveTreeVersionId: tree.id }).where(eq(schema.products.id, product.id));
  const priced = await priceLineItem({ organizationId: org.id, productId: product.id, quantity: 10, widthIn: 24, heightIn: 18,
    pbv2ExplicitSelections: { finish: { value: 'gloss' } }, pbv2TreeVersionIdOverride: tree.id });
  const [order] = await db.insert(schema.orders).values({
    organizationId: org.id, customerId: customer.id, createdByUserId: actor.id, orderNumber: 'LINE-EDIT', status: 'new', state: 'open', subtotal: '60', total: '60',
  }).returning();
  const [line] = await db.insert(schema.orderLineItems).values({
    orderId: order.id, productId: product.id, description: 'Fixture panel line', width: '24', height: '18', quantity: 10, unitPrice: '6', totalPrice: '60',
    status: 'new', workflowState: 'new', pbv2TreeVersionId: tree.id, pbv2SnapshotJson: priced.pbv2SnapshotJson, pricedAt: new Date('2026-12-01T12:00:00Z'),
    optionSelectionsJson: { schemaVersion: 2, selected: { finish: { value: 'gloss' } } }, selectedOptions: priced.pbv2SnapshotJson.selectedOptions,
  }).returning();
  const invoice = await db.transaction(tx => createInvoiceFromOrderInTransaction(tx, org.id, order.id, actor.id, { terms: 'net_30' }));
  const readInvoice = async () => (await db.select().from(schema.invoices).where(eq(schema.invoices.id, invoice.id)))[0];
  const app = express();
  app.use(express.json());
  const authenticate: express.RequestHandler = (req, _res, next) => {
    Object.assign(req, { organizationId: org.id, orgRole: 'admin', user: { id: actor.id, role: 'admin', accountType: 'INTERNAL_USER' } }); next();
  };
  await registerOrderRoutes(app, { isAuthenticated: authenticate, tenantContext: authenticate, isAdmin: authenticate, isAdminOrOwner: authenticate });
  registerQuoteRoutes(app, { isAuthenticated: authenticate, tenantContext: authenticate, isAdmin: authenticate });
  app.get('/api/products', (_req, res) => res.json([{ ...product, pbv2ActiveTreeVersionId: tree.id }]));
  app.get('/api/products/:id/pbv2/tree', (_req, res) => res.json({ data: { active: { treeJson: tree.treeJson, id: tree.id } } }));
  const mode = process.env.SPARSE_LINE_BROWSER;
  if (mode) {
    const listener = app.listen(0, '127.0.0.1');
    try {
      await new Promise<void>((resolve, reject) => { listener.once('listening', resolve); listener.once('error', reject); });
      const address = listener.address();
      if (!address || typeof address === 'string') throw new Error('Missing loopback fixture address');
      const { stdout } = await promisify(execFile)(process.execPath, [
        'e2e/local-workspace-page-width/verify-order-line-sparse-edit.mjs', String(address.port), order.id, product.id, mode,
      ], { timeout: 170_000 });
      console.log(stdout.trim());
    } finally { listener.close(); }
  } else {
    await request(app).patch('/api/order-line-items/' + line.id).send({ expectedUpdatedAt: line.updatedAt.toISOString(), quantity: 12 }).expect(200);
  }
  const [saved] = await db.select().from(schema.orderLineItems).where(eq(schema.orderLineItems.id, line.id));
  expect(saved).toMatchObject({ quantity: 12, totalPrice: '72.00', pbv2TreeVersionId: tree.id });
  expect(Number((await db.select().from(schema.orders).where(eq(schema.orders.id, order.id)))[0].total)).toBe(72);
  expect(await readInvoice()).toMatchObject({ totalCents: 7200 });
  expect(await db.select().from(schema.invoiceLineItems).where(eq(schema.invoiceLineItems.invoiceId, invoice.id)))
    .toEqual([expect.objectContaining({ orderLineItemId: line.id, quantity: expect.anything() })]);
  if (mode === 'baseline') return;

  const linePath = '/api/order-line-items/' + line.id;
  const readLine = async () => (await db.select().from(schema.orderLineItems).where(eq(schema.orderLineItems.id, line.id)))[0];
  const patch = (body: object, version = saved.updatedAt) => request(app).patch(linePath + '?view=line-editor')
    .send({ expectedUpdatedAt: version.toISOString(), ...body });

  if (!mode) expect(saved.optionSelectionsJson).toMatchObject({ selected: { finish: { value: 'gloss' } } });
  if (mode) {
    expect(saved.description).toBe('Staff description correction');
    expect(saved.overridePriceCents).toBeNull();
    const finish = saved.optionSelectionsJson?.selected?.finish;
    expect(finish == null || finish.value === '').toBe(true);
  }

  const metadataResult = await patch({ description: '', productionNotes: 'Face up', useSameArtworkBothSides: false }).expect(200);
  expect(metadataResult.body).not.toHaveProperty('pbv2SnapshotJson');
  const metadata = await readLine();
  expect(metadata).toMatchObject({ description: '', specsJson: { notes: '', lineItemNotes: { descLong: 'Face up' }, artworkSideAssignment: { useSameArtworkBothSides: false } },
    pricedAt: saved.pricedAt, pbv2SnapshotJson: saved.pbv2SnapshotJson, totalPrice: saved.totalPrice });
  await patch({ quantity: 13 }).expect(409);
  expect(await readLine()).toEqual(metadata);

  const targetedPrice = '/commercial-pricing?view=line-editor';
  await request(app).patch(linePath + targetedPrice).send({
    expectedUpdatedAt: metadata.updatedAt.toISOString(), priceOverrideMode: 'override_total_after_margin', priceOverrideValueCents: 0,
  }).expect(200).expect(res => expect(res.body.totalPrice).toBe(0));
  const zero = await readLine();
  expect(zero).toMatchObject({ overridePriceCents: 0, totalPrice: '0.00', pricedAt: metadata.pricedAt, pbv2SnapshotJson: metadata.pbv2SnapshotJson });
  await request(app).patch(linePath + targetedPrice).send({
    expectedUpdatedAt: metadata.updatedAt.toISOString(), priceOverrideMode: null,
  }).expect(409);
  await request(app).patch(linePath + targetedPrice).send({
    expectedUpdatedAt: zero.updatedAt.toISOString(), priceOverrideMode: null,
  }).expect(200);
  expect(await readLine()).toMatchObject({ overridePriceCents: null, totalPrice: '72.00', pricedAt: metadata.pricedAt, pbv2SnapshotJson: metadata.pbv2SnapshotJson });

  // An older line has only its saved snapshot selections. Resolve those on
  // quantity changes and ignore a legacy browser's echoed calculated fields.
  await db.update(schema.orderLineItems).set({ optionSelectionsJson: null,
    pbv2SnapshotJson: { ...priced.pbv2SnapshotJson, selections: { finish: { value: 'gloss' } } },
    pricedAt: new Date('2026-12-01T12:00:00Z'),
  }).where(eq(schema.orderLineItems.id, line.id));
  const legacy = await readLine();
  const estimate = await request(app).post(linePath + '/pricing-preview')
    .send({ expectedUpdatedAt: legacy.updatedAt.toISOString(), quantity: 14 }).expect(200);
  expect(estimate.body.linePrice).toBe(84);
  expect(estimate.body.pbv2SnapshotJson).not.toHaveProperty('treeJson');
  expect(await readLine()).toEqual(legacy);
  const oldClient = await request(app).patch(linePath).send({ expectedUpdatedAt: legacy.updatedAt.toISOString(), quantity: 14,
    unitPrice: 1, totalPrice: 1, pbv2SnapshotJson: { pricing: { totalCents: 100 } },
  }).expect(200);
  expect(oldClient.body.pbv2SnapshotJson.treeJson).toBeTruthy();
  const repriced = await readLine();
  expect(repriced).toMatchObject({ quantity: 14, unitPrice: '6.00', totalPrice: '84.00', optionSelectionsJson: { selected: { finish: { value: 'gloss' } } } });
  expect(repriced.pricedAt!.getTime()).toBeGreaterThan(legacy.pricedAt!.getTime());
  expect(Number((await db.select().from(schema.orders).where(eq(schema.orders.id, order.id)))[0].total)).toBe(84);
  expect(await readInvoice()).toMatchObject({ totalCents: 8400 });

  await db.insert(schema.payments).values({ organizationId: org.id, invoiceId: invoice.id, provider: 'manual',
    status: 'succeeded', amount: '5.00', amountCents: 500, method: 'cash', createdByUserId: actor.id });
  const protectedInvoice = await readInvoice();
  await patch({ quantity: 15 }, repriced.updatedAt).expect(200);
  expect(await readLine()).toMatchObject({ quantity: 15, totalPrice: '90.00' });
  expect(await readInvoice()).toEqual(protectedInvoice);
}, 205_000);
