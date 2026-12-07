import { afterAll, beforeAll, expect, test } from "@jest/globals";
import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import {
  organizations,
  users,
  userOrganizations,
  organizationAiSettings,
  products,
  orders,
  orderLineItems,
  jobs,
  jobStatuses,
  jobNotes,
  auditLogs,
  orderAuditLog,
  stations,
  productionJobs,
} from "@shared/schema";
import { db, pool } from "../db";
import { registerDesignRoutes } from "../routes/design.routes";
import { registerJobsRoutes } from "../routes/jobs.routes";
import { registerAssistantExecutionRoutes } from "../routes/assistantExecution.routes";
import { staffOperationsFor } from "../operations";
import { createCleanCapabilityGateway } from "../services/assistant/cleanCapabilityGateway";
import { dispatchNativeGoFixture } from "./helpers/nativeGoFixture";
import { safeTestDatabaseUrl } from "./helpers/safeTestDatabase";

const url = safeTestDatabaseUrl({ TEST_DATABASE_URL: process.env.TEST_DATABASE_URL });
if (!url || url !== process.env.DATABASE_URL || new URL(url).hostname !== "127.0.0.1")
  throw Error("Loopback test database required");
const organizationId = randomUUID(),
  userId = randomUUID(),
  lineItemId = randomUUID(),
  jobId = randomUUID(),
  statusKey = randomUUID();
const actor = { organizationId, userId, organizationRole: "admin", permissions: ["assistant.internal_staff"] };
const app = express();
app.use(express.json());
const identity: express.RequestHandler = (req, _res, next) => {
  Object.assign(req, { organizationId, orgRole: req.header("x-role") ?? "admin", user: { id: userId, role: "admin" } });
  next();
};
const middleware = {
  isAuthenticated: identity,
  tenantContext: identity,
  assertInternalUser: () => true,
  isAdminOrOwner: identity,
  requireOrgOwnerAdmin: identity,
};
registerDesignRoutes(app, middleware);
registerJobsRoutes(app, middleware);
registerAssistantExecutionRoutes(app, middleware);
const registry = staffOperationsFor(app),
  gateway = createCleanCapabilityGateway({ vision: false, staffOperations: registry });
