import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { and, eq, inArray } from "drizzle-orm";
import {
  assistantProductionIntakeSessions,
  orderLineItems,
  orders,
  productionJobs,
  type AssistantProductionIntakeSessionRow,
} from "@shared/schema";
import { db } from "../../db";
import { resolveOrganizationRoleAuthority } from "@shared/organizationRoleAuthority";
import { verifyNativeReadAuthority } from "./orderFulfillmentReadinessRead";
import { canonicalProductionOperations } from "../canonicalProductionOperations";
import { executeReviewedProductionIntake, reviewedProductionIntakeInputSchema, reviewedProductionIntakePreviewSchema, type ReviewedProductionIntakeInput, type ReviewedProductionIntakePreview } from "../productionScheduling";

export const productionOperationCommandNames = [
  "production.intake_line_items",
  "production.send_to_prepress",
  "production.update_job_status",
  "production.add_job_note",
] as const;
export type ProductionOperationCommandName =
  (typeof productionOperationCommandNames)[number];
export const productionIntakeRequestSchema = reviewedProductionIntakeInputSchema.pick({ orderId: true, lineItemIds: true });
type Intake = {
  command: ProductionOperationCommandName;
  lineItemIds?: string[];
  jobId?: string;
  note?: string;
  status?: "in_progress";
};
const hash = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");
const intakeCommand = "production.intake_line_items" as const;
type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
type IntakeProposal = {
  commandName: typeof intakeCommand; productionIntakeSessionId: string; proposalFingerprint: string;
  summary: string; reviewedLines: string[]; sourceLinks: { label: string; href: string }[];
};
export type PreparedProductionIntake = ReviewedProductionIntakePreview & { proposal?: IntakeProposal };
const lineReceiptSchema = z.object({ lineItemId: z.string().min(1).max(128),
  status: z.enum(["succeeded", "failed", "unknown"]), summary: z.string().min(1).max(700),
  job: z.object({ id: z.string(), stationKey: z.string(), stepKey: z.string(), reused: z.boolean() }).strict().optional() }).strict();
const linesSchema = z.array(lineReceiptSchema).max(25);
export const productionIntakeReceiptSchema = z.object({ orderId: z.string(), lines: linesSchema.min(1),
  status: z.enum(["succeeded", "partially_failed", "failed"]), summary: z.string(), sourceLinks: z.array(z.object({ label: z.string(), href: z.string() }).strict()) }).strict();
type LineReceipt = z.infer<typeof lineReceiptSchema>;
function readLines(row: AssistantProductionIntakeSessionRow, review: ReviewedProductionIntakePreview) {
  const parsed = linesSchema.safeParse(row.intakeJson.lines);
  if (!parsed.success || JSON.stringify(parsed.data.map(line => line.lineItemId)) !== JSON.stringify(review.input.lineItemIds))
    throw new ProductionOperationError("NATIVE_RECEIPT_REQUIRED", "Intake outcome is unverified. Check the order before retrying.");
  return parsed.data;
}
export function intakeReceiptSteps(lines: LineReceipt[]) {
  const steps: { commandName: typeof intakeCommand; summary: string; status: LineReceipt["status"] }[] = [];
  lines.forEach((line, index) => {
    // Restored plans allow 20 steps for up to 25 reviewed lines.
    const slot = lines.length <= 20 ? index : Math.floor(index / 2);
    const full = `${line.lineItemId}: ${line.summary}`;
    const text = lines.length > 20 && full.length > 498 ? `${full.slice(0, 495)}...` : full;
    if (!steps[slot]) steps[slot] = { commandName: intakeCommand, status: line.status, summary: text };
    else {
      steps[slot].summary += `\n${text}`;
      if (line.status === "unknown" || steps[slot].status === "succeeded") steps[slot].status = line.status;
    }
  });
  return steps;
}
function receipt(review: ReviewedProductionIntakePreview, lines: LineReceipt[], postcommit: unknown = "unverified") {
  const successes = lines.filter(line => line.status === "succeeded").length;
  const unknown = lines.some(line => line.status === "unknown");
  return productionIntakeReceiptSchema.parse({ orderId: review.input.orderId, lines,
    status: successes === lines.length ? "succeeded" : successes ? "partially_failed" : "failed",
    summary: `${successes} of ${lines.length} selected line(s) confirmed by production.${unknown ? " Some outcomes are unverified. Check the order before retrying." : ""} Order status synchronization: ${postcommit === "applied" || postcommit === "skipped" ? postcommit : "unverified"}.`,
    sourceLinks: [{ label: "Open order", href: `/orders/${encodeURIComponent(review.input.orderId)}` }] });
}

