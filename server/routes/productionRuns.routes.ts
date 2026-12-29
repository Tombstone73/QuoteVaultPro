import { resolveProductionStationWork } from "../services/productionStationPopulation";
import { normalizeProductionStationKey } from "@shared/productionStations";
import busboy from "busboy";
import { createHash } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { lineItemFiles, productionJobs, productionRuns, productionRunMembers } from '@shared/schema';
import { db } from '../db';
import { defineStaffRead, defineStaffProtected, staffOperationsFor, staffActorFromRequest, StaffOperationError, type StaffOperationActor, type StaffOperationTransaction } from '../operations';
import { boundedStaffDocument } from '../operations/boundedStaffDocument';
import { productionRunReview } from '../services/productionRunReview';
import { runOriginal, stageRunOriginal } from '../services/productionRunOriginal';
import { withOperationalEventScope } from '../services/operationalDependencyEvents';
import type { Express } from "express";
import { z } from "zod";
import { getRequestOrganizationId } from "../tenantContext";
import { hasAdminOrOwnerOperationalRole, normalizeRole } from "@shared/roleAccess";
import {
  createPrepressProductionRun,
  createProductionRunInTransaction,
  downloadProductionRunFile,
  listProductionRunFiles,
  listProductionRuns,
  ProductionRunError,
  buildPlannedProductionRunOutcomeMembers,
  plannedSheetMemberOutcomes,
  completeCanceledProductionRunReturnToPrepress,
  recordProductionRunOutcomeInTransaction,
  recordProductionRunSheetProgress,
  reconcileCanceledProductionRun,
  returnProductionRunMembersToPrepress,
  returnProductionRunToPrepress,
  repairCompletedProductionRunFulfillmentHandoff,
  reopenCompletedProductionRun,
  retireProductionRunFile,
  transitionProductionRunInTransaction,
} from "../services/productionRunService";

const sheetPlanInputsSchema = z.object({
  sheetWidth: z.number().positive().nullable(),
  sheetHeight: z.number().positive().nullable(),
  allowRotation: z.boolean(),
  bleed: z.number().nonnegative(),
  spacing: z.number().nonnegative(),
  marginTop: z.number().nonnegative(),
  marginRight: z.number().nonnegative(),
  marginBottom: z.number().nonnegative(),
  marginLeft: z.number().nonnegative(),
}).strict();
const sheetPlanCalculatedSchema = z.object({
  canAutoPlan: z.boolean(),
  reason: z.string().nullable(),
  reasonCode: z.enum(["none", "empty", "missing_layout", "missing_inputs", "mixed_size", "item_too_large", "layout_error"]),
  inputKey: z.string().min(1),
  calculatorVersion: z.string().min(1),
  totalQuantity: z.number(),
  plannedSheetCount: z.number().int().positive().nullable(),
  nominalPiecesPerSheet: z.number().int().positive().nullable(),
  sheetWidth: z.number().positive().nullable(),
  sheetHeight: z.number().positive().nullable(),
  printPasses: z.number().int().positive().nullable(),
  fullSheets: z.number().int().nonnegative().nullable(),
  partialSheetPieces: z.number().int().nonnegative().nullable(),
  memberQuantities: z.array(z.object({ lineItemId: z.string().min(1), quantity: z.number().nonnegative() }).strict()).max(200),
}).strict();
const sheetPlanSchema = z.object({
  inputs: sheetPlanInputsSchema,
  calculated: sheetPlanCalculatedSchema,
  manualOverride: z.object({
    enabled: z.boolean(),
    plannedSheetCount: z.number().int().positive().nullable().optional(),
    nominalPiecesPerSheet: z.number().int().positive().nullable().optional(),
    reason: z.string().max(2000).nullable().optional(),
    inputKey: z.string().nullable().optional(),
  }).strict().nullable().optional(),
}).strict().optional().nullable();

