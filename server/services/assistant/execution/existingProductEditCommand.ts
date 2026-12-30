import { z } from "zod";
import type { ExecutionCommandDefinition, ExecutionCommandResult, ExecutionPlanPreview } from "./types";
import type { AssistantCommandDefinition } from "./commandRegistry";
import type { ExistingProductEditService } from "../existingProductEditService";
import { existingProductEditOperationListSchema } from "../existingProductEditContract";
import { ExecutionPlanError } from "./types";

export const existingProductEditCommandName = "products.update_existing_product" as const;
const inputSchema = z.object({ productId: z.string().trim().min(1).max(128), operations: existingProductEditOperationListSchema, proposalFingerprint: z.string().regex(/^[a-f0-9]{64}$/i) }).strict();
type Input = z.infer<typeof inputSchema>;

function preview(proposal: Awaited<ReturnType<ExistingProductEditService["buildProposal"]>>): ExecutionPlanPreview {
  const publishSummary = proposal.publishProposal
    ? ` It will publish PBV2 configuration ${proposal.publishProposal.treeVersionId}${proposal.publishProposal.activateAfterPublish ? " and activate the Product atomically" : ""}.`
    : proposal.canonicalOperationReference === "products.save_live_editor_configuration.v1"
      ? " GO will save the reviewed changes to the live product and preserve any unpublished draft."
      : " It will not publish or change an active-tree pointer.";
  const warnings = proposal.publishProposal?.warnings ?? proposal.liveOptionEdit?.warnings ?? [];
  const warningSummary = warnings.length ? ` Publish warnings acknowledged by GO: ${warnings.map((item) => item.message).join("; ")}.` : "";
  const changeSummary = proposal.changes.map((change) => `${change.field}: ${change.before} → ${change.after}`).join("; ");
  return {
    title: `Update existing product: ${proposal.productName}`,
    summary: `${changeSummary}. This protected existing-product edit makes no change before GO.${publishSummary}${warningSummary}`,
    sideEffects: [...proposal.changes.map((change) => `${change.field}: ${change.before} → ${change.after}.`), ...warnings.map((item) => `PBV2 warning acknowledged by GO: ${item.message}.`)],
    affectedRecords: [{ entityType: "product", entityId: proposal.productId, fingerprint: proposal.fingerprint }],
  } as ExecutionPlanPreview;
}

export function createExistingProductEditCommandDefinition(service: ExistingProductEditService): AssistantCommandDefinition<Input, unknown, unknown> {
  return {
    name: existingProductEditCommandName, version: "v1", domain: "products", mode: "write",
    description: "Apply a confirmed existing-product edit through shared canonical Product configuration, lifecycle, publication, pricing-engine, material, blank Coroplast, or PBV2 option-configuration operations.",
    risk: "high", requiredCapability: "assistant.products.update_existing_product", allowedRoles: ["owner", "admin"],
    inputSchema, previewSchema: z.unknown(), resultSchema: z.unknown(), maxAffectedRecords: 1, bulkAllowed: false,
    confirmationRequired: true, reauthenticationRequired: true, confirmationExpiresInMs: 10 * 60_000,
    idempotencyPolicy: "server_generated_with_request_hash", recordFingerprintStrategy: "updated_at_and_critical_fields", transactionPolicy: "required", partialFailurePolicy: "forbid",
    auditCategory: "assistant_existing_product_edit", undoSupport: "none", abandonmentPolicy: "none", testOnly: false, devEnabled: true, mainEnabled: true,
    adapter: { execute: async (value, context) => service.execute({ ...inputSchema.parse(value), organizationId: context.organizationId, userId: context.actorUserId, expectedFingerprint: inputSchema.parse(value).proposalFingerprint }) },
  };
}

export function createExistingProductEditExecutionCommand(service: ExistingProductEditService): ExecutionCommandDefinition {
  const command = createExistingProductEditCommandDefinition(service);
  return {
    name: command.name, version: command.version, testOnly: false, riskLevel: command.risk, confirmationTtlMs: command.confirmationExpiresInMs, maxAffectedRecords: 1, requiredPermissions: [command.requiredCapability],
    async buildPreview({ scope, arguments: raw }) {
      const input = inputSchema.parse(raw);
      try {
        const validation = await service.revalidateProposal({ organizationId: scope.organizationId, productId: input.productId, operations: { operations: input.operations }, expectedFingerprint: input.proposalFingerprint });
        if (!validation.valid) throw new ExecutionPlanError("PLAN_STALE", validation.summary);
        return { arguments: input, preview: preview(validation.proposal) };
      } catch (error) {
        if (error instanceof ExecutionPlanError) throw error;
        const known = error && typeof error === "object" && "code" in error && typeof (error as { code?: unknown }).code === "string" && error instanceof Error;
        if (known) {
          const code = (error as Error & { code: string }).code;
          throw new ExecutionPlanError(code === "NO_PRODUCT_LIFECYCLE_CHANGES" ? "PLAN_NO_CHANGES" : "PLAN_PREPARATION_FAILED", error.message);
        }
        throw error;
      }
    },
    async revalidate({ plan, scope }) {
      const input = inputSchema.parse(plan.sanitizedArguments);
      return service.revalidateProposal({ organizationId: scope.organizationId, productId: input.productId, operations: { operations: input.operations }, expectedFingerprint: input.proposalFingerprint });
    },
    async execute({ plan, scope }): Promise<ExecutionCommandResult> {
      const input = inputSchema.parse(plan.sanitizedArguments);
      const result = await service.execute({ organizationId: scope.organizationId, productId: input.productId, operations: { operations: input.operations }, expectedFingerprint: input.proposalFingerprint, userId: scope.userId });
      const operationSummary = result.canonicalOperationReference === "products.update_option_configuration.v1"
        ? "Applied the shared canonical PBV2 option configuration operation after GO."
        : result.canonicalOperationReference === "products.update_material_configuration.v1"
          ? "Applied the shared canonical Product material operation after GO."
          : result.canonicalOperationReference === "products.update_lifecycle.v1"
            ? "Applied the shared canonical Product lifecycle operation after GO."
          : result.canonicalOperationReference === "products.publish_configuration.v1"
            ? "Applied the shared canonical Product PBV2 publication operation after GO."
          : result.canonicalOperationReference === "products.update_pricing_engine_configuration.v1"
            ? "Applied the shared canonical Product Pricing Engine configuration operation after GO."
          : result.canonicalOperationReference === "products.save_live_editor_configuration.v1"
            ? "Saved the live Product configuration after GO."
          : "Applied the shared canonical Product configuration operation after GO.";
      return { status: "succeeded", summary: `Updated existing product ${result.productName}.`, details: { existingProductEdit: { productId: result.productId, changes: result.changes, canonicalOperationReference: result.canonicalOperationReference ?? null } } as any, steps: [{ commandName: `${existingProductEditCommandName}@v1`, status: "succeeded", summary: operationSummary }] };
    },
  };
}
