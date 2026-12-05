import { randomUUID } from 'node:crypto';
import { beforeAll, expect, test, jest } from '@jest/globals';
import express from 'express';
import request from 'supertest';
import { and, eq, sql } from 'drizzle-orm';
import { orders, orderLineItems, products, fulfillmentReadyQuantities, shipmentItems, customers, organizations, users, userOrganizations, organizationAiSettings, pickupTickets, pickupHandoffs, fulfillmentEvents, shipments, shipmentPackages } from '@shared/schema';
import { resolveOrganizationRoleAuthority } from '@shared/organizationRoleAuthority';
import { orderStatusPills, shipmentOrders, outboundNotifications } from '@shared/schema';
import { db } from '../db';
import { staffOperationsFor } from '../operations';
import { withOperationalEventScope } from '../services/operationalDependencyEvents';
import { registerFulfillmentRoutes } from '../routes/fulfillment.routes';
import { registerAssistantExecutionRoutes } from '../routes/assistantExecution.routes';
import { createCleanCapabilityGateway } from '../services/assistant/cleanCapabilityGateway';
import { dispatchNativeGoFixture } from './helpers/nativeGoFixture';
import { safeTestDatabaseUrl } from './helpers/safeTestDatabase';
import { emailService } from '../emailService';
import { deliverQueuedShippingEmail } from '../services/fulfillment/orderStaffActions';
import { auditLogs } from '@shared/schema';
import { registerOrderRoutes } from '../routes/orders.routes';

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
  // The active membership gate is a migration-only column, not in the ORM baseline.
  await db.execute(sql`alter table user_organizations add column if not exists is_active boolean not null default true`);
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
  await db.update(pickupTickets).set({ status: 'PICKED_UP', pickedUpAt: new Date('2020-01-01') }).where(eq(pickupTickets.id, ticket.id));
  const queued = await registry.read('fulfillment.queue', actor, { showArchived: true });
  const http = await request(app).get('/api/fulfillment/queue?showArchived=true').expect(200);
  expect(http.body.data).toEqual(JSON.parse(JSON.stringify(queued)));
  const retention = await review('fulfillment.record_pickup_retention', { ticketId: ticket.id });
  expect((await events()).some(e => e.eventType === 'FULFILLMENT_AUTO_ARCHIVED')).toBe(false);
  await retention.go().expect(200); await retention.go().expect(200);
  expect((await events()).filter(e => e.eventType === 'FULFILLMENT_AUTO_ARCHIVED')).toHaveLength(1);
});

