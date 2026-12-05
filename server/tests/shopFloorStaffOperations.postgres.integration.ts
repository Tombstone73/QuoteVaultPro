import { afterAll, beforeAll, expect, test } from '@jest/globals';
import { createHash, randomUUID } from 'node:crypto';
import express from 'express';
import request from 'supertest';
import { eq } from 'drizzle-orm';
import { auditLogs, directPrintJobs, localBridgeAgents, organizationAiSettings, organizations, orderLineItems, orders, printerProfiles, productionJobs, productionRunMembers, productionRuns, productionStationSteps, products, stations, userOrganizations, users } from '@shared/schema';
import { db, pool } from '../db';
import { staffOperationsFor } from '../operations';
import { registerPrinterProfileRoutes } from '../routes/printerProfiles.routes';
import { registerLocalBridgeRoutes } from '../routes/localBridge.routes';
import { registerProductionRunRoutes } from '../routes/productionRuns.routes';
import { registerProductionConfigRoutes } from '../routes/productionConfig.routes';
import { registerAssistantExecutionRoutes } from '../routes/assistantExecution.routes';
import { createCleanCapabilityGateway } from '../services/assistant/cleanCapabilityGateway';
import { dispatchNativeGoFixture } from './helpers/nativeGoFixture';
import { safeTestDatabaseUrl } from './helpers/safeTestDatabase';

