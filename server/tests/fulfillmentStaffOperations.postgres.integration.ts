import { randomUUID } from 'node:crypto';
import { beforeAll, expect, test } from '@jest/globals';
import express from 'express';
import request from 'supertest';
import { and, eq } from 'drizzle-orm';
import { orders, orderLineItems, products, fulfillmentReadyQuantities, shipmentItems, customers, organizations, users, userOrganizations, organizationAiSettings, pickupTickets, pickupHandoffs, fulfillmentEvents, shipments, shipmentPackages } from '@shared/schema';
import { resolveOrganizationRoleAuthority } from '@shared/organizationRoleAuthority';
import { db } from '../db';
import { staffOperationsFor } from '../operations';
import { registerFulfillmentRoutes } from '../routes/fulfillment.routes';
import { registerAssistantExecutionRoutes } from '../routes/assistantExecution.routes';
import { createCleanCapabilityGateway } from '../services/assistant/cleanCapabilityGateway';
import { dispatchNativeGoFixture } from './helpers/nativeGoFixture';
import { safeTestDatabaseUrl } from './helpers/safeTestDatabase';

const url = safeTestDatabaseUrl({ TEST_DATABASE_URL: process.env.TEST_DATABASE_URL });
if (!url || url !== process.env.DATABASE_URL || !['127.0.0.1', 'localhost', '[::1]'].includes(new URL(url).hostname)) throw Error('Dedicated loopback PostgreSQL required');
const org = randomUUID(), user = randomUUID(), orderId = randomUUID();
const actor = { organizationId: org, userId: user, organizationRole: 'admin', permissions: [...resolveOrganizationRoleAuthority('admin').grants] };
const app = express(); app.use(express.json());
const identity: express.RequestHandler = (req, _res, next) => { Object.assign(req, { user: { id: user, accountType: 'INTERNAL_USER' }, organizationId: org, orgRole: actor.organizationRole }); next(); };
const guards = { isAuthenticated: identity, tenantContext: identity, requireOrgOwnerAdmin: (_req: express.Request, res: express.Response) => res.sendStatus(403) };
registerFulfillmentRoutes(app, guards); registerAssistantExecutionRoutes(app, guards);
const registry = staffOperationsFor(app), gateway = createCleanCapabilityGateway({ vision: false, staffOperations: registry });
const review = (name: string, input: Record<string, unknown>) => dispatchNativeGoFixture(app, gateway, actor, name, input);
beforeAll(async () => {
  await db.insert(organizations).values({ id: org, name: 'Synthetic fulfillment', slug: org });
  await db.insert(users).values({ id: user, email: `${user}@example.invalid` });
  await db.insert(userOrganizations).values({ organizationId: org, userId: user, role: 'admin', isDefault: true });
  await db.insert(organizationAiSettings).values({ orgId: org, isEnabled: true, assistantEnabled: true });
  const [customer] = await db.insert(customers).values({ organizationId: org, companyName: 'Synthetic pickup' }).returning();
  await db.insert(orders).values({ id: orderId, organizationId: org, customerId: customer.id, createdByUserId: user, orderNumber: 'FUL-1', shippingMethod: 'pickup' });
});

test('pickup workflow: only GO creates draft; concurrent human annotation invalidates reviewed replacement; no notification or terminal event', async () => {
  const tickets = () => db.select().from(pickupTickets).where(eq(pickupTickets.orderId, orderId));
  const draft = await review('fulfillment.open_pickup_ticket', { orderId });
  expect(await tickets()).toHaveLength(0);
  await draft.go().expect(200); await draft.go().expect(200);
  const [ticket] = await tickets(); expect(ticket.status).toBe('DRAFT'); expect(await tickets()).toHaveLength(1);
  const native = await request(app).post(`/api/fulfillment/pickup/${orderId}`).expect(200);
  expect(native.body.data.id).toBe(ticket.id);
  const [handoff] = await db.insert(pickupHandoffs).values({ organizationId: org, pickupTicketId: ticket.id, orderId, notes: 'Old' }).returning();
  const op = 'fulfillment.edit_pickup_note', input = { orderId, handoffId: handoff.id, note: 'Reviewed' };
  const events = () => db.select().from(fulfillmentEvents).where(eq(fulfillmentEvents.entityId, ticket.id));
  await expect(registry.preview(op, { ...actor, organizationRole: 'member' }, input)).rejects.toMatchObject({ status: 404 });
  const first = await registry.preview(op, actor, input);
  expect(await registry.preview(op, actor, input)).toEqual(first);
  const stale = await review(op, input); expect(await events()).toHaveLength(0);
  await request(app).put(`/api/fulfillment/orders/${orderId}/pickup-handoffs/${handoff.id}/note`).send({ note: 'Human correction' }).expect(200);
  await stale.go().expect(409);
  const fresh = await review(op, input); await fresh.go().expect(200); await fresh.go().expect(200);
  expect((await events()).map(row => [row.eventType, row.payloadJson.note]).sort()).toEqual([['PICKUP_HISTORY_NOTE_UPDATED', 'Human correction'], ['PICKUP_HISTORY_NOTE_UPDATED', 'Reviewed']]);
});

