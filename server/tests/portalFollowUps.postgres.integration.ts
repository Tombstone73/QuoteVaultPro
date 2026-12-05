import { randomUUID } from 'node:crypto';
import express from 'express';
import request from 'supertest';
import { eq } from 'drizzle-orm';
import { expect, test } from '@jest/globals';
import { customers, organizationAiSettings, organizations, portalFollowUpItems as items, userOrganizations, users } from '@shared/schema';
import { assistantContextEnvelopeSchema } from '@shared/assistantContracts';
import type { NativeHistoryCheck } from '@shared/assistantOperatorEvidence';
import { db } from '../db';
import { staffOperationsFor } from '../operations';
import { registerPortalFollowUpRoutes } from '../routes/portalFollowUps.routes';
import { registerAssistantExecutionRoutes } from '../routes/assistantExecution.routes';
import { createCleanCapabilityGateway } from '../services/assistant/cleanCapabilityGateway';
import { verifyNativeHistory } from '../services/assistant/nativeHistoryAuthority';
import { recordPortalFollowUpItem } from '../services/portalFollowUps';
import { dispatchNativeGoFixture } from './helpers/nativeGoFixture';
import { requireSafeTestDatabaseUrl } from './helpers/safeTestDatabase';

const url = requireSafeTestDatabaseUrl({ TEST_DATABASE_URL: process.env.TEST_DATABASE_URL });
if (url !== process.env.DATABASE_URL || new URL(url).hostname !== '127.0.0.1') throw Error('Disposable loopback fixture required');

