import express from "express";
import request from "supertest";
import { beforeAll, beforeEach, describe, expect, jest, test } from "@jest/globals";

const sendEmailMock = jest.fn();

const dbMock = {
  select: jest.fn(),
  insert: jest.fn(),
  update: jest.fn(),
  delete: jest.fn(),
  transaction: jest.fn(),
  execute: jest.fn(),
};

jest.unstable_mockModule("../db", () => ({ db: dbMock }));
jest.unstable_mockModule("../tenantContext", () => ({
  getRequestOrganizationId: (req: any) => req.organizationId ?? "org_1",
}));
jest.unstable_mockModule("../emailService", () => ({
  emailService: { sendEmail: sendEmailMock },
}));
jest.unstable_mockModule("../lib/appRuntimeConfig", () => ({
  getPublicWebOrigin: () => "https://app.example.test",
}));

let registerUsersRoutes: any;

function chainResult<T>(result: T): any {
  const promise = Promise.resolve(result);
  return new Proxy(
    {},
    {
      get(_target, prop) {
        if (prop === "then") return promise.then.bind(promise);
        if (prop === "catch") return promise.catch.bind(promise);
        if (prop === "finally") return promise.finally.bind(promise);
        return () => chainResult(result);
      },
    },
  );
}

function buildApp(opts: { actorRole?: string; rejectAdmin?: boolean } = {}) {
  const app = express();
  app.use(express.json());

  registerUsersRoutes(app, {
    isAuthenticated: (req: any, _res: any, next: any) => {
      req.user = { id: "user_owner" };
      next();
    },
    tenantContext: (req: any, _res: any, next: any) => {
      req.organizationId = "org_1";
      req.orgRole = opts.actorRole ?? "owner";
      next();
    },
    requireOrgOwnerAdmin: (req: any, res: any, next: any) => {
      if (opts.rejectAdmin) {
        return res.status(403).json({ message: "Access denied. Organization Owner or Admin role required." });
      }
      req.actorOrgRole = opts.actorRole ?? "owner";
      next();
    },
    requireOrgCanInvite: (_req: any, _res: any, next: any) => next(),
    isAdminOrOwner: (_req: any, _res: any, next: any) => next(),
  });

  return app;
}