const createSchema = z.object({
  orderId: z.string().min(1).nullable().optional(), stationKey: z.string().min(1).max(40),
  members: z.array(z.object({ productionJobId: z.string().min(1), allocatedQuantity: z.number().int().positive().optional() }).strict()).min(1).max(200),
  plannedSheetCount: z.number().int().positive().nullable().optional(), nominalPiecesPerSheet: z.number().int().positive().nullable().optional(),
  sheetWidth: z.number().positive().nullable().optional(), sheetHeight: z.number().positive().nullable().optional(), notes: z.string().max(10000).nullable().optional(), compatibilityOverrideReason: z.string().max(2000).nullable().optional(),
  productionFileStrategy: z.enum(["rip_managed", "staff_prepared"]).optional(),
  sheetPlan: sheetPlanSchema,
}).strict();
const createPrepressSchema = createSchema.extend({
  members: z.array(z.object({ lineItemId: z.string().min(1), allocatedQuantity: z.number().int().positive().optional() }).strict()).min(1).max(200),
});
const transitionSchema = z.object({ action: z.enum(["release", "start", "pause", "complete", "cancel"]), reason: z.string().max(2000).nullable().optional() });
const returnToPrepressSchema = z.object({ reason: z.enum(["Nesting requires revision", "Artwork correction", "Incorrect production setup", "Run reopened by mistake", "Machine/setup issue", "Other"]).or(z.string().trim().min(1).max(2000)) });
const returnSelectedMembersToPrepressSchema = returnToPrepressSchema.extend({ memberIds: z.array(z.string().min(1)).min(1).max(200) });
const completeReturnToPrepressSchema = z.object({ reason: z.string().trim().min(1).max(2000).default("Complete previously failed return to Prepress") });
const outcomeSchema = z.object({
  idempotencyKey: z.string().max(160).nullable().optional(),
  members: z.array(z.object({
    memberId: z.string().min(1),
    successfulQuantity: z.number().int().nonnegative(),
    damagedQuantity: z.number().int().nonnegative().optional(),
    remainingQuantity: z.number().int().nonnegative().optional(),
    outcomeStatus: z.enum(["pending", "completed", "partially_completed", "failed", "requires_reprint", "return_to_prepress", "cancelled", "hold_for_review"]).optional(),
    recoveryDisposition: z.enum(["none", "return_to_prepress", "return_to_production_queue", "requires_reprint", "hold_for_review", "cancel_remaining"]).nullable().optional(),
    operatorNote: z.string().max(4000).nullable().optional(),
    segments: z.array(boundedStaffDocument(z.record(z.string(), z.unknown()))).max(500).optional(),
  }).strict()).min(1).max(200),
}).strict();
const sheetProgressSchema = z.object({
  idempotencyKey: z.string().max(160).nullable().optional(),
  sheetProgressSnapshot: z.object({
    version: z.literal("production-run-sheet-progress-v1"),
    source: z.enum(["operator", "legacy_plan", "run_files"]),
    updatedAt: z.string().nullable().optional(),
    sheets: z.array(z.object({
      id: z.string().trim().min(1),
      label: z.string().trim().min(1),
      fileId: z.string().nullable().optional(),
      fileName: z.string().nullable().optional(),
      requiredImpressions: z.number().int().positive(),
      goodImpressions: z.number().int().nonnegative(),
      damagedImpressions: z.number().int().nonnegative(),
      recoveryImpressions: z.number().int().nonnegative().optional(),
      operatorNote: z.string().max(2000).nullable().optional(),
    }).strict()).min(1).max(500),
  }).strict(),
}).strict();
const retireFileSchema = z.object({ reason: z.string().max(2000).nullable().optional() });
const reopenCompletedRunSchema = z.object({ reason: z.string().trim().min(1).max(2000) });
const userId = (user: any) => user?.claims?.sub ?? user?.id;
// Production-run recovery actions are tenant operations. Pass only the
// authoritative active membership string so global identity fields cannot
// cross an organization boundary.
const actorRole = (req: any) => normalizeRole(req.actorOrgRole ?? req.orgRole);
const actorIsAdmin = (req: any) => hasAdminOrOwnerOperationalRole(actorRole(req));

function handleProductionRunError(res: any, error: unknown, fallbackCode: string, fallbackMessage: string) {
  if (error instanceof ProductionRunError) return res.status(error.statusCode).json({ success: false, code: error.code, message: error.message, details: error.details ?? null });
  if (error instanceof StaffOperationError) return res.status(error.status).json({ success: false, code: fallbackCode, message: error.message });
  if (error instanceof z.ZodError) return res.status(400).json({ success: false, code: "PRODUCTION_RUN_INVALID", message: error.issues[0]?.message ?? "Invalid production run request." });
  console.error(`[production-runs] ${fallbackCode}`, error);
  return res.status(500).json({ success: false, code: fallbackCode, message: fallbackMessage });
}

function parseMultipartFile(req: any): Promise<{ buffer: Buffer; fileName: string; mimeType: string; fields: Record<string, string> }> {
  return new Promise((resolve, reject) => {
    const bb = busboy({ headers: req.headers });
    let fileBuffer: Buffer | null = null;
    let fileName = "";
    let mimeType = "";
    let fileSize = 0;
    const chunks: Buffer[] = [];
    const fields: Record<string, string> = {};
    const maxFileSizeBytes = 250 * 1024 * 1024;

    bb.on("file", (_name, file, info) => {
      fileName = info.filename;
      mimeType = info.mimeType;
      file.on("data", (chunk: Buffer) => {
        fileSize += chunk.length;
        if (fileSize > maxFileSizeBytes) {
          file.resume();
          return;
        }
        chunks.push(chunk);
      });
      file.on("end", () => {
        if (fileSize <= maxFileSizeBytes) fileBuffer = Buffer.concat(chunks);
      });
    });
    bb.on("field", (name, value) => { fields[name] = value; });
    bb.on("error", reject);
    bb.on("finish", () => {
      if (fileSize > maxFileSizeBytes) return reject(Object.assign(new Error("File size exceeds maximum allowed size of 250MB"), { statusCode: 400, code: "PRODUCTION_RUN_FILE_TOO_LARGE" }));
      if (!fileBuffer) return reject(Object.assign(new Error("No file uploaded"), { statusCode: 400, code: "PRODUCTION_RUN_FILE_REQUIRED" }));
      resolve({ buffer: fileBuffer, fileName, mimeType, fields });
    });
    req.pipe(bb);
  });
}

