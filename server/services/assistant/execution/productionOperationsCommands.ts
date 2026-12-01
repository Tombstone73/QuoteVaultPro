import { z } from "zod";
import type { AssistantCommandDefinition } from "./commandRegistry";
import { ExecutionPlanError, type ExecutionCommandDefinition } from "./types";
import { ProductionOperationError, intakeReceiptSteps, productionIntakeReceiptSchema, type ProductionOperationCommandName, type ProductionOperationsService } from "../productionOperationsService";

export const productionOperationInputSchema = z.object({
  productionIntakeSessionId: z.string().min(1), proposalFingerprint: z.string().regex(/^[a-f0-9]{64}$/i),
}).strict();
const resultSchema = z.object({ sourceLinks: z.array(z.object({ label: z.string(), href: z.string() })),
  summary: z.string().optional(), status: z.enum(["succeeded", "partially_failed", "failed"]).optional(),
}).strict();
const labels = {
  "production.intake_line_items": "Route line items to production", "production.send_to_prepress": "Send line item to Prepress",
  "production.update_job_status": "Start production job", "production.add_job_note": "Add production note",
};
export function createProductionOperationCommandDefinition(name: ProductionOperationCommandName, service: ProductionOperationsService): AssistantCommandDefinition {
  const intake = name === "production.intake_line_items";
  return { name, version: "v1", domain: "production", mode: "write", description: `${labels[name]} using canonical production workflow services.`,
    risk: "high", requiredCapability: `assistant.${name}`, allowedRoles: ["owner", "admin", "manager", "employee"],
    inputSchema: productionOperationInputSchema, previewSchema: z.object({}).passthrough(), resultSchema: intake ? productionIntakeReceiptSchema : resultSchema,
    maxAffectedRecords: name === "production.intake_line_items" ? 25 : 1, bulkAllowed: name === "production.intake_line_items",
    confirmationRequired: true, reauthenticationRequired: false, confirmationExpiresInMs: 5 * 60_000,
    idempotencyPolicy: "server_generated_with_request_hash", recordFingerprintStrategy: "updated_at_and_critical_fields",
    transactionPolicy: "required", partialFailurePolicy: intake ? "record_and_continue" : "forbid", auditCategory: `assistant_${name.replaceAll(".", "_")}`,
    undoSupport: "metadata_only", abandonmentPolicy: "session_abandonment_only", testOnly: false, devEnabled: true, mainEnabled: true,
    adapter: { async execute(raw, context) {
      const result = await service.executeConfirmed({ organizationId: context.organizationId,
        actorUserId: context.actorUserId, commandName: name, ...(intake && { planId: context.planId }), ...productionOperationInputSchema.parse(raw) });
      if (!intake) return resultSchema.parse(result);
      const parsed = productionIntakeReceiptSchema.safeParse(result);
      if (!parsed.success) throw new ProductionOperationError("NATIVE_RECEIPT_REQUIRED", "There is no reviewed intake receipt. Verify the order before retrying.");
      return parsed.data;
    } },
  };
}
export function createProductionOperationExecutionCommand(name: ProductionOperationCommandName, service: ProductionOperationsService): ExecutionCommandDefinition {
  const command = createProductionOperationCommandDefinition(name, service);
  const validate = async (scope: { organizationId: string; userId: string }, raw: unknown, allowClaimedReplay = false) => {
    const input = productionOperationInputSchema.parse(raw);
    try {
      return await service.revalidateProposal({ organizationId: scope.organizationId, actorUserId: scope.userId, commandName: name,
        productionIntakeSessionId: input.productionIntakeSessionId, expectedProposalFingerprint: input.proposalFingerprint, allowClaimedReplay });
    } catch (error) {
      return { valid: false as const, code: error instanceof ProductionOperationError ? error.code : "PRODUCTION_REVIEW_UNAVAILABLE",
        summary: error instanceof ProductionOperationError ? error.message : "Production review is unavailable." };
    }
  };
  return { name, version: "v1", testOnly: false, riskLevel: "high", confirmationTtlMs: command.confirmationExpiresInMs,
    maxAffectedRecords: command.maxAffectedRecords, requiredPermissions: name === "production.intake_line_items" ? [command.requiredCapability, "assistant.internal_staff"] : [command.requiredCapability],
    async buildPreview({ scope, arguments: raw }) {
      const result = await validate(scope, raw);
      if (!result.valid) throw new ExecutionPlanError(result.code, result.summary);
      const p = result.proposal;
      return { arguments: productionOperationInputSchema.parse(raw), preview: { title: labels[name], summary: p.summary,
        sideEffects: [...("reviewedLines" in p ? p.reviewedLines : [p.summary]), "No fulfillment, shipment, invoice, payment, customer, or order financial state will change."],
        affectedRecords: [{ entityType: "assistant_production_intake_session", entityId: p.productionIntakeSessionId, fingerprint: p.proposalFingerprint }],
      } };
    },
    async revalidate({ plan, scope }) {
      const result = await validate(scope, plan.sanitizedArguments, true);
      return result.valid ? { valid: true } : result;
    },
    async execute({ plan, scope }) {
      const raw = await command.adapter.execute(productionOperationInputSchema.parse(plan.sanitizedArguments), {
        organizationId: scope.organizationId, actorUserId: scope.userId, planId: plan.id, idempotencyKey: plan.idempotencyKey,
        correlationId: plan.correlationId, signal: new AbortController().signal,
      });
      if (name === "production.intake_line_items") {
        const result = productionIntakeReceiptSchema.parse(raw);
        const steps = intakeReceiptSteps(result.lines).map(step => ({ ...step, status: step.status === "unknown" ? "failed" as const : step.status }));
        return { status: result.status, summary: result.summary, steps };
      }
      const result = resultSchema.parse(raw);
      const status = result.status ?? "succeeded";
      const summary = result.summary ?? `${labels[name]} ${status}.`;
      return { status, summary, steps: [{ commandName: `${name}@v1`, status: status === "succeeded" ? "succeeded" : "failed", summary }] };
    },
  };
}
