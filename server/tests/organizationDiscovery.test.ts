import { expect, jest, test } from '@jest/globals';
import express from 'express';
import request from 'supertest';
import { drizzle } from 'drizzle-orm/pg-proxy';
import { staffOperationsFor } from '../operations';

let activeMembership = true;
const db = drizzle(async (sql, params) => {
  if (sql.includes('from "user_organizations"')) {
    expect(sql).toContain('"user_organizations"."user_id" = $1');
    if (params[0] !== 'reader') return { rows: [] };
    expect(sql).toContain('"user_organizations"."is_active" =');
    if (sql.includes('limit')) {
      expect(params.slice(2, 5)).toEqual([true, 'active', false]);
      return { rows: activeMembership && params[1] === 'shop' ? [['shop']] : [] };
    }
    if (sql.includes('"is_archived"')) {
      expect(params).toEqual(['reader', true, false, 'active']);
      return { rows: [['shop', 'Shop', 'shop', false, 'employee', true]] };
    }
    return { rows: [['shop', 'employee', true, 'Shop', 'shop', 'business', 'active'],
      ['archived', 'employee', false, 'Archived', 'arc', 'business', 'inactive']] };
  }
  if (sql.includes('from "users"')) return { rows: [['stale']] };
  if (sql.includes('from "organizations"')) {
    expect(params[0]).toBe('shop');
    const values: Record<string,unknown> = { id: 'shop', name: 'Shop', slug: 'shop', settings: { private: true } };
    return { rows: [Array.from(sql.split(' from ')[0].matchAll(/"([^"]+)"/g), match => values[match[1]] ?? null)] };
  }
  throw new Error(`Unexpected SQL: ${sql}`);
});
jest.unstable_mockModule('../db', () => ({ db, pool: {}, hasQuoteAttachmentPagesTable: () => false, hasPageCountStatusColumn: () => false }));
jest.unstable_mockModule('../storage', () => ({ storage: {} }));

test('bootstrap HTTP is identity-only; chat is staff-scoped and cannot target another identity or tenant', async () => {
  const { registerMeRoutes } = await import('../routes/me');
  const { registerOrganizationRoutes } = await import('../routes/organization.routes');
  const { createCleanCapabilityGateway } = await import('../services/assistant/cleanCapabilityGateway');
  const app = express();
  app.use((req, _res, next) => {
    const id = req.get('test-user');
    Object.assign(req, { user: id ? { id } : undefined, isAuthenticated: () => !!id, organizationId: req.get('test-org') }); next();
  });
  registerMeRoutes(app);
  registerOrganizationRoutes(app, {
    isAuthenticated: (req: any, res: any, next: any) => req.isAuthenticated() ? next() : res.sendStatus(401),
    tenantContext: (_req: any, _res: any, next: any) => next(), requireOrgOwnerAdmin: () => {},
  });
  const checks: unknown[] = [];
  const gateway = createCleanCapabilityGateway({ vision: false, staffOperations: staffOperationsFor(app), recordHistoryCheck: check => checks.push(check) });
  const dispatch = (operation: string, args = {}, org = 'shop', permissions = ['assistant.internal_staff']) => {
    const actor = { organizationId: org, userId: 'reader', organizationRole: 'employee' };
    return gateway.execute({ toolName: 'application.dispatch', arguments: { operation, arguments: args }, context: { actor, scope: actor, permissions } as any });
  };
  for (const [path, operation] of [['/api/me/orgs','organization.mySelection'], ['/api/organizations','organization.myMemberships'], ['/api/organization/current','organization.current']]) {
    await request(app).get(path).expect(401);
    const http = request(app).get(path).query({ userId:'other', organizationId:'other' }).set('test-user','reader');
    if (operation === 'organization.current') {
      await request(app).get(path).set('test-user','reader').expect(403);
      http.set('test-org','shop');
    }
    const {body} = await http.expect(200);
    const result = await dispatch(operation);
    expect(result.status).toBe('succeeded');
    if (operation === 'organization.mySelection') {
      expect(body.data).toMatchObject({ orgs:[{ id:'shop' }], lastActiveOrgId:'shop' });
      expect(result.result?.data).toEqual(body.data);
    } else if (operation === 'organization.current') {
      expect(body.settings).toEqual({ private:true });
      expect(result.result?.data).toEqual({ id:body.id, name:body.name, slug:body.slug });
    } else {
      expect(body.map((r: any) => r.organizationId)).toEqual(['shop','archived']);
      expect(result.result?.data).toEqual(body);
    }
    const check = checks.at(-1) as {kind:string; receipt:unknown};
    expect(check.kind).toBe('nativeRead');
    const actor={organizationId:'shop',userId:'reader',organizationRole:'employee',permissions:['assistant.internal_staff']};
    await expect(staffOperationsFor(app).verifyReadReceipt(operation,actor,check.receipt)).resolves.toBeUndefined();
    activeMembership=false;
    try {await expect(staffOperationsFor(app).verifyReadReceipt(operation,actor,check.receipt)).rejects.toMatchObject({status:403});}
    finally {activeMembership=true;}
    for (const input of [{userId:'other'}, {organizationId:'other'}]) expect((await dispatch(operation,input)).status).toBe('rejected');
    for (const org of ['', 'revoked', 'archived']) expect((await dispatch(operation,{},org)).status).toBe('permission_denied');
    expect((await dispatch(operation,{},'shop',[])).status).toBe('permission_denied');
  }
  expect(staffOperationsFor(app).coverage().flatMap(o => o.transports).filter(t => /set-default|active-org/.test(t.path)))
    .toEqual([{method:'POST',path:'/api/me/active-org',kind:'attended-selector'}, { method: 'POST', path: '/api/organizations/:id/set-default' }]);
});
