import { and, asc, eq, gt, inArray, notInArray } from "drizzle-orm";
import { orderAuditLog, orderLineItems, orders, productTypes, products, productionJobs, productionRunMembers, productionRuns } from "@shared/schema";
import { isCanceledOrder, isOperationallyActiveProductionJob } from "@shared/operationalState";
import { ACTIVE_PRODUCTION_RUN_STATUSES } from "@shared/productionRunLifecycle";
import { normalizeProductionStationKey } from "@shared/productionStations";
import { plannedPrinterForStation, type OrderLinePrinterView, type PlannedLinePrinter } from "@shared/orderLinePrinter";
import { db } from "../db";
import { StaffOperationError, type StaffOperationActor, type StaffOperationTransaction } from "../operations";
import { getProductionConfigForOrganization, resolvePrinterOptionsForStation } from "../routes/production.shared";
import { resolveLineProductionDestination } from "./productionRoutingResolver";
import { isProductionEligibleBundleLineItem } from "./productionScheduling";
import { isDesignOwnershipJob, isPrepressOwnershipJob } from "./productionOwnership";
import { lockWorkflowLines } from "./workflowMutationLock";

type Reader = typeof db | StaffOperationTransaction;
type JobPrinter = Pick<typeof productionJobs.$inferSelect, "stationKey" | "assignedPrinterName" | "assignedPrinterId">;
type LineJob = JobPrinter & Pick<typeof productionJobs.$inferSelect, "id" | "status" | "updatedAt">;
type RunPrinter = { runId: string; runNumber: number; stationKey: string; printer: PlannedLinePrinter | null };

function printerChoice(job: JobPrinter | undefined): PlannedLinePrinter | null {
  const stationKey = normalizeProductionStationKey(job?.stationKey);
  const printerId = job?.assignedPrinterId?.trim() || null;
  const printerName = job?.assignedPrinterName?.trim() || printerId;
  return stationKey && printerName ? { stationKey, printerName, printerId } : null;
}

export function resolveSavedLinePrinter(choices: (PlannedLinePrinter | null)[]) {
  const assigned = choices.filter((choice): choice is PlannedLinePrinter => choice !== null);
  const keys = new Set(assigned.map(choice => JSON.stringify([choice.stationKey, choice.printerName.toLowerCase()])));
  const ids = new Set(assigned.flatMap(choice => choice.printerId ? [choice.printerId] : []));
  const mixed = keys.size > 1 || ids.size > 1;
  return { mixed, printer: mixed ? null : assigned.find(choice => choice.printerId) ?? assigned[0] ?? null };
}