const review = (op: string, input: Record<string, unknown>) => dispatchNativeGoFixture(app, gateway, actor, op, input);
async function confirmTwice(plan: Awaited<ReturnType<typeof review>>) {
  for (let i = 0; i < 2; i++) {
    const r = await plan.go();
    expect({ status: r.status, error: r.body.error ?? r.body.message }).toEqual({ status: 200, error: undefined });
  }
}
beforeAll(async () => {
  await db.insert(organizations).values({ id: organizationId, name: "Design fixture", slug: organizationId });
  await db.insert(users).values({ id: userId, role: "admin" });
  await db.insert(userOrganizations).values({ organizationId, userId, role: "admin" });
  await db
    .insert(organizationAiSettings)
    .values({ orgId: organizationId, mode: "printershero_managed", isEnabled: true, assistantEnabled: true });
  const [product] = await db
    .insert(products)
    .values({ organizationId, name: "Design product", description: "Synthetic" })
    .returning();
  const [order] = await db
    .insert(orders)
    .values({ organizationId, orderNumber: randomUUID(), createdByUserId: userId })
    .returning();
  await db
    .insert(orderLineItems)
    .values({
      id: lineItemId,
      orderId: order.id,
      productId: product.id,
      description: "Proof sheet",
      quantity: 1,
      unitPrice: "1",
      totalPrice: "1",
      workflowState: "needs_design",
      requiresDesign: true,
    });
  await request(app)
    .post("/api/settings/job-statuses")
    .send({ key: statusKey, label: "Cutting", position: 1 })
    .expect(200);
  await db
    .insert(jobs)
    .values({
      id: jobId,
      organizationId,
      orderId: order.id,
      orderLineItemId: lineItemId,
      productType: "roll",
      statusKey,
    });
});
afterAll(() => pool.end());
test("design start preview leaves parent and owner untouched; native and reviewed transitions use canonical routing and return upstream", async () => {
  const [product] = await db
    .insert(products)
    .values({ organizationId, name: "Vertex", description: "Fixture" })
    .returning();
  const [order] = await db
    .insert(orders)
    .values({ organizationId, orderNumber: randomUUID(), createdByUserId: userId, status: "new" })
    .returning();
  const [line] = await db
    .insert(orderLineItems)
    .values({
      orderId: order.id,
      productId: product.id,
      description: "Workflow panel",
      quantity: 1,
      unitPrice: "1",
      totalPrice: "1",
      workflowState: "needs_design",
      designStatus: "needs_design",
      requiresDesign: true,
      requiresPrepress: true,
      requiresProofApproval: true,
    })
    .returning();
  await db
    .insert(stations)
    .values(["design", "prepress"].map((key) => ({ id: randomUUID(), organizationId, key, name: key, active: true })));
  const start = await review("design.start", { lineItemId: line.id, note: "Sketch" });
  expect((await db.select().from(orders).where(eq(orders.id, order.id)))[0].status).toBe("new");
  expect(await db.select().from(productionJobs).where(eq(productionJobs.lineItemId, line.id))).toHaveLength(0);
  await confirmTwice(start);
  const complete = await review("design.complete", { lineItemId: line.id });
  await confirmTwice(complete);
  const [done] = await db.select().from(orderLineItems).where(eq(orderLineItems.id, line.id));
  expect(done.workflowState).toBe("awaiting_proof_approval");
  const owner = (await db.select().from(productionJobs).where(eq(productionJobs.lineItemId, line.id))).find(
    (j) => j.stationKey === "prepress",
  )!;
  const args = {
    lineItemId: line.id,
    expectedWorkflowState: done.workflowState,
    expectedUpdatedAt: done.updatedAt.toISOString(),
    expectedOwnerJobId: owner.id,
    destination: "design",
    reason: "Revise artwork",
  };
  await expect(
    registry.preview("jobs.returnUpstream", { ...actor, organizationRole: "employee" }, args),
  ).rejects.toThrow();
  await confirmTwice(await review("jobs.returnUpstream", args));
  expect((await db.select().from(orderLineItems).where(eq(orderLineItems.id, line.id)))[0].workflowState).toBe(
    "needs_design",
  );
});
test("native design timer invalidates a pending review; approved pause has one timeline entry, corrected time is admin-only", async () => {
  const base = `/api/design/line-item/${lineItemId}`;
  const args = { lineItemId, noteText: "Check bleed", noteKind: "blocker_update" };
  await expect(registry.preview("design.notes", { ...actor, organizationId: randomUUID() }, args)).rejects.toThrow();
  await request(app)
    .post(base + "/notes")
    .send({ ...args, userId })
    .expect(400);
  await expect(
    registry.preview(
      "design.time-adjustments",
      { ...actor, organizationRole: "employee" },
      { lineItemId, reason: "Estimate", adjustedTotalMinutes: 4 },
    ),
  ).rejects.toThrow();
  const stale = await review("design.notes", args);
  await request(app)
    .post(base + "/session")
    .send({ action: "start" })
    .expect(200);
  expect((await stale.go()).status).not.toBe(200);
  await confirmTwice(await review("design.session", { lineItemId, action: "pause" }));
  const timeline = await db.select().from(orderAuditLog).where(eq(orderAuditLog.orderLineItemId, lineItemId));
  expect(timeline.map((x) => x.actionType).sort()).toEqual(["design_paused", "design_started"]);
  const note = await review("design.notes", args);
  await note.go().expect(200);
  await note.go().expect(200);
  expect(
    (await db.select().from(auditLogs).where(eq(auditLogs.entityId, lineItemId))).filter(
      (x) => x.actionType === "design_note_added",
    ),
  ).toEqual([
    expect.objectContaining({
      userId,
      organizationId,
      newValues: { noteText: args.noteText, noteKind: args.noteKind },
    }),
  ]);
  const workspace = await registry.read("design.workspace", actor, { lineItemId });
  expect(workspace).toMatchObject({ session: { status: "paused" }, notes: [{ noteKind: "blocker_update" }] });
});
test("real job assignment, job note and configuration reviews reject stale or foreign targets without duplicate writes", async () => {
  const path = `/api/jobs/${jobId}`;
  await request(app).patch(path).send({ assignedToUserId: randomUUID() }).expect(404);
  await request(app).patch(path).send({ organizationId: randomUUID(), notes: "wrong" }).expect(400);
  await expect(
    registry.preview("jobs.addNote", { ...actor, organizationId: randomUUID() }, { id: jobId, noteText: "wrong" }),
  ).rejects.toThrow();
  const args = { id: jobId, noteText: "Trim to size" };
  const stale = await review("jobs.addNote", args);
  await request(app).patch(path).send({ assignedToUserId: userId, rollWidthUsedInches: 24 }).expect(200);
  expect((await stale.go()).status).not.toBe(200);
  await confirmTwice(await review("jobs.addNote", args));
  expect(await db.select().from(jobNotes).where(eq(jobNotes.jobId, jobId))).toEqual([
    expect.objectContaining({ userId, organizationId, noteText: args.noteText }),
  ]);
  await request(app).patch(path).send({ assignedToUserId: null }).expect(200);
  expect((await request(app).get(path).expect(200)).body.data).toMatchObject({
    assignedToUserId: null,
    rollWidthUsedInches: "24.00",
    notesLog: [{ noteText: args.noteText }],
  });
  const row = (await request(app).get("/api/settings/job-statuses").expect(200)).body.data[0];
  const status = await review("jobs.statuses.update", { id: row.id, label: "Creasing" });
  await request(app)
    .patch("/api/settings/job-statuses/" + row.id)
    .send({ label: "Finishing" })
    .expect(200);
  expect((await status.go()).status).not.toBe(200);
});

