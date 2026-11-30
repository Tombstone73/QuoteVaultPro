import { createHash } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import {
  assistantProductionIntakeSessions,
  orderLineItems,
  orders,
  productionJobs,
  type AssistantProductionIntakeSessionRow,
} from "@shared/schema";
import { db } from "../../db";
import { canonicalProductionOperations } from "../canonicalProductionOperations";
import { reviewedProductionIntakeInputSchema, type ReviewedProductionIntakeInput } from "../productionScheduling";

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
  // The native inspector cannot certify effects. Its fingerprint is diagnostic,
  // not a proposal fingerprint; never mint a session or GO control from it.
  async prepareIntake(input: Omit<ReviewedProductionIntakeInput, "actorUserId"> & { userId: string; conversationId: string }) {
    const { userId, conversationId: _conversationId, ...request } = input;
    return canonicalProductionOperations.previewIntakeLineItems({ ...request, actorUserId: userId });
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
  private async load(org: string, id: string) {
    const [session] = await db
      .select()
      .from(assistantProductionIntakeSessions)
      .where(
        and(
          eq(assistantProductionIntakeSessions.id, id),
          eq(assistantProductionIntakeSessions.organizationId, org),
        ),
      )
      .limit(1);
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
    if (intake.command === "production.intake_line_items") throw legacyIntakeError();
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
  }) {
    const session = await this.load(
      input.organizationId,
      input.productionIntakeSessionId,
    );
    this.assertBinding(session, input, input.expectedProposalFingerprint);
    if (session.status !== "preview_ready")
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
  }) {
    const session = await this.load(
      input.organizationId,
      input.productionIntakeSessionId,
    );
    this.assertBinding(session, input, input.proposalFingerprint);
    const intake = session.intakeJson as Intake;
    if (intake.command === "production.intake_line_items") throw legacyIntakeError();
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