test('shipment draft GO binds exact reviewed ready allocations; stale review cannot allocate or create a shipment', async () => {
  const [product] = await db.insert(products).values({ organizationId: org, name: 'Synthetic signs', description: 'Synthetic physical signs', requiresProductionJob: true }).returning();
  const [order] = await db.insert(orders).values({ organizationId: org, orderNumber: 'FUL-2', createdByUserId: user, shippingMethod: 'ship', state: 'production_complete',
    shipToName: 'Synthetic recipient', shipToAddress1: '1 Test Street', shipToCity: 'Test City', shipToState: 'CA', shipToPostalCode: '90001', shipToCountry: 'US' }).returning();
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
  const shipmentId = created[0].id;
  const [pkg] = await db.select().from(shipmentPackages).where(eq(shipmentPackages.shipmentId, shipmentId));
  const verify = await review('fulfillment.verify_checklist', { orderId: order.id, lineItemId: line.id, checked: false, fulfilledQuantity: 2, notes: 'Inspected two units' });
  await verify.go().expect(200);
  const adjust = await review('fulfillment.adjust_readiness', { orderId: order.id, adjustment: { items: [{ orderLineItemId: line.id, quantityDelta: 1 }], reason: 'Confirmed another physical unit' } });
  await adjust.go().expect(200);
  const scan = await review('fulfillment.save_package_tracking', { shipmentId, expectedUpdatedAt: created[0].updatedAt.toISOString(), clientRequestId: randomUUID(), packages: [{ packageId: pkg.id, carrier: 'FedEx', trackingNumber: '123456789012' }] });
  await scan.go().expect(200);
  const dispatchPlan = await registry.preview('fulfillment.dispatch_shipment', actor, { shipmentId });
  expect(dispatchPlan.preview.details.allocations).toMatchObject([{ lineId: line.id, quantity: 2 }]);
  const ship = await review('fulfillment.dispatch_shipment', { shipmentId });
  expect((await drafts())[0].status).toBe('DRAFT');
  await ship.go().expect(200); await ship.go().expect(200);
  expect((await drafts())[0].status).toBe('SHIPPED');
  const selection = [{ orderId: order.id, items: [{ orderLineItemId: line.id, quantity: 1, shipmentId }] }];
  const bulk = await request(app).post('/api/fulfillment/bulk/preview').send({ action:'delivered', selection }).expect(200);
  expect(bulk.body.data.eligibleCount).toBe(1);
  const bulkInput = { action:'delivered', selection, previewToken:bulk.body.data.previewToken, requestId:randomUUID(), confirmed:true, reason:'Recipient confirmed receipt of one unit' };
  const decision = await review('fulfillment.execute_bulk', bulkInput); await decision.go().expect(200);
  const receipt = await request(app).post('/api/fulfillment/bulk/execute').send(bulkInput).expect(200);
  expect(receipt.body.data.results).toMatchObject([{status:'succeeded', replayed:true}]);
  const delivered = await review('fulfillment.confirm_delivery', { orderId: order.id, items:selection[0].items, clientRequestId:randomUUID(), reason:'Received remaining shipped unit' });
  await delivered.go().expect(200);
  const reversal = { sourceId:shipmentId, reason:'Correct recorded shipment quantity', items:[{orderLineItemId:line.id, quantity:1}], clientRequestId:randomUUID() };
  await expect(registry.preview('fulfillment.reverse_shipment', {...actor,organizationRole:'employee'}, reversal)).rejects.toMatchObject({status:404});
  const undo = await review('fulfillment.reverse_shipment',reversal); await undo.go().expect(200); await undo.go().expect(200);
  expect(await db.select().from(shipmentItems).where(eq(shipmentItems.shipmentId, shipmentId))).toMatchObject([{quantity:2}]);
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

test('terminal pickup, completed archive and reversal retain the original handoff evidence', async () => {
  const [product] = await db.insert(products).values({ organizationId: org, name:'Pickup signs', description:'Synthetic', requiresProductionJob:true }).returning();
  const [order] = await db.insert(orders).values({organizationId:org,orderNumber:'FUL-3',createdByUserId:user,shippingMethod:'pickup',state:'production_complete'}).returning();
  const [line] = await db.insert(orderLineItems).values({orderId:order.id,productId:product.id,quantity:1,standaloneProductionCompletedQuantity:1,description:'Test sign',unitPrice:'1',totalPrice:'1',workflowState:'completed',status:'complete'}).returning();
  await db.insert(fulfillmentReadyQuantities).values({organizationId:org,orderId:order.id,orderLineItemId:line.id,readyWaitingQuantity:1});
  const [ticket] = await db.insert(pickupTickets).values({organizationId:org,orderId:order.id}).returning();
  const items = [{orderLineItemId:line.id,quantity:1}];
  const input = {ticketId:ticket.id, items, effectivePickupDate:'2026-12-01', notes:'Collected at counter'};
  await expect(registry.preview('fulfillment.record_pickup_handoff',actor,input)).rejects.toMatchObject({code:'COMPLETE_STATUS_PILL_UNAVAILABLE'});
  await db.insert(orderStatusPills).values({organizationId:org,key:'complete',name:'Complete',stateScope:'production_complete',isActive:true});
  const plan = await registry.preview('fulfillment.record_pickup_handoff',actor,input);
  expect(plan.preview.details).toMatchObject({terminal:true,items:[{quantity:1}]});
  const pickup = await review('fulfillment.record_pickup_handoff',input);
  await expect(withOperationalEventScope(() => db.transaction(async tx => { await registry.execute('fulfillment.record_pickup_handoff',actor,input,tx); throw Error('pickup rollback'); }))).rejects.toThrow('pickup rollback');
  const handoffs = () => db.select().from(pickupHandoffs).where(eq(pickupHandoffs.pickupTicketId,ticket.id));
  expect(await handoffs()).toHaveLength(0); await pickup.go().expect(200); await pickup.go().expect(200);
  const original = await handoffs(); expect(original).toHaveLength(1);
  const correction={orderId:order.id,handoffId:original[0].id,changes:{effectivePickupDate:'2026-11-30',note:'Corrected pickup date'}};
  await expect(registry.preview('fulfillment.correct_pickup_details',{...actor,organizationRole:'employee'},correction)).rejects.toMatchObject({status:403});
  const correct=await review('fulfillment.correct_pickup_details',correction); await correct.go().expect(200);
  const corrected=await handoffs(); expect(corrected[0].effectivePickupDate).toBe('2026-11-30');
  const billing=await review('fulfillment.reconcile_terminal_billing',{orderId:order.id}); await billing.go().expect(200);
  const archive = await review('fulfillment.archive_completed',{orderId:order.id,reason:'Pickup completed and inspected',clientRequestId:randomUUID()}); await archive.go().expect(200);
  const undo = await review('fulfillment.reverse_pickup_handoff',{sourceId:original[0].id,items,reason:'Correct counter handoff',clientRequestId:randomUUID()});
  await undo.go().expect(200); expect(await handoffs()).toEqual(corrected);
});

test('human package creation, packing and void invoke the same reviewed native writers', async () => {
  const [draft] = await db.insert(shipments).values({organizationId:org,orderId,primaryOrderId:orderId,boxCount:0}).returning();
  await db.insert(shipmentOrders).values({organizationId:org,orderId,shipmentId:draft.id});
  const shipmentId = draft.id, body = {weightLbs:3.5,notes:'Counter box'};
  const preview = await registry.preview('fulfillment.add_shipment_package',actor,{shipmentId,...body});
  expect(preview.preview.details).toMatchObject({boxCountAfter:1,allocations:[]});
  const box = await request(app).post(`/api/fulfillment/shipments/${shipmentId}/packages`).send(body).expect(201);
  expect(box.body.data.packageReference).toBe(preview.preview.details.packageReference);
  const changes = {expectedUpdatedAt:box.body.data.shipmentUpdatedAt,internalNotes:'Checked',packages:[{id:box.body.data.id,notes:'Packed'}]};
  const edit = await registry.preview('fulfillment.save_shipment_packing',actor,{shipmentId,changes});
  expect(edit.preview.details.changes).toEqual(changes);
  const packed = await request(app).patch(`/api/fulfillment/shipments/${shipmentId}`).send(changes);
  if (!packed.body.success) throw new Error(JSON.stringify(packed.body));
  await expect(registry.preview('fulfillment.save_shipment_packing',actor,{shipmentId,changes})).rejects.toMatchObject({code:'DRAFT_STALE'});
  const drop = await registry.preview('fulfillment.void_draft',actor,{shipmentId}); expect(drop.preview.details.releasedAllocations).toEqual([]);
  await request(app).post(`/api/fulfillment/shipments/${shipmentId}/void`).expect(200);
  const [voided] = await db.select().from(shipments).where(eq(shipments.id,shipmentId)); expect(voided.status).toBe('VOIDED');
});

test('pickup notification review binds recipient and rollback discards both notification and after-commit work',async()=>{
  const [order]=await db.insert(orders).values({organizationId:org,orderNumber:'FUL-4',createdByUserId:user,shippingMethod:'pickup'}).returning();
  const [ticket]=await db.insert(pickupTickets).values({organizationId:org,orderId:order.id}).returning();
  const notifications=()=>db.select().from(outboundNotifications).where(eq(outboundNotifications.relatedId,ticket.id));
  const input={targetId:ticket.id,contact:{stagingLocation:'Front counter'}};
  const stale=await review('fulfillment.ready_pickup_ticket',input);
  await db.update(pickupTickets).set({contactEmail:'unused@example.invalid'}).where(eq(pickupTickets.id,ticket.id));
  await stale.go().expect(409);expect(await notifications()).toHaveLength(0);
  await db.update(pickupTickets).set({contactEmail:null}).where(eq(pickupTickets.id,ticket.id));
  await expect(withOperationalEventScope(()=>db.transaction(async tx=>{await registry.execute('fulfillment.ready_pickup_ticket',actor,input,tx);throw Error('rollback ready');}))).rejects.toThrow('rollback ready');
  expect(await notifications()).toHaveLength(0);
  const ready=await review('fulfillment.ready_order_for_pickup',{targetId:order.id,contact:input.contact});await ready.go().expect(200);await ready.go().expect(200);
  expect(await notifications()).toMatchObject([{status:'FAILED',toAddress:''}]);
});

test('changing method and copying a saved customer address require fresh reviews',async()=>{
  const [customer]=await db.insert(customers).values({organizationId:org,companyName:'Synthetic profile'}).returning();
  const [order]=await db.insert(orders).values({organizationId:org,orderNumber:'FUL-5',createdByUserId:user,customerId:customer.id,shippingMethod:'pickup',shipToName:'Synthetic',shipToAddress1:'2 Local Street',shipToCity:'Test City',shipToState:'CA',shipToPostalCode:'90001',shipToCountry:'US'}).returning();
  const change=await review('fulfillment.change_method',{orderId:order.id,method:'ship'});await change.go().expect(200);
  const [draft]=await db.insert(shipments).values({organizationId:org,primaryOrderId:order.id,orderId:order.id,shippingContext:{destination:{address1:'2 Local Street',city:'Test City',state:'CA',postalCode:'90001',country:'US',name:'Synthetic'}} as any}).returning();
  await db.insert(shipmentOrders).values({shipmentId:draft.id,organizationId:org,orderId:order.id});
  const path=`/api/fulfillment/shipments/${draft.id}/customer-shipping-address`;
  const target=await request(app).get(path).expect(200);
  const input={shipmentId:draft.id,customerId:customer.id,expectedCustomerUpdatedAt:target.body.data.updatedAt,expectedShipmentUpdatedAt:draft.updatedAt.toISOString()};
  const copy=await review('fulfillment.copy_customer_shipping_address',input);await copy.go().expect(200);await copy.go().expect(200);
  const after=await request(app).get(path).expect(200);expect(after.body.data.address.shippingStreet1).toBe('2 Local Street');
});

test('production mount order keeps one PATCH: pending and packed reachable, terminal shortcuts rejected',async()=>{
  const both=express();both.use(express.json());await registerOrderRoutes(both,{...guards,isAdmin:identity,isAdminOrOwner:identity});registerFulfillmentRoutes(both,guards);
  const stack=(both as any)._router.stack;
  expect(stack.filter((l:any)=>l.route?.path==='/api/orders/:id/fulfillment-status'&&l.route?.methods.patch)).toHaveLength(1);
  const [order]=await db.insert(orders).values({organizationId:org,createdByUserId:user,orderNumber:'FUL-STATUS'}).returning();const path=`/api/orders/${order.id}/fulfillment-status`;
  await request(both).patch(path).send({status:'packed'}).expect(200);
  const reset=await review('fulfillment.set_nonterminal_status',{orderId:order.id,status:'pending'});await reset.go().expect(200);
  for(const status of ['shipped','delivered'])expect((await request(both).patch(path).send({status}).expect(409)).body.code).toBe('FULFILLMENT_TERMINAL_ACTION_REQUIRED');
  await db.update(orders).set({state:'production_complete'}).where(eq(orders.id,order.id));
  expect((await request(both).patch(path).send({status:'packed'}).expect(409)).body.code).toBe('FULFILLMENT_ARTIFACT_SYNC_REQUIRED');
  expect((await request(both).post(`/api/fulfillment/pickup/${randomUUID()}/picked-up`).expect(409)).body.code).toBe('PICKUP_QUANTITY_REQUIRED');
});

test('shipping email freezes reviewed body, rejects stale recipient, survives replay and ambiguous provider failure',async()=>{
  const send=jest.spyOn(emailService,'sendEmail').mockResolvedValue('fake-provider-accepted');
  try{
    const [order]=await db.insert(orders).values({organizationId:org,createdByUserId:user,orderNumber:'FUL-EMAIL',billToEmail:'first@example.invalid'}).returning();
    const [shipment]=await db.insert(shipments).values({organizationId:org,orderId:order.id,primaryOrderId:order.id,status:'SHIPPED'}).returning();
    await db.insert(shipmentOrders).values({organizationId:org,shipmentId:shipment.id,orderId:order.id});
    const input={orderId:order.id,shipmentId:shipment.id,requestKey:randomUUID(),customMessage:'Shipping <note>'},op='fulfillment.send_shipping_email';
    const stale=await review(op,input);await db.update(orders).set({billToEmail:'second@example.invalid'}).where(eq(orders.id,order.id));await stale.go().expect(409);expect(send).not.toHaveBeenCalled();
    const fresh=await review(op,input);await fresh.go().expect(200);await fresh.go().expect(200);
    const post=(msg:string,key=input.requestKey)=>request(app).post(`/api/orders/${order.id}/send-shipping-email`).set('Idempotency-Key',key).send({shipmentId:shipment.id,customMessage:msg});
    const duplicate=await post(input.customMessage).expect(202);const deliveryId=duplicate.body.data.deliveryId;expect(duplicate.body.data).toMatchObject({status:'accepted',replayed:true});await deliverQueuedShippingEmail(deliveryId);
    expect(send).toHaveBeenCalledTimes(1);expect(send.mock.calls[0][1]).toMatchObject({to:'second@example.invalid',html:expect.stringContaining('Shipping &lt;note&gt;')});
    await post('different',input.requestKey).expect(409);
    send.mockRejectedValueOnce(new Error('ambiguous provider timeout'));const key=randomUUID();const failed=await post('second approved send',key).expect(202);await deliverQueuedShippingEmail(failed.body.data.deliveryId);await post('second approved send',key).expect(202);expect(send).toHaveBeenCalledTimes(2);
    const [row]=await db.select().from(auditLogs).where(eq(auditLogs.id,failed.body.data.deliveryId));expect(row.newValues).toMatchObject({status:'unknown'});
  }finally{send.mockRestore();}
});
