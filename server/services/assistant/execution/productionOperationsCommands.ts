import { z } from "zod";
import type { AssistantCommandDefinition } from "./commandRegistry";
import { ExecutionPlanError, type ExecutionCommandDefinition } from "./types";
import { ProductionOperationError, type ProductionOperationCommandName, type ProductionOperationsService } from "../productionOperationsService";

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
  return { name, version: "v1", domain: "production", mode: "write", description: `${labels[name]} using canonical production workflow services.`,
    risk: "high", requiredCapability: `assistant.${name}`, allowedRoles: ["owner", "admin", "manager", "employee"],
    inputSchema: productionOperationInputSchema, previewSchema: z.object({}).passthrough(), resultSchema,
    maxAffectedRecords: name === "production.intake_line_items" ? 25 : 1, bulkAllowed: name === "production.intake_line_items",
    confirmationRequired: true, reauthenticationRequired: false, confirmationExpiresInMs: 5 * 60_000,
    idempotencyPolicy: "server_generated_with_request_hash", recordFingerprintStrategy: "updated_at_and_critical_fields",
    transactionPolicy: "required", partialFailurePolicy: "forbid", auditCategory: `assistant_${name.replaceAll(".", "_")}`,
    undoSupport: "metadata_only", abandonmentPolicy: "session_abandonment_only", testOnly: false, devEnabled: true, mainEnabled: true,
    adapter: { async execute(raw, context) {
      const result = resultSchema.parse(await service.executeConfirmed({ organizationId: context.organizationId,
        actorUserId: context.actorUserId, commandName: name, ...productionOperationInputSchema.parse(raw) }));
      if (name === "production.intake_line_items" && (!result.status || !result.summary))
        throw new ProductionOperationError("NATIVE_RECEIPT_REQUIRED", "There is no reviewed intake receipt. Verify the order before retrying.");
      return result;
    } },
  };
}
export function createProductionOperationExecutionCommand(name: ProductionOperationCommandName, service: ProductionOperationsService): ExecutionCommandDefinition {
  const command = createProductionOperationCommandDefinition(name, service);
  const validate = async (scope: { organizationId: string; userId: string }, raw: unknown) => {
    const input = productionOperationInputSchema.parse(raw);
    try {
      return await service.revalidateProposal({ organizationId: scope.organizationId, actorUserId: scope.userId, commandName: name,
        productionIntakeSessionId: input.productionIntakeSessionId, expectedProposalFingerprint: input.proposalFingerprint });
    } catch (error) {
      return { valid: false as const, code: error instanceof ProductionOperationError ? error.code : "PRODUCTION_REVIEW_UNAVAILABLE",
        summary: error instanceof ProductionOperationError ? error.message : "Production review is unavailable." };
    }
  };
  return { name, version: "v1", testOnly: false, riskLevel: "high", confirmationTtlMs: command.confirmationExpiresInMs,
    maxAffectedRecords: command.maxAffectedRecords, requiredPermissions: [command.requiredCapability],
    async buildPreview({ scope, arguments: raw }) {
      const result = await validate(scope, raw);
      if (!result.valid) throw new ExecutionPlanError(result.code, result.summary);
      const p = result.proposal;
      return { arguments: productionOperationInputSchema.parse(raw), preview: { title: labels[name], summary: p.summary,
        sideEffects: [p.summary, "No fulfillment, shipment, invoice, payment, customer, or order financial state will change."],
        affectedRecords: [{ entityType: "assistant_production_intake_session", entityId: p.productionIntakeSessionId, fingerprint: p.proposalFingerprint }],
      } };
    },
    async revalidate({ plan, scope }) {
      const result = await validate(scope, plan.sanitizedArguments);
      return result.valid ? { valid: true } : result;
    },
    async execute({ plan, scope }) {
      const result = resultSchema.parse(await command.adapter.execute(productionOperationInputSchema.parse(plan.sanitizedArguments), {
        organizationId: scope.organizationId, actorUserId: scope.userId, planId: plan.id, idempotencyKey: plan.idempotencyKey,
        correlationId: plan.correlationId, signal: new AbortController().signal,
      }));
      const status = result.status ?? "succeeded";
      const summary = result.summary ?? `${labels[name]} ${status}.`;
      return { status, summary, steps: [{ commandName: `${name}@v1`, status: status === "succeeded" ? "succeeded" : "failed", summary }] };
    },
  };
}
