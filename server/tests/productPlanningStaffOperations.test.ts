import { beforeAll, expect, jest, test } from '@jest/globals';
import express from 'express';
import request from 'supertest';
import { PgDialect } from 'drizzle-orm/pg-core';
import { staffOperationsFor } from '../operations';

const actor = { organizationId: 'tenant-a', userId: 'staff', organizationRole: 'admin', permissions: [] };
let item = { id: 'item-a', reference: 'PP-1', title: 'Task', planningStatus: 'backlog', phase: null, updatedAt: new Date(0) };
const history: unknown[] = [];
let writes = 0;
const dialect = new PgDialect();
const mockDb = {
  select: () => ({ from: () => ({ where: (predicate: any) => {
    const { params } = dialect.sqlToQuery(predicate);
    const rows = params.includes(actor.organizationId) && (!params.includes('foreign') && !params.includes('staff')) ? [item] : [];
    return { then: (resolve: any) => resolve(rows), orderBy: () => ({limit: async () => rows}), limit: async () => rows, for: async () => rows };
  } }) }),
  update: () => ({ set: (changes: object) => ({where: () => ({ returning: async () => { writes++; item = {...item, ...changes}; return [item]; } })}) }),
  insert: () => ({ values: async (entry: unknown) => { history.push(entry); } }),
  transaction: async (run: (tx: unknown) => unknown) => run(mockDb),
};
jest.unstable_mockModule('../db', () => ({db: mockDb}));
jest.unstable_mockModule('../tenantContext', () => ({getRequestOrganizationId: (req: {organizationId: string}) => req.organizationId}));
jest.unstable_mockModule('../services/ai/aiProviderResolver', () => ({aiProviderResolver: {}}));
jest.unstable_mockModule('../storage/aiFoundation.repo', () => ({DrizzleAiFoundationRepository: class {}, toAiFeatureFlags: () => ({})}));
jest.unstable_mockModule('../services/productPlanningAi', () => ({ProductPlanningAiAssistant: class {}, findSimilarProductPlanningItems: jest.fn(), generateRoadmapGroupingSuggestions: jest.fn()}));
const app = express();
app.use(express.json());
const identify: express.RequestHandler = (req, _res, next) => { Object.assign(req, { user: {id: actor.userId}, orgRole: 'admin', organizationId: actor.organizationId }); next(); };
beforeAll(async () => {
  const { registerProductPlanningRoutes } = await import('../routes/productPlanning.routes');
  registerProductPlanningRoutes(app, { isAuthenticated: identify, tenantContext: identify, assertInternalUser: () => true });
});
const registry = staffOperationsFor(app);

test('shared planning review is side-effect free, scoped and invalidated by the native archive', async () => {
  const operation = 'productPlanning.archiveWorkItem';
  const args = {id: item.id};
  const before = await registry.preview(operation, actor, args);
  expect(before).toMatchObject({version: '1', preview: {details: {reference: 'PP-1', currentStatus: 'backlog'}}});
  expect(await registry.inspect(operation, actor)).toMatchObject({choices: {items: [{id: item.id}]}});
  await expect(registry.preview(operation, actor, {id: 'foreign'})).rejects.toMatchObject({status: 404});
  await expect(registry.preview(operation, {...actor, organizationRole: 'employee'}, args)).rejects.toMatchObject({status: 404});
  await expect(registry.preview(operation, actor, {...args, organizationId: 'forged'})).rejects.toMatchObject({status: 400});
  expect(writes).toBe(0);
  expect(history).toHaveLength(0);
  await request(app).post('/api/product-planning/work-items/item-a/archive').expect(200);
  expect(writes).toBe(1);
  expect(history).toMatchObject([{eventType: 'archived', organizationId: actor.organizationId, createdByUserId: actor.userId}]);
  expect((await registry.preview(operation, actor, args)).revision).not.toBe(before.revision);
});

test('no arbitrary routes, provider requests or credentials in readiness contract inputs', async () => {
  const ops = await registry.discover(actor);
  expect(ops).toContainEqual(expect.objectContaining({id: 'productPlanning.previewCsvImport', kind: 'read'}));
  expect(ops).toContainEqual(expect.objectContaining({id: 'productPlanning.reset',kind:'protected'}));
  await expect(registry.preview('productPlanning.reset', actor, {confirmation:'RESET PRODUCT PLANNING'})).rejects.toMatchObject({status:400});
  const readiness = await registry.inspect('productPlanning.inspectAiReadiness', actor);
  expect(readiness.inputSchema).toMatchObject({additionalProperties: false, properties: {}});
  await expect(registry.read(readiness.id, actor, {apiKey: 'sentinel'})).rejects.toMatchObject({status: 400});
});
