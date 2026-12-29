import { createHash } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { jobs, orders, orderLineItems, materials, userOrganizations, jobStatuses } from "@shared/schema";
import { db } from "../db";
import { nativeReplayEvidence } from "./readEvidence";
import { JobsRepository } from "../storage/jobs.repo";
import {
  defineStaffProtected,
  defineStaffRead,
  StaffOperationError,
  type StaffOperationActor,
  type StaffOperationTransaction,
} from "./index";

const id = z.string().min(1).max(255);
const byId = z.object({ id }).strict();
const staff = { available: () => true, authorize: () => {} };
const admin = {
  ...staff,
  available: (a: StaffOperationActor) => ["owner", "admin"].includes(a.organizationRole ?? ""),
};
const revision = (row: unknown) => createHash("sha256").update(JSON.stringify(row)).digest("hex");
const repo = (tx?: StaffOperationTransaction) => new JobsRepository(tx ?? db);
const statusPath = "/api/settings/job-statuses";
const statusFields = z
  .object({
    key: z.string().min(1).max(50),
    label: z.string().min(1).max(100),
    position: z.number().int(),
    badgeVariant: z.string().max(50).optional(),
    isDefault: z.boolean().optional(),
  })
  .strict();
async function statusRow(org: string, id: string, tx?: StaffOperationTransaction) {
  const query = (tx ?? db)
    .select()
    .from(jobStatuses)
    .where(and(eq(jobStatuses.organizationId, org), eq(jobStatuses.id, id)));
  const [row] = await (tx ? query.for("update") : query);
  if (!row) throw new StaffOperationError(404, "Job status not found");
  return row;
}
const statuses = defineStaffRead({
  ...admin,
  id: "jobs.statuses.list",
  description: "List the organization’s configurable job stages.",
  input: z.object({}).strict(),
  transports: [{ method: "GET", path: statusPath }],
  evidence: nativeReplayEvidence('jobs.statuses.list', (a) => repo().getJobStatuses(a.organizationId)),
  read: (a) => repo().getJobStatuses(a.organizationId),
});
const create = defineStaffProtected({
  ...admin,
  id: "jobs.statuses.create",
  description: "Create a configurable job stage.",
  version: "1",
  effects: ["Add the reviewed job stage to the organization"],
  input: statusFields,
  transports: [{ method: "POST", path: statusPath }],
  async preview(a, input, tx) {
    const rows = await repo(tx).getJobStatuses(a.organizationId);
    if (rows.some((s) => s.key === input.key)) throw new StaffOperationError(409, "Job status key already in use");
    return {
      summary: `Create job status ${input.label}`,
      details: { ...input },
      revision: revision(rows.map((s) => [s.id, s.updatedAt]).sort()),
    };
  },
  execute: (a, input, tx) => repo(tx).createJobStatus(a.organizationId, input),
});
const patchStatus = defineStaffProtected({
  ...admin,
  id: "jobs.statuses.update",
  description: "Edit the selected internal job stage.",
  version: "1",
  effects: ["Change the selected job stage configuration"],
  input: statusFields
    .partial()
    .extend({ id })
    .refine((v) => Object.keys(v).length > 1),
  transports: [{ method: "PATCH", path: statusPath + "/:id" }],
  completedReceipt: 'Completed the job stage edit.',
  async authorizeReceipt(a, { id }, tx) {
    await statusRow(a.organizationId, id, tx);
  },
  authorizeHistoricalReview(a, { id }, details) {
    const current=details.current as {id?:unknown;organizationId?:unknown} | undefined;
    if(current?.id!==id || current.organizationId!==a.organizationId) throw new StaffOperationError(404,'Historical job stage unavailable');
  },
  async preview(a, { id, ...input }, tx) {
    const row = await statusRow(a.organizationId, id, tx);
    return {
      summary: `Edit job status ${row.label}`,
      details: { current: row, changes: input },
      revision: revision(row),
    };
  },
  async execute(a, { id, ...input }, tx) {
    await statusRow(a.organizationId, id, tx);
    return repo(tx).updateJobStatus(a.organizationId, id, input);
  },
});
const remove = defineStaffProtected({
  ...admin,
  id: "jobs.statuses.delete",
  description: "Delete a configured job stage.",
  version: "1",
  effects: ["Delete this status configuration; existing job status keys are not rewritten"],
  input: byId,
  transports: [{ method: "DELETE", path: statusPath + "/:id" }],
  completedReceipt: 'Completed the job stage deletion.',
  async preview(a, { id }, tx) {
    const row = await statusRow(a.organizationId, id, tx);
    const used = await (tx ?? db)
      .select({ id: jobs.id })
      .from(jobs)
      .where(and(eq(jobs.organizationId, a.organizationId), eq(jobs.statusKey, row.key)))
      .orderBy(jobs.id);
    return {
      summary: `Delete job status ${row.label}`,
      details: { organizationId: a.organizationId, id, key: row.key, label: row.label, jobsUsingStatus: used.length },
      revision: revision([row, used]),
    };
  },
  authorizeReceipt(a, { id }, _tx, details) {
    if (details.organizationId !== a.organizationId || details.id !== id)
      throw new StaffOperationError(404, "Job status unavailable");
  },
  authorizeHistoricalReview(a, { id }, details) {
    if(details.organizationId!==a.organizationId || details.id!==id) throw new StaffOperationError(404,'Historical job stage unavailable');
  },
  async execute(a, { id }, tx) {
    await statusRow(a.organizationId, id, tx);
    await repo(tx).deleteJobStatus(a.organizationId, id);
    return null;
  },
});