test('job stage history retains edited values and completed edit or deletion receipts',async()=>{
  const previous=process.env.SESSION_SECRET;
  process.env.SESSION_SECRET='disposable-job-stage-history-only';
  try {
    const [row]=await db.insert(jobStatuses).values({organizationId,key:randomUUID(),label:'Before',position:7}).returning();
    const original=(await registry.readWithReceipt('jobs.statuses.list',actor,{})).receipt;
    expect(original).not.toBeNull();
    await db.update(jobStatuses).set({label:'After'}).where(eq(jobStatuses.id,row.id));
    await expect(registry.verifyReadReceipt('jobs.statuses.list',actor,original)).resolves.toBeUndefined();
    const edit=await review('jobs.statuses.update',{id:row.id,label:'Edited'});
    const editSnapshot=await registry.preview('jobs.statuses.update',actor,{id:row.id,label:'Edited'});
    await confirmTwice(edit);
    await expect(registry.authorizeSavedReview('jobs.statuses.update',actor,editSnapshot)).rejects.toThrow();
    await expect(registry.authorizeCompletedReview('jobs.statuses.update',actor,editSnapshot)).resolves.toBeUndefined();
    expect(await registry.authorizeMinimalCompletion('jobs.statuses.update',actor,editSnapshot)).toBe('Completed the job stage edit.');
    const deletion=await review('jobs.statuses.delete',{id:row.id});
    const deleteSnapshot=await registry.preview('jobs.statuses.delete',actor,{id:row.id});
    await confirmTwice(deletion);
    await expect(registry.authorizeSavedReview('jobs.statuses.delete',actor,deleteSnapshot)).rejects.toThrow();
    await expect(registry.authorizeCompletedReview('jobs.statuses.delete',actor,deleteSnapshot)).resolves.toBeUndefined();
    expect(await registry.authorizeMinimalCompletion('jobs.statuses.delete',actor,deleteSnapshot)).toBe('Completed the job stage deletion.');
    await expect(registry.verifyReadReceipt('jobs.statuses.list',actor,original)).rejects.toThrow();
  } finally {if(previous===undefined) delete process.env.SESSION_SECRET; else process.env.SESSION_SECRET=previous;}
});