test('follow-up HTTP and gateway share staff scope, DTO and reviewed row version', async () => {
  const org = randomUUID(), other = randomUUID(), user = randomUUID();
  await db.insert(organizations).values([org, other].map(id => ({ id, name: 'Follow-up fixture', slug: id })));
  await db.insert(users).values({ id: user, role: 'employee' });
  await db.insert(userOrganizations).values({ organizationId: org, userId: user, role: 'member' });
  await db.insert(organizationAiSettings).values({ orgId: org, mode: 'printershero_managed', isEnabled: true, assistantEnabled: true });
  for (const organizationId of [org, org, other]) await recordPortalFollowUpItem(db, { organizationId, entityType: 'order', entityId: 'order_1', title: 'Review order', eventType: 'ORDER_SUBMITTED' });
  const app = express(); app.use(express.json());
  const actor = { organizationId: org, userId: user, organizationRole: 'member', permissions: ['assistant.internal_staff'] };
  const identity: express.RequestHandler = (req, _res, next) => { Object.assign(req, { organizationId: org, orgRole: actor.organizationRole, user: { id: user, role: actor.organizationRole, accountType: 'INTERNAL_USER' } }); next(); };
  const middleware = { isAuthenticated: identity, tenantContext: identity };
  registerPortalFollowUpRoutes(app, middleware); registerAssistantExecutionRoutes(app, middleware);
  const ops = staffOperationsFor(app), checks: NativeHistoryCheck[] = [];
  const gateway = createCleanCapabilityGateway({ vision: false, staffOperations: ops, recordHistoryCheck: check => checks.push(check) });
  const list = 'portal_follow_ups.list', edit = 'portal_follow_ups.update_status', path = '/api/internal/portal-follow-ups';
  const call = (toolName: string, args: Record<string, unknown>) => gateway.execute({ toolName, arguments: args, context: {
    scope: { organizationId: org, userId: user }, actor: { ...actor, email: null, ipAddress: null, userAgent: null }, permissions: actor.permissions,
    context: assistantContextEnvelopeSchema.parse({ contextVersion: 'v1', route: '/', capturedAt: new Date().toISOString(), pageTitle: 'Queue', unsavedChanges: false }),
    correlationId: randomUUID(), conversationId: randomUUID(), goal: 'Review follow-ups',
  } });
  const discover = async () => (await call('application.discover', { query: 'portal_follow_ups' })).result?.data;
  const dispatch = (operation: string, args = {}) => call('application.dispatch', { operation, arguments: args });
  const screen = (await request(app).get(path).expect(200)).body.data;
  expect(screen.unresolvedCount).toBe(1); expect(screen.items).toHaveLength(1);
  expect((await dispatch(list)).result?.data).toEqual(screen);
  expect(await discover()).toMatchObject({ total: 2 });
  const id = screen.items[0].id, input = { id, status: 'completed' };
  const [foreign] = await db.select().from(items).where(eq(items.organizationId, other));
  expect((await dispatch(edit, { ...input, id: foreign.id })).status).not.toBe('succeeded');
  const stale = await dispatchNativeGoFixture(app, gateway, actor, edit, input);
  // Change only the tuple version; even identical reviewed fields must not suffice.
  await db.update(items).set({ status: 'new' }).where(eq(items.id, id));
  await stale.go().expect(409);
  checks.length = 0;
  expect((await dispatch(list)).result?.data).toEqual(screen);
  const fresh = await dispatchNativeGoFixture(app, gateway, actor, edit, input);
  expect(checks.map(c => c.kind)).toEqual(['nativeRead', 'review']);
  await verifyNativeHistory(checks, fresh.turn.assistantMessage, actor, fresh.turn.conversation.id, ops);
  const readRow = async () => (await db.select().from(items).where(eq(items.id, id)))[0];
  expect((await readRow()).status).toBe('new');
  await fresh.go().expect(200);
  const written = await readRow(); expect(written).toMatchObject({ status: 'completed', updatedByUserId: user }); expect(written.resolvedAt).toBeTruthy();
  // A second, older completed row makes ignoring the requested limit observable on reload.
  await recordPortalFollowUpItem(db, { organizationId: org, entityType: 'order', entityId: 'older_order', title: 'Earlier order', eventType: 'ORDER_SUBMITTED' });
  await db.update(items).set({ status: 'completed', createdAt: new Date(0) }).where(eq(items.entityId, 'older_order'));
  const capture = async () => {
    const args = { status: 'completed', limit: 1 };
    const { data, receipt } = await ops.readWithReceipt(list, actor, args);
    expect(data).toEqual((await request(app).get(path).query(args).expect(200)).body.data);
    expect(data).toMatchObject({ items: [{ id, status: 'completed' }] });
    expect(receipt).not.toBeNull();
    const serialized = JSON.stringify(receipt);
    for (const content of [id, 'Review order', 'order_1', 'completed', 'unresolvedCount']) expect(serialized).not.toContain(content);
    return () => ops.verifyReadReceipt(list, actor, JSON.parse(serialized));
  };
  const beforeCountChange = await capture();
  await recordPortalFollowUpItem(db, { organizationId: org, entityType: 'order', entityId: 'order_2', title: 'Another order', eventType: 'ORDER_SUBMITTED' });
  // The completed page is unchanged, but the independent unresolved count increased.
  await expect(beforeCountChange()).rejects.toMatchObject({ status: 403 });
  const beforeRowChange = await capture();
  await db.update(items).set({ description: 'Updated description' }).where(eq(items.id, id));
  await expect(beforeRowChange()).rejects.toMatchObject({ status: 403 });
  await db.update(items).set({ description: written.description }).where(eq(items.id, id));
  const reload = await capture();
  await expect(reload()).resolves.toBeUndefined();
  await fresh.go(); expect(await readRow()).toEqual(written);
  const revoked = await dispatchNativeGoFixture(app, gateway, actor, edit, { id, status: 'pending' });
  await db.insert(customers).values({ organizationId: org, userId: user, companyName: 'Linked identity' });
  await expect(reload()).rejects.toThrow('Staff operation unavailable');
  expect((await revoked.go()).status).not.toBe(200); expect(await readRow()).toEqual(written);
  actor.organizationRole = 'employee';
  expect(await discover()).toMatchObject({ total: 0 });
  expect((await dispatch(list)).status).not.toBe('succeeded'); expect((await dispatch(edit, input)).status).not.toBe('succeeded');
  await request(app).get(path).expect(403); await request(app).patch(`${path}/${id}/status`).send({ status: 'pending' }).expect(403);
  actor.organizationRole = 'manager';
  expect(await discover()).toMatchObject({ total: 2 });
  const all = (await request(app).get(path).query({ status: 'all' }).expect(200)).body.data;
  expect((await dispatch(list, { status: 'all' })).result?.data).toEqual(all);
  const patched = await request(app).patch(`${path}/${id}/status`).send({ status: 'pending' }).expect(200);
  expect(patched.body.data).toMatchObject({ id, status: 'pending', acknowledgedAt: expect.any(String) });
});