async function jobRow(org: string, id: string, tx?: StaffOperationTransaction) {
  const q = (tx ?? db)
    .select({ job: jobs, orderNumber: orders.orderNumber, description: orderLineItems.description })
    .from(jobs)
    .innerJoin(orders, and(eq(orders.id, jobs.orderId), eq(orders.organizationId, org)))
    .innerJoin(orderLineItems, and(eq(orderLineItems.id, jobs.orderLineItemId), eq(orderLineItems.orderId, orders.id)))
    .where(and(eq(jobs.organizationId, org), eq(jobs.id, id)));
  const [row] = await (tx ? q.for("update") : q);
  if (!row) throw new StaffOperationError(404, "Job not found");
  return row;
}
const list = defineStaffRead({
  ...staff,
  id: "jobs.list", mcpRead: true,
  description: "List internal job records by order, assignee or configured status.",
  input: z.object({ statusKey: id.optional(), assignedToUserId: id.optional(), orderId: id.optional() }).strict(),
  transports: [{ method: "GET", path: "/api/jobs" }],
  async read(a, input) {
    return (await repo().getJobs(a.organizationId, input)).map(({ order, orderLineItem, specsJson, ...job }) => ({
      ...job,
      order: order && { id: order.id, orderNumber: order.orderNumber, dueDate: order.dueDate },
      orderLineItem: orderLineItem && {
        id: orderLineItem.id,
        productType: orderLineItem.productType,
        quantity: orderLineItem.quantity,
        materialId: orderLineItem.materialId,
      },
    }));
  },
});
const detail = defineStaffRead({
  ...staff,
  id: "jobs.detail", mcpRead: true,
  description: "Inspect the selected job with its notes and status timeline.",
  input: byId,
  transports: [{ method: "GET", path: "/api/jobs/:id" }],
  async read(a, { id }) {
    await jobRow(a.organizationId, id);
    const row = await repo().getJob(a.organizationId, id);
    if (!row) throw new StaffOperationError(404, "Job not found");
    const { order, orderLineItem, specsJson, ...job } = row;
    return {
      ...job,
      order: order && {
        id: order.id,
        orderNumber: order.orderNumber,
        dueDate: order.dueDate,
        status: order.status,
        priority: order.priority,
      },
      orderLineItem: orderLineItem && {
        id: orderLineItem.id,
        quantity: orderLineItem.quantity,
        description: orderLineItem.description,
        totalPrice: orderLineItem.totalPrice,
        productType: orderLineItem.productType,
        materialId: orderLineItem.materialId,
      },
    };
  },
});
const changes = byId
  .extend({
    statusKey: z.string().min(1).max(50).optional(),
    assignedTo: id.nullish(),
    assignedToUserId: id.nullish(),
    notes: z.string().max(10000).optional(),
    rollWidthUsedInches: z.number().finite().positive().max(99999999.99).nullish(),
    materialId: id.nullish(),
  })
  .refine((v) => Object.keys(v).length > 1 && !(v.assignedTo !== undefined && v.assignedToUserId !== undefined));