const ownerUser = {
  id: "user_owner",
  email: "owner@example.test",
  firstName: "Owner",
  lastName: "User",
  role: "employee",
  orgRole: "owner",
  isInvited: false,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

describe("users.routes organization member management", () => {
  beforeAll(async () => {
    const mod = await import("../routes/users.routes");
    registerUsersRoutes = mod.registerUsersRoutes;
  });

  beforeEach(() => {
    dbMock.select.mockReset();
    dbMock.insert.mockReset();
    dbMock.update.mockReset();
    dbMock.delete.mockReset();
    dbMock.transaction.mockReset();
    dbMock.transaction.mockImplementation(async (callback: any) => callback(dbMock));
    sendEmailMock.mockReset();
  });

  test("members list returns all users for the current organization", async () => {
    const rows = [
      ownerUser,
      { ...ownerUser, id: "user_admin", email: "admin@example.test", orgRole: "admin" },
      { ...ownerUser, id: "user_member", email: "member@example.test", orgRole: "member" },
    ];
    dbMock.select.mockReturnValue(chainResult(rows) as never);

    const res = await request(buildApp()).get("/api/users");

    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(3);
    expect(res.body.map((row: any) => row.email)).toEqual([
      "owner@example.test",
      "admin@example.test",
      "member@example.test",
    ]);
  });

  test("invite queues a credential-free notice with the membership in one transaction", async () => {
    const txMock = {
      execute: jest.fn().mockReturnValue({rows:[]}),
    };
    for (const row of [[{role:'admin'}],[{role:'admin'}],[],[],[{role:'admin'}],[],[],[{id:'new-staff'}],[],[{id:'notice'}],[]]) txMock.execute.mockReturnValueOnce({rows:row});
    dbMock.transaction.mockImplementation(async (callback: any) => callback(txMock));

    const res = await request(buildApp({ actorRole: "admin" }))
      .post("/api/users/invite")
      .send({ email: "new-user@example.test", orgRole: "member" });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(dbMock.transaction).toHaveBeenCalledTimes(1);
    expect(res.body.delivery).toBe('queued');
    expect(JSON.stringify(res.body)).not.toMatch(/password|token|secret/i);
    expect(sendEmailMock).not.toHaveBeenCalled();
  });

  test("cannot demote the last owner", async () => {
    dbMock.select
      .mockReturnValueOnce(chainResult([{ role: 'owner' }]))
      .mockReturnValueOnce(chainResult([{ userId: "user_owner", organizationId: "org_1", role: "owner" }]) as never)
      .mockReturnValueOnce(chainResult([{ count: 1 }]) as never);

    const res = await request(buildApp({ actorRole: "owner" }))
      .patch("/api/users/user_other_owner")
      .send({ orgRole: "admin" });

    expect(res.status).toBe(400);
    expect(res.body.message).toBe("Cannot remove the last owner");
    expect(dbMock.update).not.toHaveBeenCalled();
  });

  test("cannot remove the last owner", async () => {
    dbMock.select
      .mockReturnValueOnce(chainResult([{ role: 'owner' }]))
      .mockReturnValueOnce(chainResult([{ userId: "user_other_owner", organizationId: "org_1", role: "owner" }]) as never)
      .mockReturnValueOnce(chainResult([{ count: 1 }]) as never);

    const res = await request(buildApp({ actorRole: "owner" }))
      .delete("/api/users/user_other_owner");

    expect(res.status).toBe(400);
    expect(res.body.message).toBe("Cannot remove the last owner");
    expect(dbMock.delete).not.toHaveBeenCalled();
  });

  test("unauthorized role changes are rejected before mutation", async () => {
    const res = await request(buildApp({ rejectAdmin: true }))
      .patch("/api/users/user_member")
      .send({ orgRole: "admin" });

    expect(res.status).toBe(403);
    expect(dbMock.update).not.toHaveBeenCalled();
  });

  test('known operation and target IDs do not confer management authority', async () => {
    const { staffOperationsFor } = await import('../operations');
    const registry = staffOperationsFor(buildApp());
    const actor = { organizationId: 'org_1', organizationRole: 'manager', userId: 'staff', permissions: ['assistant.internal_staff'] };
    await expect(registry.read('memberships.adminDirectory', actor, {})).rejects.toMatchObject({ status: 404 });
    for (const id of ['memberships.change_role', 'memberships.remove']) {
      const input = id.endsWith('remove') ? { memberId: 'known-member' } : { memberId: 'known-member', orgRole: 'member' };
      await expect(registry.preview(id, actor, input)).rejects.toMatchObject({ status: 404 });
      await expect(registry.execute(id, actor, input, dbMock as any)).rejects.toMatchObject({ status: 404 });
    }
    expect(dbMock.select).not.toHaveBeenCalled();
  });

  test('admin cannot assign or remove an owner or use a foreign target', async () => {
    const app = buildApp({ actorRole: 'admin' });
    dbMock.select.mockReturnValueOnce(chainResult([{ role: 'admin' }]));
    expect((await request(app).patch('/api/users/known-member').send({ orgRole: 'owner' })).status).toBe(403);
    dbMock.select.mockReturnValueOnce(chainResult([{ role: 'admin' }])).mockReturnValueOnce(chainResult([{ role: 'owner' }]));
    expect((await request(app).delete('/api/users/known-owner')).status).toBe(403);
    dbMock.select.mockReturnValueOnce(chainResult([{ role: 'admin' }])).mockReturnValueOnce(chainResult([]));
    expect((await request(app).delete('/api/users/foreign-member')).status).toBe(404);
    expect((await request(app).patch('/api/users/known-member').send({ orgRole: 'member', organizationId: 'other' })).status).toBe(400);
    expect(dbMock.update).not.toHaveBeenCalled();
    expect(dbMock.delete).not.toHaveBeenCalled();
  });

  test('the native route uses the same registered role change that supports review', async () => {
    const { staffOperationsFor } = await import('../operations');
    const app = buildApp({ actorRole: 'owner' });
    const registry = staffOperationsFor(app);
    const execute = jest.spyOn(registry, 'execute');
    dbMock.select.mockReturnValueOnce(chainResult([{ role: 'owner' }])).mockReturnValueOnce(chainResult([{ role: 'member' }]));
    dbMock.update.mockReturnValueOnce(chainResult([{ role: 'admin' }]));
    const res = await request(app).patch('/api/users/known-member').send({ orgRole: 'admin' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, updatedRole: 'admin' });
    expect(execute).toHaveBeenCalledWith('memberships.change_role', expect.objectContaining({ userId: 'user_owner', organizationId: 'org_1' }), { memberId: 'known-member', orgRole: 'admin' }, dbMock);
  });

  test('direct settings operation IDs require an administrator; no tenant override is accepted', async () => {
    const { StaffOperationRegistry } = await import('../operations');
    const { readTax, updateTax, updatePrefixTools, updateEmailIntake } = await import('../operations/organizationAdmin');
    const registry = new StaffOperationRegistry();
    for (const operation of [readTax, updateTax, updatePrefixTools, updateEmailIntake]) registry.register(operation);
    const actor = { organizationId: 'org_1', organizationRole: 'employee', userId: 'staff', permissions: ['assistant.internal_staff'] };
    await expect(registry.read(readTax.id, actor, {})).rejects.toMatchObject({ status: 404 });
    for (const op of [updateTax, updatePrefixTools, updateEmailIntake]) {
      await expect(registry.execute(op.id, actor, {}, dbMock as any)).rejects.toMatchObject({ status: 404 });
    }
    await expect(registry.preview(updatePrefixTools.id, { ...actor, organizationRole: 'owner' }, { organizationId: 'foreign', enabled: true })).rejects.toMatchObject({ status: 400 });
    expect(dbMock.select).not.toHaveBeenCalled();
    expect(dbMock.update).not.toHaveBeenCalled();
  });
});