async function loadLinePrinterFacts(reader: Reader, organizationId: string, orderId: string, lineIds: string[]) {
  const jobs = new Map<string, LineJob[]>();
  const runs = new Map<string, RunPrinter[]>();
  if (!lineIds.length) return { jobs, runs };
  const [jobRows, runRows] = await Promise.all([
    reader.select({
      id: productionJobs.id, lineItemId: productionJobs.lineItemId, stationKey: productionJobs.stationKey,
      stepKey: productionJobs.stepKey, status: productionJobs.status, updatedAt: productionJobs.updatedAt,
      assignedPrinterId: productionJobs.assignedPrinterId, assignedPrinterName: productionJobs.assignedPrinterName,
    }).from(productionJobs).where(and(
      eq(productionJobs.organizationId, organizationId), eq(productionJobs.orderId, orderId), inArray(productionJobs.lineItemId, lineIds),
      notInArray(productionJobs.status, ["void", "canceled", "cancelled"]),
    )),
    reader.select({
      lineId: productionRunMembers.orderLineItemId, runId: productionRuns.id,
      runNumber: productionRuns.runNumber, stationKey: productionRuns.stationKey,
    }).from(productionRunMembers).innerJoin(productionRuns, and(
      eq(productionRuns.id, productionRunMembers.productionRunId), eq(productionRuns.organizationId, organizationId),
    )).where(and(
      eq(productionRunMembers.organizationId, organizationId), inArray(productionRunMembers.orderLineItemId, lineIds),
      inArray(productionRuns.status, [...ACTIVE_PRODUCTION_RUN_STATUSES]), gt(productionRunMembers.remainingQuantity, 0),
    )),
  ]);
  for (const row of jobRows) {
    if (!row.lineItemId || !normalizeProductionStationKey(row.stationKey) || isPrepressOwnershipJob(row) || isDesignOwnershipJob(row)) continue;
    const matches = jobs.get(row.lineItemId);
    if (matches) matches.push(row);
    else jobs.set(row.lineItemId, [row]);
  }
  if (!runRows.length) return { jobs, runs };

  // The run board assigns the machine through its first member's native job.
  const leadJobs = await reader.select({
    runId: productionRunMembers.productionRunId,
    stationKey: productionJobs.stationKey,
    assignedPrinterId: productionJobs.assignedPrinterId, assignedPrinterName: productionJobs.assignedPrinterName,
  }).from(productionRunMembers)
    .innerJoin(orderLineItems, eq(orderLineItems.id, productionRunMembers.orderLineItemId))
    .innerJoin(orders, and(eq(orders.id, orderLineItems.orderId), eq(orders.organizationId, organizationId)))
    .innerJoin(productionJobs, and(eq(productionJobs.organizationId, organizationId), eq(productionJobs.id, productionRunMembers.productionJobId)))
    .where(and(eq(productionRunMembers.organizationId, organizationId), inArray(productionRunMembers.productionRunId, runRows.map(row => row.runId))))
    // Same member order as listProductionRuns.
    .orderBy(asc(orders.orderNumber), asc(orderLineItems.sortOrder), asc(orderLineItems.createdAt), asc(productionRunMembers.id));
  const printerByRun = new Map<string, PlannedLinePrinter | null>();
  for (const lead of leadJobs) if (!printerByRun.has(lead.runId)) printerByRun.set(lead.runId, printerChoice(lead));
  for (const { lineId, ...run } of runRows) {
    const source = { ...run, printer: printerByRun.get(run.runId) ?? null };
    const matches = runs.get(lineId);
    if (matches) matches.push(source);
    else runs.set(lineId, [source]);
  }
  return { jobs, runs };
}

export async function loadDuplicatePrinterChoices(reader: Reader, organizationId: string, orderId: string,
  lines: Pick<typeof orderLineItems.$inferSelect, "id" | "plannedPrinter">[]) {
  const facts = await loadLinePrinterFacts(reader, organizationId, orderId, lines.map(line => line.id));
  return new Map(lines.map(line => {
    const saved = resolveSavedLinePrinter([
      ...(facts.jobs.get(line.id) ?? []).map(printerChoice),
      ...(facts.runs.get(line.id) ?? []).map(run => run.printer),
    ]);
    return [line.id, saved.mixed ? null : saved.printer ?? line.plannedPrinter];
  }));
}

export function canAssignOrderLinePrinter(actor: StaffOperationActor) {
  return actor.permissions.includes("assistant.production.update_job_status");
}