async function jobChanges(a: StaffOperationActor, input: z.infer<typeof changes>, tx?: StaffOperationTransaction) {
  const { job, orderNumber, description } = await jobRow(a.organizationId, input.id, tx);
  const { id, assignedToUserId, ...fields } = input;
  const patch = { ...fields, ...(assignedToUserId !== undefined && { assignedTo: assignedToUserId }) };
  const runner = tx ?? db;
  const refs: Record<string, unknown> = {};
  if (patch.assignedTo) {
    const [member] = await runner
      .select({ role: userOrganizations.role })
      .from(userOrganizations)
      .where(
        and(eq(userOrganizations.organizationId, a.organizationId), eq(userOrganizations.userId, patch.assignedTo)),
      );
    if (!member || !["owner", "admin", "manager", "employee"].includes(member.role))
      throw new StaffOperationError(404, "Staff assignee not found");
    refs.assigneeRole = member.role;
  }
  if (patch.materialId) {
    const [material] = await runner
      .select({ name: materials.name })
      .from(materials)
      .where(and(eq(materials.organizationId, a.organizationId), eq(materials.id, patch.materialId)));
    if (!material) throw new StaffOperationError(404, "Material not found");
    refs.material = material.name;
  }
  if (patch.statusKey) {
    const [status] = await runner
      .select({ label: jobStatuses.label })
      .from(jobStatuses)
      .where(and(eq(jobStatuses.organizationId, a.organizationId), eq(jobStatuses.key, patch.statusKey)));
    if (!status) throw new StaffOperationError(404, "Job status not found");
    refs.status = status.label;
  }
  return { job, orderNumber, description, refs, patch };
}
const edit = defineStaffProtected({
  ...staff,
  id: "jobs.update",
  version: "1",
  description: "Edit internal job status, assignment, notes or material tracking.",
  input: changes,
  effects: ["Apply reviewed job fields and log status changes"],
  transports: [{ method: "PATCH", path: "/api/jobs/:id" }],
  async authorizeReceipt(a, { id }, tx) {
    await jobRow(a.organizationId, id, tx);
  },
  async preview(a, input, tx) {
    const { job, orderNumber, description, refs, patch } = await jobChanges(a, input, tx);
    return {
      summary: `Edit job on order ${orderNumber}`,
      details: { orderNumber, description, id: job.id, changes: patch, ...refs },
      revision: revision([job, refs]),
    };
  },
  async execute(a, input, tx) {
    const { patch } = await jobChanges(a, input, tx);
    return repo(tx).updateJob(a.organizationId, input.id, patch, a.userId);
  },
});
const note = defineStaffProtected({
  ...staff,
  id: "jobs.addNote",
  version: "1",
  description: "Append a note to an internal job record.",
  input: byId.extend({ noteText: z.string().trim().min(1).max(10000) }),
  effects: ["Append the note under the acting staff identity"],
  transports: [{ method: "POST", path: "/api/jobs/:id/notes" }],
  async authorizeReceipt(a, { id }, tx) {
    await jobRow(a.organizationId, id, tx);
  },
  async preview(a, { id, noteText }, tx) {
    const { job, orderNumber, description } = await jobRow(a.organizationId, id, tx);
    return {
      summary: `Add job note on order ${orderNumber}`,
      details: { id, orderNumber, description, noteText },
      revision: revision(job),
    };
  },
  async execute(a, { id, noteText }, tx) {
    await jobRow(a.organizationId, id, tx);
    return repo(tx).addJobNote(id, noteText, a.userId, a.organizationId);
  },
});
export const jobOperations = [statuses, create, patchStatus, remove, list, detail, edit, note];