// PostgreSQL jsonb does not preserve object-key order. Arrays (in particular
// the reviewed selection) remain ordered and are part of the confirmation.
function reviewDigest(sessionId: string, review: ReviewedProductionIntakePreview) {
  return createHash("sha256").update(JSON.stringify({ sessionId, command: intakeCommand, review }, (_key, value) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value)).digest("hex");
}
function intakeProposal(id: string, review: ReviewedProductionIntakePreview): IntakeProposal {
  return { commandName: intakeCommand, productionIntakeSessionId: id, proposalFingerprint: reviewDigest(id, review),
    summary: `Review production intake for ${review.lines.length} selected line(s) of order ${review.input.orderId}.`,
    reviewedLines: review.lines.map(line => `${line.lineItemId}: ${line.blockers.length ? `blocked (${line.blockers.join(", ")})` : line.expectedEffects ? `${line.expectedEffects.action === "reuse_owner" ? "reuse job" : "create job"} at ${line.expectedEffects.stationKey}/${line.expectedEffects.stepKey}` : "unavailable"}`),
    sourceLinks: [{ label: "Open order", href: `/orders/${encodeURIComponent(review.input.orderId)}` }] };
}
export class ProductionOperationError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** Canonical production boundary used by assistant adapters. It calls existing
 * scheduler/workflow/event services and never lets chat input select a station,
 * step, routing destination, or arbitrary status. */