const url = safeTestDatabaseUrl({ TEST_DATABASE_URL: process.env.TEST_DATABASE_URL });
if (!url || url !== process.env.DATABASE_URL || !['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)) throw new Error('Disposable loopback PostgreSQL required');
const organizationId = randomUUID(), userId = randomUUID();
const actor = { organizationId, userId, permissions: ['assistant.internal_staff'], organizationRole: 'admin' };
const app = express(); app.use(express.json());
const identity: express.RequestHandler = (req, _res, next) => { Object.assign(req, { organizationId, orgRole: 'admin', user: { id: userId, role: 'admin' } }); next(); };
const middleware = { isAuthenticated: identity, tenantContext: identity, isAdminOrOwner: identity, assertInternalUser: () => true };
registerPrinterProfileRoutes(app, middleware);
registerLocalBridgeRoutes(app, { ...middleware, requireOrgOwnerAdmin: identity });
registerProductionConfigRoutes(app, middleware);
registerProductionRunRoutes(app, middleware);
registerAssistantExecutionRoutes(app, middleware);
const registry = staffOperationsFor(app);
const gateway = createCleanCapabilityGateway({ vision: false, staffOperations: registry });
const review = (id: string, args: Record<string, unknown>) => dispatchNativeGoFixture(app, gateway, actor, id, args);
beforeAll(async () => {
  await db.insert(organizations).values({ id: organizationId, slug: organizationId, name: 'Shop floor fixture' });
  await db.insert(users).values({ id: userId, role: 'admin' });
  await db.insert(userOrganizations).values({ organizationId, userId, role: 'admin' });
  await db.insert(organizationAiSettings).values({ orgId: organizationId, mode: 'printershero_managed', isEnabled: true, assistantEnabled: true });
});
afterAll(() => pool.end());

test('Quick Note freezes mapped destination, queues only after approval, never accepts arbitrary delivery, and deduplicates across UI and review', async () => {
  const token = randomUUID(); // synthetic bridge identity, never used by a real agent
  const [agent] = await db.insert(localBridgeAgents).values({ organizationId, name: 'Unconnected fixture', status: 'active', tokenHash: createHash('sha256').update(token).digest('hex'), agentVersion: '1.0.33', knownWindowsQueues: ['fixture A', 'fixture B'] }).returning();
  const [printer] = await db.insert(printerProfiles).values({ organizationId, displayName: 'Packing', printerType: 'production_ticket', windowsQueueName: 'fixture A', printAgentId: agent.id, supportedDocuments: ['traveler'] }).returning();
  const id = 'printing.quickNote.submit', path = '/api/direct-print/quick-note';
  const input = { destinationId: printer.id, requestKey: randomUUID(), copies: 2, note: 'Check sleeve count' };
  const jobs = () => db.select().from(directPrintJobs).where(eq(directPrintJobs.organizationId, organizationId));
  const listed = await request(app).get(path + '-destinations').expect(200);
  expect(listed.body.data).toEqual([expect.objectContaining({ id: printer.id, available: true })]);
  expect(JSON.stringify(listed.body)).not.toContain('fixture A');
  await expect(registry.preview(id, actor, { ...input, url: 'https://example.invalid' })).rejects.toMatchObject({ status: 400 });
  await expect(registry.preview(id, { ...actor, organizationId: randomUUID() }, input)).rejects.toMatchObject({ status: 409 });
  const stale = await review(id, input);
  expect(await jobs()).toHaveLength(0);
  await db.update(printerProfiles).set({ windowsQueueName: 'fixture B' }).where(eq(printerProfiles.id, printer.id));
  expect((await stale.go()).status).not.toBe(200);
  expect(await jobs()).toHaveLength(0);
  const valid = await review(id, input);
  await valid.go().expect(200); await valid.go().expect(200);
  await request(app).post(path).send(input).expect(200);
  await request(app).post(path).send({ ...input, note: 'Different note' }).expect(409);
  expect(await jobs()).toEqual([expect.objectContaining({ createdByUserId: userId, destinationId: printer.id, copies: 2, status: 'queued', documentType: 'quick_note', printContext: expect.objectContaining({ body: input.note, queueName: 'fixture B', version: 1 }) })]);

  // Exercise the mounted agent protocol without running a workstation or fetching any returned URL.
  const originalOrigin = process.env.APP_PUBLIC_WEB_ORIGIN;
  process.env.APP_PUBLIC_WEB_ORIGIN = 'https://dev.printershero.com';
  try {
    const base = '/api/local-bridge/direct-print/jobs';
    const claim = (id: string) => request(app).post(`${base}/${id}/claim`).auth(token, { type: 'bearer' });
    const render = (id: string) => request(app).get(`${base}/${id}/quick-note`).auth(token, { type: 'bearer' });
    const [queued] = await jobs();
    await db.update(printerProfiles).set({ windowsQueueName: 'fixture A' }).where(eq(printerProfiles.id, printer.id));
    const poll = await request(app).get(base).auth(token, { type: 'bearer' }).expect(200);
    expect(poll.body.data[0]).toMatchObject({ id: queued.id, printContext: null, queueName: null });
    await claim(queued.id).expect(409);
    await valid.go().expect(200);
    await request(app).post(path).send(input).expect(200);
    await claim(queued.id).expect(409); await render(queued.id).expect(404);
    expect(await jobs()).toEqual([expect.objectContaining({ id: queued.id, status: 'failed', attempts: 1 })]);

    const fresh = await request(app).post(path).send({ ...input, requestKey: randomUUID() }).expect(202);
    const freshId = fresh.body.data.id;
    expect((await claim(freshId).expect(200)).body.data).toMatchObject({ queueName: 'fixture A', printContext: null });
    expect((await render(freshId).expect(200)).body.data.body).toBe(input.note);
    await db.update(printerProfiles).set({ isActive: false }).where(eq(printerProfiles.id, printer.id));
    await render(freshId).expect(409); await render(freshId).expect(404);

    await db.update(printerProfiles).set({ isActive: true }).where(eq(printerProfiles.id, printer.id));
    const [legacy] = await db.insert(directPrintJobs).values({ organizationId, agentId: agent.id, destinationId: printer.id, documentType: 'quick_note', copies: 1, requestKey: randomUUID(), printContext: { headline: 'legacy', body: '', receiptWidthMm: 80 } }).returning();
    await claim(legacy.id).expect(409);
    expect((await jobs()).find(job => job.id === legacy.id)?.status).toBe('failed');
  } finally {
    if (originalOrigin === undefined) delete process.env.APP_PUBLIC_WEB_ORIGIN; else process.env.APP_PUBLIC_WEB_ORIGIN = originalOrigin;
  }
});

test('station step reorder enforces tenant admin authority and all current keys; stale review cannot overwrite UI change', async () => {
  const stationKey = 'roll', id = 'production.stationSteps.reorder';
  await db.insert(stations).values({ id: randomUUID(), organizationId, key: stationKey, name: 'Roll', active: true });
  await db.insert(productionStationSteps).values(['cut', 'finish'].map((key, i) => ({ organizationId, stationKey, key, label: key, sortOrder: i * 10 })));
  const input = { stationKey, keys: ['finish', 'cut'] };
  await expect(registry.preview(id, { ...actor, organizationRole: 'employee' }, input)).rejects.toMatchObject({ status: 404 });
  await expect(registry.preview(id, actor, { stationKey, keys: ['cut', 'cut'] })).rejects.toThrow();
  const stale = await review(id, input);
  await request(app).put('/api/production/steps/roll/reorder').send({ keys: input.keys }).expect(200);
  expect((await stale.go()).status).not.toBe(200);
  const fresh = await review(id, { stationKey, keys: ['cut', 'finish'] });
  await fresh.go().expect(200);
  expect((await db.select().from(productionStationSteps).where(eq(productionStationSteps.organizationId, organizationId)).orderBy(productionStationSteps.sortOrder)).map(r => r.key)).toEqual(['cut', 'finish']);
});

test('reviewed printer configuration replaces only the intended default and deactivation removes it', async () => {
  const [old, target] = await db.insert(printerProfiles).values(['Old', 'New'].map((displayName, i) => ({ organizationId, displayName, intendedUse: 'labels', printerType: 'shipping_label' as const, isDefault: i === 0 }))).returning();
  const input = { profileId: target.id };
  await expect(registry.preview('printing.profiles.default', { ...actor, organizationRole: 'employee' }, input)).rejects.toThrow();
  await expect(registry.preview('printing.profiles.default', { ...actor, organizationId: randomUUID() }, input)).rejects.toMatchObject({ status: 404 });
  const proposal = await review('printing.profiles.default', input);
  await proposal.go().expect(200); await proposal.go().expect(200);
  const readProfile = async (id: string) => (await db.select().from(printerProfiles).where(eq(printerProfiles.id, id)))[0];
  expect((await readProfile(old.id)).isDefault).toBe(false);
  expect(await readProfile(target.id)).toMatchObject({ isDefault: true, updatedByUserId: userId });
  const stale = await review('printing.profiles.deactivate', input);
  await request(app).post(`/api/printer-profiles/${old.id}/default`).expect(200);
  expect((await stale.go()).status).not.toBe(200);
  await (await review('printing.profiles.deactivate', input)).go().expect(200);
  expect(await readProfile(target.id)).toMatchObject({ isActive: false, isDefault: false });
  await request(app).post(`/api/printer-profiles/${target.id}/default`).expect(400);
});

test('confirmed pause and restart update the actual run and its jobs with canonical audits', async () => {
  const [product] = await db.insert(products).values({ organizationId, name: 'Fixture product', description: 'Fixture' }).returning();
  const [order] = await db.insert(orders).values({ organizationId, orderNumber: 'fixture', createdByUserId: userId }).returning();
  const [line] = await db.insert(orderLineItems).values({ orderId: order.id, productId: product.id, description: 'Fixture', quantity: 3, unitPrice: '1', totalPrice: '3' }).returning();
  const [job] = await db.insert(productionJobs).values({ organizationId, orderId: order.id, lineItemId: line.id, stationKey: 'roll', status: 'in_progress' }).returning();
  const [run] = await db.insert(productionRuns).values({ organizationId, stationKey: 'roll', runNumber: 1, status: 'draft' }).returning();
  await db.insert(productionRunMembers).values({ organizationId, productionRunId: run.id, productionJobId: job.id, orderLineItemId: line.id, allocatedQuantity: 3 });
  await expect(registry.preview('production.runs.release', actor, { runId: run.id })).rejects.toMatchObject({ status: 409 });
  await db.update(productionRuns).set({ productionFileStrategy: 'rip_managed' }).where(eq(productionRuns.id, run.id));
  await (await review('production.runs.release', { runId: run.id })).go().expect(200);
  await db.update(productionJobs).set({ assignedPrinterName: 'Synthetic machine' }).where(eq(productionJobs.id, job.id));
  await request(app).post(`/api/production/runs/${run.id}/transition`).send({ action: 'start' }).expect(200);
  const go = await review('production.runs.pause', { runId: run.id, reason: 'Inspect stock' });
  await go.go().expect(200); await go.go().expect(200);
  expect((await db.select().from(productionJobs).where(eq(productionJobs.id, job.id)))[0].status).toBe('paused');
  expect((await db.select().from(productionRuns).where(eq(productionRuns.id, run.id)))[0].status).toBe('ready_for_production');
  const audits = () => db.select().from(auditLogs).where(eq(auditLogs.entityId, run.id));
  expect((await audits()).filter(a => a.description === 'Production run pause')).toEqual([expect.objectContaining({ userId })]);
  await request(app).post(`/api/production/runs/${run.id}/transition`).send({ action: 'pause' }).expect(409);
  await db.update(productionJobs).set({ assignedPrinterName: null }).where(eq(productionJobs.id, job.id));
  await expect(registry.preview('production.runs.start', actor, { runId: run.id })).rejects.toMatchObject({ status: 409 });
  await db.update(productionJobs).set({ assignedPrinterName: 'Synthetic roll machine' }).where(eq(productionJobs.id, job.id));
  const resume = await review('production.runs.start', { runId: run.id });
  await resume.go().expect(200); await resume.go().expect(200);
  expect((await db.select().from(productionJobs).where(eq(productionJobs.id, job.id)))[0].status).toBe('in_progress');
  expect(await audits()).toHaveLength(4);
});