async function readLinePrinterStates(reader: Reader, actor: StaffOperationActor, orderId: string, lineId?: string) {
  const { organizationId } = actor;
  const lines = await reader.select({
    line: orderLineItems,
    order: { state: orders.state, status: orders.status, canceledAt: orders.canceledAt },
    requiresProductionJob: products.requiresProductionJob,
    workflowIntent: products.workflowIntent,
    productType: { name: productTypes.name, defaultStationKey: productTypes.defaultStationKey },
  }).from(orderLineItems)
    .innerJoin(orders, and(eq(orders.id, orderLineItems.orderId), eq(orders.organizationId, organizationId)))
    .leftJoin(products, and(eq(products.id, orderLineItems.productId), eq(products.organizationId, organizationId)))
    .leftJoin(productTypes, and(eq(productTypes.id, products.productTypeId), eq(productTypes.organizationId, organizationId)))
    .where(and(eq(orderLineItems.orderId, orderId), lineId ? eq(orderLineItems.id, lineId) : undefined));
  if (!lines.length) return [];

  const [facts, config] = await Promise.all([
    loadLinePrinterFacts(reader, organizationId, orderId, lines.map(({ line }) => line.id)),
    getProductionConfigForOrganization(organizationId, reader),
  ]);
  return lines.map(({ line, order, requiresProductionJob, workflowIntent, productType }) => {
    const jobs = facts.jobs.get(line.id) ?? [];
    const runs = facts.runs.get(line.id) ?? [];
    const [run] = runs;
    const activeJobs = jobs.filter(isOperationallyActiveProductionJob);
    const [activeJob] = activeJobs;
    const saved = resolveSavedLinePrinter([...jobs.map(printerChoice), ...runs.map(memberRun => memberRun.printer)]);
    const target = resolveLineProductionDestination({ ...productType, name: productType?.name || line.productType }, line.specsJson);
    const stationKey = normalizeProductionStationKey(run?.stationKey ?? activeJob?.stationKey ?? saved.printer?.stationKey ?? target.stationKey);
    const current = run ? run.printer : activeJob ? printerChoice(activeJob) : saved.printer ?? plannedPrinterForStation(line.plannedPrinter, stationKey);
    const block = saved.mixed ? "mixed" : runs.length ? "combined_run" : activeJobs.length > 1 ? "multiple_jobs" : undefined;
    const eligible = isProductionEligibleBundleLineItem({ ...line, requiresProductionJob: requiresProductionJob === true, workflowIntent });
    const options = stationKey ? resolvePrinterOptionsForStation(config, stationKey) : [];
    const editable = canAssignOrderLinePrinter(actor) && eligible && options.length > 0 && !block &&
      !isCanceledOrder(order) && order.state !== "closed" && line.status !== "complete" && line.status !== "canceled" &&
      (Boolean(activeJob) || jobs.length === 0);
    const view: OrderLinePrinterView | null = (stationKey && eligible) || current || block
      ? { stationKey, printerName: saved.mixed ? null : current?.printerName ?? null, options, editable, block, runNumber: run?.runNumber }
      : null;
    return { line, activeJob, view };
  });
}

export async function getOrderLinePrinterViews(actor: StaffOperationActor, orderId: string) {
  const states = await readLinePrinterStates(db, actor, orderId);
  return new Map(states.map(({ line, view }) => [line.id, view]));
}

export async function reviewOrderLinePrinter(tx: StaffOperationTransaction | undefined, actor: StaffOperationActor, input: {
  orderId: string; lineItemId: string; stationKey: PlannedLinePrinter["stationKey"]; printerName: string;
}) {
  if (!canAssignOrderLinePrinter(actor)) throw new StaffOperationError(403, "You do not have permission to assign printers.");
  if (tx) await lockWorkflowLines(tx, actor.organizationId, [input.lineItemId]);
  const [state] = await readLinePrinterStates(tx ?? db, actor, input.orderId, input.lineItemId);
  if (!state) throw new StaffOperationError(404, "Order line not found.");
  const { view } = state;
  if (!view?.editable || input.stationKey !== view.stationKey) {
    const message = view?.block === "combined_run" ? "Change the printer from the Combined Run."
      : view?.block ? "Check the individual production jobs before changing their printers."
      : "This line's printer is no longer editable here. Refresh the order to review its current assignment.";
    throw new StaffOperationError(409, message);
  }
  if (!view.options.includes(input.printerName)) throw new StaffOperationError(409, "This printer is no longer available for the line's production station.");
  return state;
}

export async function saveOrderLinePrinterPlan(tx: StaffOperationTransaction, actor: StaffOperationActor,
  line: Pick<typeof orderLineItems.$inferSelect, "id" | "orderId" | "plannedPrinter">, plan: PlannedLinePrinter) {
  if (line.plannedPrinter?.stationKey === plan.stationKey && line.plannedPrinter.printerName === plan.printerName) return;
  await tx.update(orderLineItems).set({ plannedPrinter: plan, updatedAt: new Date() })
    .where(and(eq(orderLineItems.id, line.id), eq(orderLineItems.orderId, line.orderId)));
  await tx.insert(orderAuditLog).values({
    orderId: line.orderId, orderLineItemId: line.id, userId: actor.userId, actionType: "production_printer_planned",
    note: "Selected " + plan.printerName + " for production.", metadata: { from: line.plannedPrinter, to: plan },
  });
}