export class ProductionOperationsService {
  constructor(private readonly executeReviewed = executeReviewedProductionIntake, private readonly verifyAuthority = verifyNativeReadAuthority) {}
  async prepareIntake(input: Omit<ReviewedProductionIntakeInput, "actorUserId"> & { userId: string; conversationId: string; reviewOnly?: boolean }): Promise<PreparedProductionIntake> {
    const { userId, conversationId, reviewOnly, ...request } = input;
    const selected = reviewedProductionIntakeInputSchema.parse({ ...request, actorUserId: userId });
    const review = reviewedProductionIntakePreviewSchema.parse(await canonicalProductionOperations.previewIntakeLineItems(selected));
    if (JSON.stringify(review.input) !== JSON.stringify(selected) ||
        JSON.stringify(review.lines.map(line => line.lineItemId)) !== JSON.stringify(selected.lineItemIds)) throw legacyIntakeError();
    if (reviewOnly || !review.executionAvailable || !review.lines.some(line => !line.blockers.length && line.expectedEffects)) return review;
    const proposal = intakeProposal(randomUUID(), review);
    await db.insert(assistantProductionIntakeSessions).values({ id: proposal.productionIntakeSessionId,
      organizationId: selected.organizationId, userId, conversationId, commandName: intakeCommand,
      proposalFingerprint: proposal.proposalFingerprint, intakeJson: { command: intakeCommand, review } });
    return { ...review, proposal };
  }
  private storedReview(session: AssistantProductionIntakeSessionRow) {
    const parsed = reviewedProductionIntakePreviewSchema.safeParse(session.intakeJson.review);
    if (!parsed.success || !parsed.data.executionAvailable || parsed.data.input.organizationId !== session.organizationId ||
        parsed.data.input.actorUserId !== session.userId || reviewDigest(session.id, parsed.data) !== session.proposalFingerprint) throw legacyIntakeError();
    return parsed.data;
  }
  async readExecutingIntakeReceipt(input: { organizationId: string; actorUserId: string; planId: string;
    productionIntakeSessionId: string; proposalFingerprint: string }) {
    try {
      const row = await this.load(input.organizationId, input.productionIntakeSessionId);
      if (!input.planId || row.intakeJson.planId !== input.planId || !row.intakeJson.runId || row.status === "abandoned") return null;
      this.assertBinding(row, { ...input, commandName: intakeCommand }, input.proposalFingerprint);
      const review = this.storedReview(row);
      const authority = await this.verifyAuthority({ organizationId: input.organizationId, userId: input.actorUserId, orderId: review.input.orderId });
      if (!authority || authority.organizationId !== input.organizationId || authority.userId !== input.actorUserId) return null;
      const { grants } = resolveOrganizationRoleAuthority(authority.organizationRole);
      if (!grants.includes("assistant.internal_staff") || !grants.includes("assistant.production.intake_line_items")) return null;
      const lines = readLines(row, review);
      return { summary: receipt(review, lines, row.intakeJson.postcommit).summary, steps: intakeReceiptSteps(lines) };
    } catch { return null; }
  }
  private async executeIntake(input: {organizationId: string; actorUserId: string; commandName: ProductionOperationCommandName;
    productionIntakeSessionId: string; proposalFingerprint: string; planId?: string}) {
    if (!input.planId) throw new ProductionOperationError("INTAKE_PLAN_REQUIRED", "A confirmed production intake plan is required.");
    const runId = randomUUID();
    const lock = async (tx: Transaction) => {
      const row = await this.load(input.organizationId, input.productionIntakeSessionId, tx);
      this.assertBinding(row, input, input.proposalFingerprint);
      const review = this.storedReview(row);
      return { row, review };
    };
    const save = (tx: Transaction, row: AssistantProductionIntakeSessionRow, lines: LineReceipt[], complete = false) =>
      tx.update(assistantProductionIntakeSessions).set({ intakeJson: { ...row.intakeJson, runId, planId: input.planId, lines },
        status: complete ? "created" : "preview_ready", updatedAt: new Date() }).where(eq(assistantProductionIntakeSessions.id, row.id));
    // One claim per reviewed session, not per execution plan. An interrupted
    // claim is readable but cannot drive native work a second time.
    const claim = await db.transaction(async tx => {
      const { row, review } = await lock(tx);
      if (row.intakeJson.runId) return { review, existing: receipt(review, readLines(row, review), row.intakeJson.postcommit) };
      if (row.status !== "preview_ready") throw legacyIntakeError();
      await save(tx, row, review.input.lineItemIds.map(lineItemId => ({ lineItemId, status: "unknown",
        summary: "Outcome not yet verified. Check the order before retrying." })));
      return { review, existing: null };
    });
    if (claim.existing) return claim.existing;
    let failures: {lineItemId: string; code?: string}[] = [];
    let postcommit: string = "unverified";
    try {
      const result = await this.executeReviewed({ input: claim.review.input, reviewed: claim.review, traceId: runId,
        perLineTransactionHook: async ({ tx, lineItemId, execute }) => {
          const { row, review } = await lock(tx);
          const lines = readLines(row, review);
          const line = lines.find(item => item.lineItemId === lineItemId);
          if (!line || line.status !== "unknown" || row.intakeJson.runId !== runId || row.status !== "preview_ready") throw legacyIntakeError();
          const actual = await execute();
          if (actual.lineItemId !== lineItemId || !actual.productionJobId || !actual.stationKey || !actual.stepKey) throw legacyIntakeError();
          line.status = "succeeded";
          line.job = { id: actual.productionJobId, stationKey: actual.stationKey, stepKey: actual.stepKey, reused: actual.reused === true };
          line.summary = `${actual.reused ? "Reused" : "Created"} job ${actual.productionJobId} at ${actual.stationKey}/${actual.stepKey}.`;
          await save(tx, row, linesSchema.parse(lines));
          return actual;
        } });
      failures = result.data.failed;
      postcommit = result.postcommit?.status ?? "unverified";
    } catch {
      // A post-commit error cannot erase previously committed line receipts.
    }
    return db.transaction(async tx => {
      const { row, review } = await lock(tx);
      if (row.intakeJson.runId !== runId) throw legacyIntakeError();
      const lines = readLines(row, review);
      for (const line of lines) {
        if (line.status !== "unknown") continue;
        const code = failures.find(item => item.lineItemId === line.lineItemId)?.code;
        if (code && (/^INTAKE_(REVIEW_STALE|BLOCKED|OWNER_CHANGED|NOT_SCHEDULED)$/.test(code) ||
            review.lines.find(item => item.lineItemId === line.lineItemId)?.blockers.includes(code))) {
          line.status = "failed";
          line.summary = `Not scheduled: ${code}. Review this line again.`;
        }
      }
      await save(tx, { ...row, intakeJson: { ...row.intakeJson, postcommit } }, lines, true);
      return receipt(review, lines, postcommit);
    }).catch(async error => {
      if (error instanceof ProductionOperationError) throw error;
      // Finalization can lose its commit acknowledgement. Re-read, never
      // reschedule: even an unfinished run has atomic native line receipts.
      const row = await this.load(input.organizationId, input.productionIntakeSessionId).catch(() => null);
      if (!row) throw new ProductionOperationError("INTAKE_OUTCOME_UNVERIFIED", "Cannot verify committed intake results. Inspect the order before retrying.");
      this.assertBinding(row, input, input.proposalFingerprint);
      const review = this.storedReview(row);
      if (row.intakeJson.runId !== runId) throw legacyIntakeError();
      return receipt(review, readLines(row, review), row.intakeJson.postcommit);
    });
  }
  private assertBinding(session: AssistantProductionIntakeSessionRow, input: {
    organizationId: string; actorUserId: string; commandName: ProductionOperationCommandName;
  }, fingerprint: string) {
    if (session.organizationId !== input.organizationId || session.userId !== input.actorUserId ||
        session.commandName !== input.commandName || session.intakeJson.command !== input.commandName ||
        !fingerprint || session.proposalFingerprint !== fingerprint) {
      throw new ProductionOperationError("PRODUCTION_PROPOSAL_MISMATCH", "This production proposal does not match this actor or command.");
    }
  }
  async respond(input: {
    organizationId: string;
    userId: string;
    conversationId: string;
    message: string;
  }) {
    const message = input.message.trim();
    const ids = (value: string) =>
      value
        .split(/[\s,]+/)
        .map((id) => id.trim())
        .filter(Boolean);
    let intake: Intake | null = null;
    const intakeMatch = message.match(
      /\b(?:intake|schedule)\b[\s\S]*?\bline\s*items?\s+([\w,-]+)/i,
    );
    const prepressMatch = message.match(
      /\bsend\s+(?:line\s*item\s+)?([\w-]+)\s+to\s+prepress\s+(?:because|note)\s*[:\-]?\s*(.+)$/i,
    );
    const startMatch = message.match(
      /\bstart\s+(?:production\s+)?job\s+([\w-]+)/i,
    );
    const noteMatch = message.match(
      /\b(?:add\s+)?note\s+(?:to\s+)?(?:production\s+)?job\s+([\w-]+)\s*[:\-]\s*(.+)$/i,
    );
    if (intakeMatch)
      intake = {
        command: "production.intake_line_items",
        lineItemIds: ids(intakeMatch[1]),
      };
    else if (prepressMatch)
      intake = {
        command: "production.send_to_prepress",
        lineItemIds: [prepressMatch[1]],
        note: prepressMatch[2].trim(),
      };
    else if (startMatch)
      intake = {
        command: "production.update_job_status",
        jobId: startMatch[1],
        status: "in_progress",
      };
    else if (noteMatch)
      intake = {
        command: "production.add_job_note",
        jobId: noteMatch[1],
        note: noteMatch[2].trim(),
      };
    if (!intake) return { handled: false, response: "", cards: [] };
    try {
      if (intake.command === "production.intake_line_items") throw legacyIntakeError();
      const proposal = await this.createProposal({ ...input, intake });
      return {
        handled: true,
        response:
          "I prepared a production operation preview. Review it and use the dedicated GO control; free-text GO cannot execute it.",
        cards: [
          {
            kind: "production_operation_proposal",
            title: "Production operation proposal",
            summary: proposal.summary,
            sourceLinks: proposal.sourceLinks,
            details: proposal,
          },
          {
            kind: "action_proposal",
            title: "Confirm production operation",
            summary:
              "Only the server-created confirmation control can execute this operation.",
            sourceLinks: [],
            plan: {
              action: intake.command,
              productionIntakeSessionId: proposal.productionIntakeSessionId,
              proposalFingerprint: proposal.proposalFingerprint,
            },
          },
        ],
      };
    } catch (error) {
      const message =
        error instanceof Error
          ? error.message
          : "Unable to prepare production operation.";
      return {
        handled: true,
        response: message,
        cards: [
          {
            kind: "missing_information",
            title: "Production operation unavailable",
            summary: message,
            sourceLinks: [],
          },
        ],
      };
    }
  }
  private async createProposal(input: {
    organizationId: string;
    userId: string;
    conversationId: string;
    intake: Intake;
  }) {
    const [session] = await db
      .insert(assistantProductionIntakeSessions)
      .values({
        organizationId: input.organizationId,
        userId: input.userId,
        conversationId: input.conversationId,
        commandName: input.intake.command,
        intakeJson: input.intake,
      })
      .returning();
    if (!session)
      throw new ProductionOperationError(
        "SESSION_CREATE_FAILED",
        "Unable to persist production proposal.",
      );
    const proposal = await this.buildProposal(input.organizationId, session);
    await db
      .update(assistantProductionIntakeSessions)
      .set({
        proposalFingerprint: proposal.proposalFingerprint,
        updatedAt: new Date(),
      })
      .where(eq(assistantProductionIntakeSessions.id, session.id));
    return proposal;
  }
  private async load(org: string, id: string, tx?: Transaction) {
    const query = (tx ?? db)
      .select()
      .from(assistantProductionIntakeSessions)
      .where(
        and(
          eq(assistantProductionIntakeSessions.id, id),
          eq(assistantProductionIntakeSessions.organizationId, org),
        ),
      )
      .limit(1);
    const [session] = await (tx ? query.for("update") : query);
    if (!session)
      throw new ProductionOperationError(
        "SESSION_NOT_FOUND",
        "Production proposal not found.",
      );
    return session;
  }
  async buildProposal(
    organizationId: string,
    session: AssistantProductionIntakeSessionRow,
  ) {
    const intake = session.intakeJson as Intake;
    const links: { label: string; href: string }[] = [];
    let fingerprintSource: unknown;
    let summary = "";
    if (intake.command === intakeCommand) return intakeProposal(session.id, this.storedReview(session));
    if (intake.command === "production.send_to_prepress") {
      const lineItemIds = Array.from(new Set(intake.lineItemIds ?? []));
      if (!lineItemIds.length || lineItemIds.length > 25)
        throw new ProductionOperationError(
          "LINE_ITEMS_INVALID",
          "Select between one and 25 line items.",
        );
      const rows = await db
        .select({
          id: orderLineItems.id,
          orderId: orderLineItems.orderId,
          status: orderLineItems.status,
          workflowState: orderLineItems.workflowState,
          productionBypassed: orderLineItems.productionBypassed,
          lineItemRole: orderLineItems.lineItemRole,
          updatedAt: orderLineItems.updatedAt,
        })
        .from(orderLineItems)
        .innerJoin(orders, eq(orderLineItems.orderId, orders.id))
        .where(
          and(
            eq(orders.organizationId, organizationId),
            inArray(orderLineItems.id, lineItemIds),
          ),
        );
      if (rows.length !== lineItemIds.length)
        throw new ProductionOperationError(
          "LINE_ITEM_NOT_FOUND",
          "One or more selected line items are unavailable.",
        );
      if (
        intake.command === "production.send_to_prepress" &&
        (!intake.note || intake.note.length > 1000 || rows.length !== 1)
      )
        throw new ProductionOperationError(
          "PREPRESS_NOTE_REQUIRED",
          "Send-to-prepress requires one line item and an internal note.",
        );
      links.push(
        ...Array.from(new Set(rows.map((row) => row.orderId))).map(
          (orderId) => ({ label: "Open order", href: `/orders/${orderId}` }),
        ),
      );
      fingerprintSource = rows;
      summary = "Return the selected line item to Prepress with the supplied internal edit-request note.";
    } else {
      if (!intake.jobId)
        throw new ProductionOperationError(
          "JOB_REQUIRED",
          "A production job is required.",
        );
      const [job] = await db
        .select({
          id: productionJobs.id,
          orderId: productionJobs.orderId,
          lineItemId: productionJobs.lineItemId,
          status: productionJobs.status,
          stationKey: productionJobs.stationKey,
          stepKey: productionJobs.stepKey,
          updatedAt: productionJobs.updatedAt,
        })
        .from(productionJobs)
        .where(
          and(
            eq(productionJobs.organizationId, organizationId),
            eq(productionJobs.id, intake.jobId),
          ),
        )
        .limit(1);
      if (!job)
        throw new ProductionOperationError(
          "JOB_NOT_FOUND",
          "Production job not found.",
        );
      if (
        intake.command === "production.update_job_status" &&
        job.status !== "queued"
      )
        throw new ProductionOperationError(
          "STATUS_TRANSITION_INVALID",
          "Assistant status updates only start queued jobs.",
        );
      if (
        intake.command === "production.add_job_note" &&
        (!intake.note || intake.note.length > 1000)
      )
        throw new ProductionOperationError(
          "NOTE_REQUIRED",
          "An internal production note is required.",
        );
      links.push(
        { label: "Open production job", href: `/production?jobId=${job.id}` },
        { label: "Open order", href: `/orders/${job.orderId}` },
      );
      fingerprintSource = job;
      summary =
        intake.command === "production.update_job_status"
          ? `Start queued production job ${job.id}.`
          : `Add an internal, append-only note to production job ${job.id}.`;
    }
    const proposalFingerprint = hash({
      sessionId: session.id,
      intake,
      fingerprintSource,
    });
    return {
      productionIntakeSessionId: session.id,
      commandName: intake.command,
      proposalFingerprint,
      summary,
      sourceLinks: links,
      unchanged: ["fulfillment", "invoices", "payments", "customer records"],
    };
  }
  async revalidateProposal(input: {
    organizationId: string;
    actorUserId: string;
    commandName: ProductionOperationCommandName;
    productionIntakeSessionId: string;
    expectedProposalFingerprint: string;
    allowClaimedReplay?: boolean;
  }) {
    const session = await this.load(
      input.organizationId,
      input.productionIntakeSessionId,
    );
    this.assertBinding(session, input, input.expectedProposalFingerprint);
    const replay = input.allowClaimedReplay && input.commandName === intakeCommand && session.intakeJson.runId && session.status !== "abandoned";
    if (!replay && (session.status !== "preview_ready" || session.intakeJson.runId))
      return {
        valid: false as const,
        code: "PRODUCTION_PROPOSAL_NOT_READY",
        summary: "Production proposal is not ready.",
      };
    const proposal = await this.buildProposal(input.organizationId, session);
    return session.proposalFingerprint === input.expectedProposalFingerprint &&
      proposal.proposalFingerprint === input.expectedProposalFingerprint
      ? { valid: true as const, proposal }
      : {
          valid: false as const,
          code: "PRODUCTION_PROPOSAL_STALE",
          summary: "Production records changed; review a fresh preview.",
        };
  }
  async executeConfirmed(input: {
    organizationId: string;
    actorUserId: string;
    commandName: ProductionOperationCommandName;
    productionIntakeSessionId: string;
    proposalFingerprint: string;
    planId?: string;
  }) {
    const session = await this.load(
      input.organizationId,
      input.productionIntakeSessionId,
    );
    this.assertBinding(session, input, input.proposalFingerprint);
    const intake = session.intakeJson as Intake;
    if (intake.command === intakeCommand) {
      this.storedReview(session);
      return this.executeIntake(input);
    }
    if (session.status === "created") return { sourceLinks: [] };
    const validation = await this.revalidateProposal({
      ...input,
      productionIntakeSessionId: session.id,
      expectedProposalFingerprint: input.proposalFingerprint,
    });
    if (!validation.valid)
      throw new ProductionOperationError(validation.code, validation.summary);
    if (intake.command === "production.send_to_prepress") {
      const lineItemId = intake.lineItemIds![0];
      await canonicalProductionOperations.returnLineItemToPrepress({
        organizationId: input.organizationId,
        actorUserId: input.actorUserId,
        lineItemId,
        reason: intake.note!,
      });
    } else if (intake.command === "production.update_job_status")
      await canonicalProductionOperations.startJob({
        organizationId: input.organizationId,
        actorUserId: input.actorUserId,
        jobId: intake.jobId!,
      });
    else
      await canonicalProductionOperations.addJobNote({
        organizationId: input.organizationId,
        actorUserId: input.actorUserId,
        jobId: intake.jobId!,
        note: intake.note!,
        source: "assistant",
      });
    await db
      .update(assistantProductionIntakeSessions)
      .set({ status: "created", updatedAt: new Date() })
      .where(eq(assistantProductionIntakeSessions.id, session.id));
    return {
      sourceLinks: validation.proposal.sourceLinks,
      summary: validation.proposal.summary,
    };
  }
}
export const productionOperationsService = new ProductionOperationsService();
function legacyIntakeError() {
  return new ProductionOperationError("NATIVE_INTAKE_REVIEW_REQUIRED", "This request has no reviewed native route. Open the order and review its selected lines before scheduling.");
}
