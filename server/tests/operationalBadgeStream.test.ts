import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { EventEmitter } from 'node:events';

const subscribe = jest.fn((org: string, listener: (value: unknown) => void) => {
  listener({ generation: 'g1', version: 1, kind: 'snapshot',
    counts: { 'orders.open': 2, 'quotes.approvals': 3 } });
  return () => {};
});
let orgReadFails = false;
jest.unstable_mockModule('../tenantContext', () => ({
  getRequestOrganizationId: (req: { organizationId: string }) => req.organizationId,
}));
jest.unstable_mockModule('../db', () => ({
  db: { select: () => ({ from: () => ({ where: () => ({
    limit: async () => {
      if (orgReadFails) throw new Error('database unavailable');
      return [{ settings: { preferences: { quotes: { requireApproval: true } } } }];
    },
  }) }) }) },
}));
jest.unstable_mockModule('../services/operationalSummary', () => ({ computeOperationalSummary: async () => ({}) }));
jest.unstable_mockModule('../services/operationalCountCoordinator', () => ({
  operationalCountCoordinator: { subscribe, getSubscriberCount: () => 0 },
}));
const { registerOperationalSummaryRoutes } = await import('../routes/operationalSummary.routes');

class FakeResponse extends EventEmitter {
  statusCode = 200;
  writableEnded = false;
  writes: string[] = [];
  body: unknown;
  status(code: number) { this.statusCode = code; return this; }
  set(_headers: unknown) { return this; }
  flushHeaders() {}
  write(chunk: string) { this.writes.push(chunk); return true; }
  json(body: unknown) { this.body = body; return this; }
  end() { this.writableEnded = true; this.emit('close'); }
}

function route() {
  const routes = new Map<string, unknown[]>();
  registerOperationalSummaryRoutes({ get: (path: string, ...handlers: unknown[]) => {
    routes.set(path, handlers);
  } } as any, { isAuthenticated: 'authenticated-session', tenantContext: 'verified-tenant' });
  return routes.get('/api/operational-summary/events')!;
}
beforeEach(() => {
  process.env.OPERATIONAL_BADGE_MODE = 'events';
  process.env.OPERATIONAL_BADGE_SINGLE_PROCESS = 'true';
  process.env.RAILWAY_REPLICA_COUNT = '1';
  subscribe.mockClear();
  orgReadFails = false;
});
afterEach(() => {
  delete process.env.OPERATIONAL_BADGE_MODE;
  delete process.env.OPERATIONAL_BADGE_SINGLE_PROCESS;
  delete process.env.RAILWAY_REPLICA_COUNT;
});

describe('authenticated operational badge stream', () => {
  test('registers session and tenant middleware before the stream', async () => {
    const handlers = route();
    expect(handlers.slice(0, 2)).toEqual(['authenticated-session', 'verified-tenant']);
    const res = new FakeResponse();
    await (handlers[2] as any)({ organizationId: 'org-a', user: { id: 'u1' }, orgRole: 'owner' }, res);
    expect(res.statusCode).toBe(200);
    expect(subscribe).toHaveBeenCalledWith('org-a', expect.any(Function), true);
    expect(res.writes.join('')).toContain('"organizationId":"org-a"');
    expect(res.writes.join('')).toContain('"quotes.approvals":3');
    res.end();
  });

  test('withholds approval count from a role without approval access', async () => {
    const res = new FakeResponse();
    await (route()[2] as any)({ organizationId: 'org-b', user: { id: 'u2' }, orgRole: 'member' }, res);
    expect(subscribe).toHaveBeenCalledWith('org-b', expect.any(Function), false);
    expect(res.writes.join('')).not.toContain('quotes.approvals');
    res.end();
  });

  test('rejects unsupported multi-replica topology before subscription', async () => {
    process.env.RAILWAY_REPLICA_COUNT = '2';
    const res = new FakeResponse();
    await (route()[2] as any)({ organizationId: 'org-a', user: { id: 'u1' }, orgRole: 'owner' }, res);
    expect(res.statusCode).toBe(503);
    expect(subscribe).not.toHaveBeenCalled();
  });

  test('returns a controlled error when connection authorization data cannot load', async () => {
    orgReadFails = true;
    const log = jest.spyOn(console, 'error').mockImplementation(() => {});
    const res = new FakeResponse();
    await (route()[2] as any)({ organizationId: 'org-a', user: { id: 'u1' }, orgRole: 'owner' }, res);
    expect(res.statusCode).toBe(500);
    expect(res.body).toEqual({ code: 'BADGE_EVENT_CONNECTION_FAILED' });
    expect(subscribe).not.toHaveBeenCalled();
    log.mockRestore();
  });
});
