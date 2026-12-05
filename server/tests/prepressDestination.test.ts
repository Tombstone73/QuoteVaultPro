import { beforeAll, expect, jest, test } from '@jest/globals';
import express from 'express';
import request from 'supertest';
import { drizzle } from 'drizzle-orm/pg-proxy';
import { staffOperationsFor } from '../operations';

const specs = { unrelated: 'preserved' };
const statements: Array<{sql: string; params: unknown[]}> = [];
const fixture = drizzle(async (sql, params) => {
  statements.push({sql, params});
  if (sql.startsWith('select')) {
    expect(sql).toContain('"orders"."organization_id" =');
    return {rows: params.includes('my-org') && params.includes('line-1') ? [[specs, 'order-1', '2026-01-01']] : []};
  }
  return {rows: []};
});
jest.unstable_mockModule('../db', () => ({db: Object.assign(fixture, {transaction: (work: Function) => work(fixture)}),
  pool: {}, hasQuoteAttachmentPagesTable: () => false, hasPageCountStatusColumn: () => false}));
const app = express(); app.use(express.json());
const pass = (_req: unknown, _res: unknown, next: Function) => next();
beforeAll(async () => {
  const { registerPrepressQueueRoutes } = await import('../routes/prepress.routes');
  registerPrepressQueueRoutes(app, {isAuthenticated: (req: express.Request,_res: express.Response,next: express.NextFunction) => {
    Object.assign(req, {user:{id:'staff-one'}, organizationId:'my-org',orgRole:'employee'}); next();
  }, tenantContext:pass,isAdminOrOwner:pass,assertInternalUser:()=>true});
});
const registry = staffOperationsFor(app), id = 'prepress.updateProductionDestination';
const actor = {organizationId:'my-org',userId:'staff-one',organizationRole:'employee',permissions:[]};
const input = {lineItemId:'line-1',destination:'roll'};

test('ordinary staff can review only their own line; foreign receipts, unrecognized destinations and injected scope fail', async () => {
  statements.length = 0;
  const review = await registry.preview(id,actor,input);
  expect(review.preview.details).toMatchObject({before:'auto',after:'roll',orderId:'order-1'});
  expect(JSON.stringify(review)).not.toContain('preserved');
  await expect(registry.authorizeReceipt(id,{...actor,organizationId:'foreign'},review)).rejects.toMatchObject({status:404});
  await expect(registry.preview(id,{...actor,organizationId:'foreign'},input)).rejects.toMatchObject({status:404});
  for (const patch of [{organizationId:'foreign'}, {destination:'arbitrary'}]) {
    await expect(registry.preview(id,actor,{...input,...patch})).rejects.toMatchObject({status:400});
  }
  expect(statements.every(s=>s.sql.startsWith('select'))).toBe(true);
});

test.each<[string, Record<string,string>, string|null]>([['production-destination', {destination:'roll'}, 'roll'], ['print-type', {printType:'wide-format'}, 'roll'], ['production-destination',{destination:'auto'},null]])(
  'native PATCH %s uses a locked line and writes the override and actor audit', async (path,body,expected) => {
    statements.length = 0;
    const result = await request(app).patch(`/api/prepress/line-item/line-1/${path}`).send(body).expect(200);
    expect(result.body).toEqual({success:true,data:{lineItemId:'line-1',selectedProductionDestination:expected,destinationOverrideActive:!!expected}});
    expect(statements.map(s=>s.sql.split(' ')[0])).toEqual(['select','update','insert']);
    expect(statements[0].sql).toContain('for update');
    const changed = JSON.parse(statements[1].params.find(v=>typeof v==='string' && v.includes('preserved')) as string);
    expect(changed.unrelated).toBe('preserved');
    if (expected) expect(changed.prepressProductionDestination).toMatchObject({selectedStationKey:expected,actorUserId:'staff-one'});
    else expect(changed).not.toHaveProperty('prepressProductionDestination');
    expect(statements[2].params).toEqual(expect.arrayContaining(['my-org','staff-one','line-1']));
  });