test('shipment draft GO binds exact reviewed ready allocations; stale review cannot allocate or create a shipment', async () => {
  const [product] = await db.insert(products).values({ organizationId: org, name: 'Synthetic signs', description: 'Synthetic physical signs', requiresProductionJob: true }).returning();
  const [order] = await db.insert(orders).values({ organizationId: org, orderNumber: 'FUL-2', createdByUserId: user, shippingMethod: 'ship', state: 'production_complete' }).returning();
  const [line] = await db.insert(orderLineItems).values({ orderId: order.id, productId: product.id, quantity: 4, standaloneProductionCompletedQuantity: 4, description: 'Signs', unitPrice: '1', totalPrice: '4', workflowState: 'completed', status: 'complete' }).returning();
  await db.insert(fulfillmentReadyQuantities).values({ organizationId: org, orderId: order.id, orderLineItemId: line.id, readyWaitingQuantity: 3 });
  const op = 'fulfillment.create_shipment_draft', input = { scope: 'SINGLE_ORDER', orderIds: [order.id] };
  const drafts = () => db.select().from(shipments).where(eq(shipments.primaryOrderId, order.id));
  const stale = await review(op, input);
  await db.update(fulfillmentReadyQuantities).set({ readyWaitingQuantity: 2 }).where(eq(fulfillmentReadyQuantities.orderLineItemId, line.id));
  await stale.go().expect(409); expect(await drafts()).toHaveLength(0);
  const preview = await registry.preview(op, actor, input);
  expect(preview.preview.details.allocations).toMatchObject([{ orderLineItemId: line.id, quantity: 2 }]);
  const fresh = await review(op, input); await fresh.go().expect(200); await fresh.go().expect(200);
  const created = await drafts(); expect(created).toHaveLength(1); expect(created[0].status).toBe('DRAFT');
  expect(await db.select().from(shipmentItems).where(eq(shipmentItems.shipmentId, created[0].id))).toMatchObject([{ orderLineItemId: line.id, quantity: 2 }]);
});

test('order note and empty package removal share transactional staff writes, rollback, and scoped previews', async () => {
  const noteInput = { orderId, note: 'Front counter' }, noteOp = 'fulfillment.append_order_note';
  const notes = () => db.select().from(fulfillmentEvents).where(and(eq(fulfillmentEvents.entityId, orderId), eq(fulfillmentEvents.eventType, 'FULFILLMENT_NOTE')));
  await expect(registry.preview(noteOp, { ...actor, organizationId: randomUUID() }, noteInput)).rejects.toMatchObject({ status: 404 });
  const reviewed = await review(noteOp, noteInput); expect(await notes()).toHaveLength(0);
  await reviewed.go().expect(200); await reviewed.go().expect(200); expect(await notes()).toHaveLength(1);
  const [shipment] = await db.insert(shipments).values({ organizationId: org, orderId, primaryOrderId: orderId, boxCount: 1 }).returning();
  const [pkg] = await db.insert(shipmentPackages).values({ organizationId: org, shipmentId: shipment.id, ordinal: 1, packageReference: 'TEST-P1' }).returning();
  const op = 'fulfillment.remove_empty_package', input = { shipmentId: shipment.id, packageId: pkg.id };
  const packages = () => db.select().from(shipmentPackages).where(eq(shipmentPackages.shipmentId, shipment.id));
  await expect(db.transaction(async tx => { await registry.execute(op, actor, input, tx); throw Error('rollback sentinel'); })).rejects.toThrow('rollback sentinel');
  const remove = await review(op, input); expect(await packages()).toHaveLength(1);
  await remove.go().expect(200); expect(await packages()).toHaveLength(0);
  const events = await db.select().from(fulfillmentEvents).where(eq(fulfillmentEvents.entityId, shipment.id));
  expect(events.map(row => row.payloadJson.action)).toEqual(['package_deleted']);
});