export function registerProductionRunRoutes(app: Express, deps: { isAuthenticated: any; tenantContext: any; assertInternalUser: any }) {
  const operations = staffOperationsFor(app);
  const target = z.object({ runId: z.string().min(1).max(160) }).strict();
  const admin = (a: StaffOperationActor) => hasAdminOrOwnerOperationalRole(a.organizationRole ?? '');
  const write = (req: any, id: string, input: unknown) => withOperationalEventScope(() => db.transaction(tx => operations.execute(`production.runs.${id}`, staffActorFromRequest(req), input, tx)), { origin: 'staff' });
  type Review = Awaited<ReturnType<typeof productionRunReview>>;
  function action<S extends z.ZodType<Record<string, unknown>, z.ZodTypeDef, any>>(name: string, path: string, input: S, effect: string,
    run: (args: z.output<S> & { organizationId: string; actorUserId: string }, tx: StaffOperationTransaction, actor: StaffOperationActor) => Promise<unknown>,
    options: { available?: (a: StaffOperationActor) => boolean; selection?: (args: z.output<S>) => Parameters<typeof productionRunReview>[1]; validate?: (state: Review, args: z.output<S>, actor: StaffOperationActor) => void; changes?: (state: Review, args: z.output<S>) => unknown } = {}) {
    operations.register(defineStaffProtected({ id: `production.runs.${name}`, description: effect, transports: [{ method: 'POST', path: `/api/production/runs${path}` }], input,
      available: options.available ?? (() => true), authorize: () => {}, version: '1', effects: [effect],
      preview: async (actor, args, tx) => {
        const state = await productionRunReview(actor.organizationId, options.selection?.(args) ?? { runId: String(args.runId) }, tx);
        options.validate?.(state, args, actor);
        return { revision: state.revision, summary: effect, details: { ...state.details, selection: args, changes: options.changes?.(state, args) ?? null } };
      }, execute: (actor, args, tx) => run({ ...args, organizationId: actor.organizationId, actorUserId: actor.userId }, tx, actor) }));
  }
  const blocked = (message: string): never => { throw new StaffOperationError(409, message); };
  const checkStatus = (state: Review, status: string) => { if (state.run?.status !== status) blocked(`Expected a ${status} run`); };
  const reasonInput = target.extend(returnToPrepressSchema.shape);
  for (const replace of [false, true]) {
    const source = target.extend({ sourceId: z.string().uuid() });
    operations.register(defineStaffProtected({ id: `production.runs.${replace ? 'replaceFile' : 'uploadFile'}`, version: '1', description: 'Link a current authenticated staged original to a run as final artwork.', transports: [{ method: 'POST', path: `/api/production/runs/:runId/files/${replace ? ':fileId/replace' : 'upload'}` }], input: replace ? source.extend({ fileId: z.string().min(1) }) : source,
      available: a => !replace || admin(a) || a.organizationRole === 'manager', authorize: () => {}, effects: [replace ? 'Supersede the reviewed final, cancel its pending copies and attach the staged original.' : 'Attach the staged original to this run.', 'Queue one durable file copy if the reviewed customer has a configured destination. No print submission.'],
      preview: async (a, i, tx) => { const source = await runOriginal(a, i, tx); const state = await productionRunReview(a.organizationId, { runId: i.runId }, tx); if ('fileId' in i && state.copies.some(c => c.file === i.fileId && c.status === 'claimed')) blocked('Copy in progress'); return { revision: source.revision + state.revision, summary: `${replace ? 'Replace with' : 'Attach'} ${source.details.fileName}`, details: { ...source.details, copies: state.copies } }; },
      execute: async (a, i, tx) => (await runOriginal(a, i, tx)).persist(tx),
    }));
  }
  action('create', '', createSchema, 'Create a draft combined run and reserve the selected job quantities.', (args, tx) => createProductionRunInTransaction(tx, args), { selection: args => ({ jobIds: args.members.map(m => m.productionJobId) }) });
  action('createPrepress', '/prepress', createPrepressSchema, 'Hand selected Prepress lines to Production, complete their active Prepress sessions and reserve their quantities on a new draft run.', createPrepressProductionRun, { selection: args => ({ lineIds: args.members.map(m => m.lineItemId) }) });
  action('complete', '/:runId/transition', target.extend({ reason: z.string().max(2000).nullish() }), 'Complete the selected run as planned, post member quantities and route completed jobs and eligible orders.', (a, tx) => transitionProductionRunInTransaction(tx, { ...a, action: 'complete' }), { changes: (s, a) => buildPlannedProductionRunOutcomeMembers(s.members, a.reason), validate: s => { checkStatus(s, 'in_production'); if (!s.members.length || (s.run?.productionFileStrategy !== 'rip_managed' && !s.files.some(f => f.status === 'active'))) blocked('Run requires members and final production artwork'); } });
  action('cancel', '/:runId/transition', target.extend({ reason: z.string().max(2000).nullish() }), 'Cancel an unstarted run and reconcile its reserved member jobs and Prepress ownership.', (a, tx) => transitionProductionRunInTransaction(tx, { ...a, action: 'cancel' }), { validate: s => { if (s.run?.startedAt || !['draft', 'ready_for_production'].includes(s.run?.status ?? '')) blocked('Only unstarted, nonterminal runs can be canceled'); } });
  action('outcomes', '/:runId/outcomes', target.extend(outcomeSchema.shape), 'Post cumulative good, damaged and remaining quantities; update member jobs, routing and order fulfillment readiness.', (a, tx) => recordProductionRunOutcomeInTransaction(tx, a), { validate: (s, a) => {
    if (new Set(a.members.map(m => m.memberId)).size !== a.members.length) blocked('Duplicate run member');
    for (const item of a.members) { const m = s.members.find(m => m.id === item.memberId); if (!m) throw new StaffOperationError(404, 'Member not found on run');
      if (item.successfulQuantity < Math.max(m.successfulQuantity, m.completedQuantity) || (item.damagedQuantity ?? 0) < m.damagedQuantity || item.successfulQuantity + (item.remainingQuantity ?? 0) > m.allocatedQuantity) blocked('Invalid cumulative member quantities'); }
    if (['completed', 'completed_with_exceptions', 'canceled'].includes(s.run!.status) && (!a.idempotencyKey?.trim() || !a.members.every(item => s.members.find(m => m.id === item.memberId)?.lastOutcomeIdempotencyKey === a.idempotencyKey!.trim()))) blocked('Terminal run');
  } });
  action('sheetProgress', '/:runId/sheet-progress', target.extend(sheetProgressSchema.shape), 'Record sheet impressions and roll their good and damaged quantities into run member outcomes and routing.', recordProductionRunSheetProgress, { changes: (s, a) => plannedSheetMemberOutcomes(s.members, a.sheetProgressSnapshot).map(({ segments, ...outcome }) => outcome), validate: s => { if (!s.members.length || ['draft', 'completed', 'completed_with_exceptions', 'canceled'].includes(s.run!.status)) blocked('Run cannot receive sheet progress'); } });
  action('reconcile', '/:runId/reconcile-canceled-members', target, 'Reconcile the selected canceled run and restore eligible Prepress member ownership.', reconcileCanceledProductionRun, { available: admin, validate: s => checkStatus(s, 'canceled') });
  action('repairReturn', '/:runId/complete-return-to-prepress', target.extend(completeReturnToPrepressSchema.shape), 'Finish the canceled run return and restore member ownership and sessions in Prepress.', completeCanceledProductionRunReturnToPrepress, { available: admin, validate: s => checkStatus(s, 'canceled') });
  action('repairHandoff', '/:runId/repair-fulfillment-handoff', target, 'Repair missing fulfillment successors for completed members and re-evaluate their orders.', repairCompletedProductionRunFulfillmentHandoff, { available: admin, validate: s => checkStatus(s, 'completed') });
  action('reopen', '/:runId/reopen-completed', target.extend(reopenCompletedRunSchema.shape), 'Reopen a completed run, reset its member quantities and jobs, undo eligible order completion and cancel unstarted successors created by this run.', reopenCompletedProductionRun, { available: admin, validate: s => checkStatus(s, 'completed') });
  action('returnPrepress', '/:runId/return-to-prepress', reasonInput, 'Return the whole run to Prepress, restoring session ownership and canceling only an unproduced run.', returnProductionRunToPrepress, { validate: s => { if (s.run?.status === 'canceled') blocked('Canceled run requires administrator repair'); } });
  action('returnMembers', '/:runId/return-selected-to-prepress', target.extend(returnSelectedMembersToPrepressSchema.shape), 'Return only the selected members to Prepress and preserve the historical run.', returnProductionRunMembersToPrepress, { validate: (s, a) => { if (a.memberIds.some(id => !s.members.some(m => m.id === id))) throw new StaffOperationError(404, 'Member not found on run'); } });
  action('retireFile', '/:runId/files/:fileId/retire', target.extend({ fileId: z.string().min(1).max(160), ...retireFileSchema.shape }), 'Retire the selected final file, cancel pending bridge copies and record whether replacement is required.', (a, tx, actor) => retireProductionRunFile({ ...a, actorRole: actor.organizationRole!, isAdmin: admin(actor) }, tx), { available: actor => admin(actor) || actor.organizationRole === 'manager', validate: (s, a, actor) => {
    const f = s.files.find(f => f.id === a.fileId); if (!f) throw new StaffOperationError(404, 'Run file not found');
    if (s.run!.status.startsWith('completed') && !admin(actor)) throw new StaffOperationError(403, 'Completed file changes require administrator');
    if (f.status !== 'active' || s.run!.status === 'in_production' || (s.run!.status.startsWith('completed') && !a.reason?.trim()) || s.copies.some(c => c.file === f.id && c.status === 'claimed')) blocked('File cannot be retired in its current state');
  } });
  const transitions = {
    pause: { description: 'Pause a started production run and its member jobs.', effect: 'Returns the run to ready for production, pauses its member jobs and records a production audit entry.' },
    start: { description: 'Start or resume a ready production run and its member jobs.', effect: 'Marks the run and member jobs in progress after native proof, credit and machine checks; records a production audit entry. Does not send a print job.' },
    release: { description: 'Release a draft run to the production board.', effect: 'Marks the draft run ready for production after native file, proof and credit checks; records a production audit entry. Does not send a print job.' },
  };
  for (const action of ['pause', 'start', 'release'] as const) operations.register(defineStaffProtected({ id: `production.runs.${action}`, description: transitions[action].description,
    transports: [{ method: 'POST', path: '/api/production/runs/:runId/transition' }], input: z.object({ runId: z.string().min(1).max(160), reason: z.string().max(2000).nullish() }).strict(),
    available: () => true, authorize: () => {}, version: '2', effects: [transitions[action].effect],
    preview: async (actor, input, tx) => {
      const store = tx ?? db;
      const query = store.select({ number: productionRuns.runNumber, station: productionRuns.stationKey, status: productionRuns.status, fileStrategy: productionRuns.productionFileStrategy, startedAt: productionRuns.startedAt, updatedAt: productionRuns.updatedAt }).from(productionRuns).where(and(eq(productionRuns.organizationId, actor.organizationId), eq(productionRuns.id, input.runId))).limit(1);
      const [run] = await (tx ? query.for('update') : query);
      if (!run) throw new StaffOperationError(404, 'Production run not found');
      if (action === 'pause' && (!run.startedAt || run.status !== 'in_production')) throw new StaffOperationError(409, 'Only a started production run can be paused');
      if (action === 'start' && run.status !== 'ready_for_production') throw new StaffOperationError(409, 'Only a ready or paused production run can be started');
      if (action === 'release' && run.status !== 'draft') throw new StaffOperationError(409, 'Only a draft run can be released');
      const members = store.select({ jobId: productionJobs.id, status: productionJobs.status, orderId: productionJobs.orderId, lineItemId: productionRunMembers.orderLineItemId, allocated: productionRunMembers.allocatedQuantity, machineId: productionJobs.assignedPrinterId, machineName: productionJobs.assignedPrinterName }).from(productionRunMembers).innerJoin(productionJobs, and(eq(productionJobs.organizationId, actor.organizationId), eq(productionJobs.id, productionRunMembers.productionJobId))).where(and(eq(productionRunMembers.organizationId, actor.organizationId), eq(productionRunMembers.productionRunId, input.runId))).orderBy(productionJobs.id);
      const jobs = await (tx ? members.for('update') : members);
      if (action === 'start' && (!jobs.length || (['flatbed', 'roll'].includes(run.station) && !jobs.some(j => j.machineId || j.machineName)))) throw new StaffOperationError(409, 'Run members and a compatible assigned machine are required');
      const finalFiles = action === 'release' ? await store.select({ id: lineItemFiles.id, name: lineItemFiles.originalFilename }).from(lineItemFiles).where(and(eq(lineItemFiles.organizationId, actor.organizationId), eq(lineItemFiles.productionRunId, input.runId), eq(lineItemFiles.role, 'final'), eq(lineItemFiles.status, 'active'))).orderBy(lineItemFiles.id) : [];
      if (action === 'release' && run.fileStrategy !== 'rip_managed' && !finalFiles.length) throw new StaffOperationError(409, 'A nested production file is required before release');
      const details = { run, jobs, finalFiles, reason: input.reason ?? null };
      return { revision: createHash('sha256').update(JSON.stringify(details)).digest('hex'), summary: `${action[0].toUpperCase()}${action.slice(1)} production run ${run.number}`, details };
    },
    execute: (actor, input, tx) => transitionProductionRunInTransaction(tx, { organizationId: actor.organizationId, actorUserId: actor.userId, ...input, action }),
  }));
  operations.register(defineStaffRead({ id: 'production.runs.list', mcpRead: true, description: 'List production runs with their member quantities and station board state.', transports: [{ method: 'GET', path: '/api/production/runs' }], input: z.object({ orderId: z.string().optional(), station: z.string().optional(), status: z.enum(['queued', 'in_progress', 'done']).optional() }).strict(), available: () => true, authorize: () => {}, read: async ({organizationId}, query) => {
      const station = normalizeProductionStationKey(query.station);
      // History and order queries retain their existing contract. Canonical
      // identities prevent legacy station aliases from losing containers.
      const stationWork = !query.orderId && query.status !== "done" && (station === "flatbed" || station === "roll")
        ? await resolveProductionStationWork(organizationId, station)
        : null;
      const result = await listProductionRuns({
        organizationId,
        orderId: query.orderId,
        stationKey: stationWork ? null : query.station,
        runIds: stationWork ? Array.from(stationWork.runIds) : undefined,
        status: query.status, metadataOnly: true,
      });
      return stationWork ? result.filter(run => stationWork.runIds.has(run.id)) : result;
  } }));
  operations.register(defineStaffRead({ id: 'production.runs.files', description: 'List shared run file revisions and authenticated native download links.', transports: [{ method: 'GET', path: '/api/production/runs/:runId/files' }], input: target.extend({ includeHistory: z.boolean().optional() }), available: () => true, authorize: () => {}, read: (actor, input) => listProductionRunFiles({ ...input, organizationId: actor.organizationId, metadataOnly: true }) }));
  operations.register(defineStaffRead({ id: 'production.runs.downloadFile', description: 'Resolve an authenticated staff download link for a specific run-owned final revision. Does not fetch file bytes.', transports: [{ method: 'GET', path: '/api/production/runs/:runId/files/:fileId/download' }], input: target.extend({ fileId: z.string().min(1).max(160), inline: z.boolean().optional() }), available: () => true, authorize: () => {}, read: async (a, i) => {
    const [file] = await db.select({ fileId: lineItemFiles.id, name: lineItemFiles.originalFilename }).from(lineItemFiles).innerJoin(productionRuns, and(eq(productionRuns.id, lineItemFiles.productionRunId), eq(productionRuns.organizationId, a.organizationId))).where(and(eq(lineItemFiles.organizationId, a.organizationId), eq(lineItemFiles.productionRunId, i.runId), eq(lineItemFiles.id, i.fileId), eq(lineItemFiles.role, 'final'), eq(lineItemFiles.status, 'active'))).limit(1);
    if (!file) throw new StaffOperationError(404, 'Run file not found');
    return { ...file, authenticatedUrl: `/api/production/runs/${encodeURIComponent(i.runId)}/files/${encodeURIComponent(i.fileId)}/download${i.inline ? '?inline=1' : ''}` };
  } }));
  app.get("/api/production/runs", deps.isAuthenticated, deps.tenantContext, async (req: any, res) => {
    try {
      if (!deps.assertInternalUser(req, res)) return;
      const data = await operations.read('production.runs.list', staffActorFromRequest(req), { orderId: req.query.orderId, station: req.query.station ?? req.query.view, status: ['queued','in_progress','done'].includes(req.query.status) ? req.query.status : undefined });
      return res.json({ success: true, data });
    } catch (error) {
      console.error("[production-runs] list failed", error);
      return res.status(500).json({ success: false, code: "PRODUCTION_RUN_LIST_FAILED", message: "Unable to list production runs." });
    }
  });

  app.post("/api/production/runs", deps.isAuthenticated, deps.tenantContext, async (req: any, res) => {
    try {
      if (!deps.assertInternalUser(req, res)) return;
      const organizationId = getRequestOrganizationId(req); const actorUserId = userId(req.user);
      if (!organizationId || !actorUserId) return res.status(401).json({ success: false, code: "UNAUTHENTICATED", message: "User is not authenticated." });
      const result = await write(req, 'create', createSchema.parse(req.body));
      return res.status(201).json({ success: true, data: result });
    } catch (error) {
      if (error instanceof ProductionRunError) return res.status(error.statusCode).json({ success: false, code: error.code, message: error.message, details: error.details ?? null });
      if (error instanceof z.ZodError) return res.status(400).json({ success: false, code: "PRODUCTION_RUN_INVALID", message: error.issues[0]?.message ?? "Invalid production run." });
      console.error("[production-runs] create failed", error); return res.status(500).json({ success: false, code: "PRODUCTION_RUN_CREATE_FAILED", message: "Unable to create production run." });
    }
  });
  app.post("/api/production/runs/prepress", deps.isAuthenticated, deps.tenantContext, async (req: any, res) => {
    try {
      if (!deps.assertInternalUser(req, res)) return;
      const organizationId = getRequestOrganizationId(req); const actorUserId = userId(req.user);
      if (!organizationId || !actorUserId) return res.status(401).json({ success: false, code: "UNAUTHENTICATED", message: "User is not authenticated." });
      const result = await write(req, 'createPrepress', createPrepressSchema.parse(req.body));
      return res.status(201).json({ success: true, data: result });
    } catch (error) {
      if (error instanceof ProductionRunError) return res.status(error.statusCode).json({ success: false, code: error.code, message: error.message, details: error.details ?? null });
      if (error instanceof z.ZodError) return res.status(400).json({ success: false, code: "PRODUCTION_RUN_INVALID", message: error.issues[0]?.message ?? "Invalid production run." });
      console.error("[production-runs] prepress create failed", error); return res.status(500).json({ success: false, code: "PRODUCTION_RUN_CREATE_FAILED", message: "Unable to create production run." });
    }
  });
  app.get("/api/production/runs/:runId/files", deps.isAuthenticated, deps.tenantContext, async (req: any, res) => {
    try {
      if (!deps.assertInternalUser(req, res)) return;
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(401).json({ success: false, code: "UNAUTHENTICATED", message: "User is not authenticated." });
      const includeHistory = ["1", "true"].includes(String(req.query.includeHistory || "").toLowerCase());
      return res.json({ success: true, data: await operations.read('production.runs.files', staffActorFromRequest(req), { runId: req.params.runId, includeHistory }) });
    } catch (error) {
      return handleProductionRunError(res, error, "PRODUCTION_RUN_FILE_LIST_FAILED", "Unable to list production run files.");
    }
  });
  app.post("/api/production/runs/:runId/files/upload", deps.isAuthenticated, deps.tenantContext, async (req: any, res) => {
    try {
      if (!deps.assertInternalUser(req, res)) return;
      const organizationId = getRequestOrganizationId(req); const actorUserId = userId(req.user);
      if (!organizationId || !actorUserId) return res.status(401).json({ success: false, code: "UNAUTHENTICATED", message: "User is not authenticated." });
      const selection = { runId: req.params.runId };
      const staged = req.is('application/json') ? z.object({sourceId:z.string().uuid()}).strict().parse(req.body) : await stageRunOriginal(staffActorFromRequest(req), selection, await parseMultipartFile(req));
      if (req.query.stageOnly === 'true') return res.status(201).json({ success: true, data: staged });
      const result = await write(req, 'uploadFile', { ...selection, ...staged });
      return res.status(201).json({ success: true, data: result });
    } catch (error: any) {
      if (error?.statusCode && error?.code) return res.status(error.statusCode).json({ success: false, code: error.code, message: error.message });
      return handleProductionRunError(res, error, "PRODUCTION_RUN_FILE_UPLOAD_FAILED", "Unable to upload production run file.");
    }
  });
  app.post("/api/production/runs/:runId/files/:fileId/replace", deps.isAuthenticated, deps.tenantContext, async (req: any, res) => {
    try {
      if (!deps.assertInternalUser(req, res)) return;
      const organizationId = getRequestOrganizationId(req); const actorUserId = userId(req.user);
      if (!organizationId || !actorUserId) return res.status(401).json({ success: false, code: "UNAUTHENTICATED", message: "User is not authenticated." });
      const selection = { runId: req.params.runId, fileId: req.params.fileId };
      const staged = req.is('application/json') ? z.object({sourceId:z.string().uuid()}).strict().parse(req.body) : await stageRunOriginal(staffActorFromRequest(req), selection, await parseMultipartFile(req));
      if (req.query.stageOnly === 'true') return res.status(201).json({ success: true, data: staged });
      return res.json({ success: true, data: await write(req, 'replaceFile', { ...selection, ...staged }) });
    } catch (error: any) {
      if (error?.statusCode && error?.code) return res.status(error.statusCode).json({ success: false, code: error.code, message: error.message });
      return handleProductionRunError(res, error, "PRODUCTION_RUN_FILE_REPLACE_FAILED", "Unable to replace production run file.");
    }
  });
  app.post("/api/production/runs/:runId/files/:fileId/retire", deps.isAuthenticated, deps.tenantContext, async (req: any, res) => {
    try {
      if (!deps.assertInternalUser(req, res)) return;
      const organizationId = getRequestOrganizationId(req); const actorUserId = userId(req.user);
      if (!organizationId || !actorUserId) return res.status(401).json({ success: false, code: "UNAUTHENTICATED", message: "User is not authenticated." });
      const body = retireFileSchema.parse(req.body ?? {});
      return res.json({ success: true, data: await write(req, 'retireFile', { runId: req.params.runId, fileId: req.params.fileId, reason: body.reason ?? null }) });
    } catch (error) {
      return handleProductionRunError(res, error, "PRODUCTION_RUN_FILE_RETIRE_FAILED", "Unable to retire production run file.");
    }
  });
  app.get("/api/production/runs/:runId/files/:fileId/download", deps.isAuthenticated, deps.tenantContext, async (req: any, res) => {
    try {
      if (!deps.assertInternalUser(req, res)) return;
      const organizationId = getRequestOrganizationId(req); const actorUserId = userId(req.user) ?? null;
      if (!organizationId) return res.status(401).json({ success: false, code: "UNAUTHENTICATED", message: "User is not authenticated." });
      const inline = ["1", "true"].includes(String(req.query.inline || "").toLowerCase());
      await operations.read('production.runs.downloadFile', staffActorFromRequest(req), { runId: req.params.runId, fileId: req.params.fileId, inline });
      await downloadProductionRunFile({ organizationId, actorUserId, runId: req.params.runId, fileId: req.params.fileId, inline, res });
    } catch (error) {
      if (res.headersSent) return;
      return handleProductionRunError(res, error, "PRODUCTION_RUN_FILE_DOWNLOAD_FAILED", "Unable to download production run file.");
    }
  });
  app.post("/api/production/runs/:runId/transition", deps.isAuthenticated, deps.tenantContext, async (req: any, res) => {
    try {
      if (!deps.assertInternalUser(req, res)) return;
      const organizationId = getRequestOrganizationId(req); const actorUserId = userId(req.user);
      if (!organizationId || !actorUserId) return res.status(401).json({ success: false, code: "UNAUTHENTICATED", message: "User is not authenticated." });
      const input = transitionSchema.parse(req.body);
      const data = await write(req, input.action, { runId: req.params.runId, reason: input.reason });
      return res.json({ success: true, data });
    } catch (error) {
      if (error instanceof z.ZodError) return handleProductionRunError(res,error,'PRODUCTION_RUN_INVALID','Invalid transition.');
      if (error instanceof ProductionRunError) return res.status(error.statusCode).json({ success: false, code: error.code, message: error.message });
      if (error instanceof StaffOperationError) return res.status(error.status).json({ success: false, message: error.message });
      return res.status(500).json({ success: false, code: "PRODUCTION_RUN_TRANSITION_FAILED", message: "Unable to transition production run." });
    }
  });
  app.post("/api/production/runs/:runId/reconcile-canceled-members", deps.isAuthenticated, deps.tenantContext, async (req: any, res) => {
    try {
      if (!deps.assertInternalUser(req, res)) return;
      if (!actorIsAdmin(req)) return res.status(403).json({ success: false, code: "FORBIDDEN", message: "Only an administrator may reconcile a canceled production run." });
      const organizationId = getRequestOrganizationId(req); const actorUserId = userId(req.user);
      if (!organizationId || !actorUserId) return res.status(401).json({ success: false, code: "UNAUTHENTICATED", message: "User is not authenticated." });
      return res.json({ success: true, data: await write(req, 'reconcile', { runId: req.params.runId }) });
    } catch (error) {
      return handleProductionRunError(res, error, "PRODUCTION_RUN_RECONCILE_FAILED", "Unable to reconcile the canceled production run.");
    }
  });
  app.post("/api/production/runs/:runId/return-to-prepress", deps.isAuthenticated, deps.tenantContext, async (req: any, res) => {
    try {
      if (!deps.assertInternalUser(req, res)) return;
      const organizationId = getRequestOrganizationId(req); const actorUserId = userId(req.user);
      if (!organizationId || !actorUserId) return res.status(401).json({ success: false, code: "UNAUTHENTICATED", message: "User is not authenticated." });
      const body = returnToPrepressSchema.parse(req.body ?? {});
      return res.json({ success: true, data: await write(req, 'returnPrepress', { runId: req.params.runId, reason: body.reason }) });
    } catch (error) {
      return handleProductionRunError(res, error, "PRODUCTION_RUN_RETURN_FAILED", "Unable to return the production run to Prepress.");
    }
  });
  app.post("/api/production/runs/:runId/complete-return-to-prepress", deps.isAuthenticated, deps.tenantContext, async (req: any, res) => {
    try {
      if (!deps.assertInternalUser(req, res)) return;
      if (!actorIsAdmin(req)) return res.status(403).json({ success: false, code: "FORBIDDEN", message: "Only an administrator may complete a canceled run return to Prepress." });
      const organizationId = getRequestOrganizationId(req); const actorUserId = userId(req.user);
      if (!organizationId || !actorUserId) return res.status(401).json({ success: false, code: "UNAUTHENTICATED", message: "User is not authenticated." });
      const body = completeReturnToPrepressSchema.parse(req.body ?? {});
      return res.json({ success: true, data: await write(req, 'repairReturn', { runId: req.params.runId, reason: body.reason }) });
    } catch (error) {
      return handleProductionRunError(res, error, "PRODUCTION_RUN_RETURN_REPAIR_FAILED", "Unable to complete the production run return to Prepress.");
    }
  });
  app.post("/api/production/runs/:runId/reopen-completed", deps.isAuthenticated, deps.tenantContext, async (req: any, res) => {
    try {
      if (!deps.assertInternalUser(req, res)) return;
      if (!actorIsAdmin(req)) return res.status(403).json({ success: false, code: "FORBIDDEN", message: "Only an administrator may reopen a completed production run." });
      const organizationId = getRequestOrganizationId(req); const actorUserId = userId(req.user);
      if (!organizationId || !actorUserId) return res.status(401).json({ success: false, code: "UNAUTHENTICATED", message: "User is not authenticated." });
      const body = reopenCompletedRunSchema.parse(req.body ?? {});
      return res.json({ success: true, data: await write(req, 'reopen', { runId: req.params.runId, reason: body.reason }) });
    } catch (error) {
      return handleProductionRunError(res, error, "PRODUCTION_RUN_REOPEN_FAILED", "Unable to reopen the completed production run.");
    }
  });
  app.post("/api/production/runs/:runId/repair-fulfillment-handoff", deps.isAuthenticated, deps.tenantContext, async (req: any, res) => {
    try {
      if (!deps.assertInternalUser(req, res)) return;
      if (!actorIsAdmin(req)) return res.status(403).json({ success: false, code: "FORBIDDEN", message: "Only an administrator may repair a production run fulfillment handoff." });
      const organizationId = getRequestOrganizationId(req); const actorUserId = userId(req.user);
      if (!organizationId || !actorUserId) return res.status(401).json({ success: false, code: "UNAUTHENTICATED", message: "User is not authenticated." });
      return res.json({ success: true, data: await write(req, 'repairHandoff', { runId: req.params.runId }) });
    } catch (error) {
      return handleProductionRunError(res, error, "PRODUCTION_RUN_HANDOFF_REPAIR_FAILED", "Unable to repair the production run fulfillment handoff.");
    }
  });
  app.post("/api/production/runs/:runId/outcomes", deps.isAuthenticated, deps.tenantContext, async (req: any, res) => {
    try {
      if (!deps.assertInternalUser(req, res)) return;
      const organizationId = getRequestOrganizationId(req); const actorUserId = userId(req.user);
      if (!organizationId || !actorUserId) return res.status(401).json({ success: false, code: "UNAUTHENTICATED", message: "User is not authenticated." });
      const body = outcomeSchema.parse(req.body ?? {});
      return res.json({ success: true, data: await write(req, 'outcomes', { runId: req.params.runId, ...body }) });
    } catch (error) {
      if (error instanceof ProductionRunError) return res.status(error.statusCode).json({ success: false, code: error.code, message: error.message });
      if (error instanceof z.ZodError) return res.status(400).json({ success: false, code: "PRODUCTION_RUN_OUTCOME_INVALID", message: error.issues[0]?.message ?? "Invalid production outcome." });
      console.error("[production-runs] outcome failed", error); return res.status(500).json({ success: false, code: "PRODUCTION_RUN_OUTCOME_FAILED", message: "Unable to record production run outcome." });
    }
  });
  app.post("/api/production/runs/:runId/return-selected-to-prepress", deps.isAuthenticated, deps.tenantContext, async (req: any, res) => {
    try {
      if (!deps.assertInternalUser(req, res)) return;
      const organizationId = getRequestOrganizationId(req); const actorUserId = userId(req.user);
      if (!organizationId || !actorUserId) return res.status(401).json({ success: false, code: "UNAUTHENTICATED", message: "User is not authenticated." });
      const body = returnSelectedMembersToPrepressSchema.parse(req.body ?? {});
      return res.json({ success: true, data: await write(req, 'returnMembers', { runId: req.params.runId, memberIds: body.memberIds, reason: body.reason }) });
    } catch (error) {
      return handleProductionRunError(res, error, "PRODUCTION_RUN_MEMBER_RETURN_FAILED", "Unable to return selected production run members to Prepress.");
    }
  });
  app.post("/api/production/runs/:runId/sheet-progress", deps.isAuthenticated, deps.tenantContext, async (req: any, res) => {
    try {
      if (!deps.assertInternalUser(req, res)) return;
      const organizationId = getRequestOrganizationId(req); const actorUserId = userId(req.user);
      if (!organizationId || !actorUserId) return res.status(401).json({ success: false, code: "UNAUTHENTICATED", message: "User is not authenticated." });
      const body = sheetProgressSchema.parse(req.body ?? {});
      return res.json({ success: true, data: await write(req, 'sheetProgress', { runId: req.params.runId, ...body }) });
    } catch (error) {
      if (error instanceof ProductionRunError) return res.status(error.statusCode).json({ success: false, code: error.code, message: error.message, details: error.details ?? null });
      if (error instanceof z.ZodError) return res.status(400).json({ success: false, code: "PRODUCTION_RUN_SHEET_PROGRESS_INVALID", message: error.issues[0]?.message ?? "Invalid sheet progress." });
      console.error("[production-runs] sheet progress failed", error); return res.status(500).json({ success: false, code: "PRODUCTION_RUN_SHEET_PROGRESS_FAILED", message: "Unable to record sheet progress." });
    }
  });
}
