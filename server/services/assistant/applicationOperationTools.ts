import type { AssistantOperatorSemanticTool } from "./operatorToolExecutor";
import { canonicalCapabilityRegistry } from "./canonicalCapabilityRegistry";
import { readInputJsonSchema } from "./readToolDescriptor";
import type { AssistantOperatorTrustedContext } from "./operatorRuntime";
import { TARGET_BINDING_REJECTED } from "./gatewayTargetBinding";

/** A small, permission-filtered bridge to existing canonical preparation
 * adapters. The adapters prepare server-owned proposals; the execution-plan
 * service still validates the exact proposal, actor, tenant, and GO token. */
export function createApplicationOperationTools(adapters: readonly AssistantOperatorSemanticTool[]): AssistantOperatorSemanticTool[] {
  const operations = new Map<string, AssistantOperatorSemanticTool>();
  for (const adapter of adapters) {
    for (const id of adapter.action && adapter.action.operation !== adapter.name ? [adapter.name, adapter.action.operation] : [adapter.name]) {
      if (operations.has(id)) throw new Error(`Duplicate preparation binding: ${id}`);
      operations.set(id, adapter);
    }
  }
  const available = (tool: AssistantOperatorSemanticTool, ctx: AssistantOperatorTrustedContext) => !tool.action ||
    (tool.action.requiredPermissions.every(grant => ctx.permissions.includes(grant)) && tool.action.contextAvailable(ctx));
  const discoverable = (tool: AssistantOperatorSemanticTool, ctx: AssistantOperatorTrustedContext) => tool.conditionalPreparation
    ? [...tool.conditionalPreparation.requiredPermissions, ...(tool.action?.requiredPermissions ?? [])].every(grant => ctx.permissions.includes(grant)) : available(tool, ctx);
  const readiness = (tool: AssistantOperatorSemanticTool, ctx: AssistantOperatorTrustedContext) => {
    const missingInput = tool.conditionalPreparation?.missingInput(ctx);
    return missingInput ? { availability: "needs_input", missingInput } : { availability: "ready" };
  };
  // This is a call description, never a dispatch or authorization to execute.
  const preparationContract = (tool: AssistantOperatorSemanticTool) => ({
    nextTool: "application.prepare_change", operation: tool.action?.operation ?? tool.name,
    inputSchema: tool.action ? readInputJsonSchema(tool.action.input) : tool.inputSchema,
  });
  const describe: AssistantOperatorSemanticTool = {
    name: "application.operations",
    description: "List available change operations for this user and context; optionally filter by entityType or query. Pass an exact returned name as operation to inspect its required arguments, effects and GO contract. Listing is not proof a particular record is eligible.",
    inputSchema: { type: "object", additionalProperties: false, properties: { query: { type: "string", maxLength: 80 }, operation: { type: "string", maxLength: 120 }, entityType: { type: "string", maxLength: 80 } } },
    execute: async ({ arguments: args, context }) => {
      if (Object.entries(args).some(([key,v]) => !["query","operation","entityType"].includes(key) || typeof v !== "string" || !v.trim() || v.length > (key === "operation" ? 120 : 80)))
        return { status: "rejected", warning: "Use a short query, entity type, or exact operation name." };
      if (typeof args.operation === "string") {
        const tool = operations.get(args.operation);
        if (!tool || !discoverable(tool, context) || (args.entityType && args.entityType !== (tool.action?.entityType ?? tool.entityType))) return { status: "rejected", warning: "That operation is unavailable in the current context." };
        const a = tool.action;
        return { status: "succeeded", result: { status: "succeeded", data: { name: a?.operation ?? tool.name, description: tool.description, ...readiness(tool, context), ...preparationContract(tool), confirmation: a?.inspectionOnly ? "unavailable" : "GO after review", ...(a && { classification: a.inspectionOnly ? "inspection_only" : "protected_change", nativeService: a.nativeService, requiredPermissions: a.requiredPermissions, entityType: a.entityType, sideEffects: a.sideEffects, overrides: a.overrides, validation: a.validation, previewSchema: readInputJsonSchema(a.preview), resultSchema: readInputJsonSchema(a.result) }) } } };
      }
      const query = typeof args.query === "string" ? args.query.trim().toLowerCase() : "";
      const matches = adapters.filter(tool => discoverable(tool, context) && (!args.entityType || args.entityType === (tool.action?.entityType ?? tool.entityType)) && query.split(/\s+/).every(term => `${tool.action?.operation ?? tool.name} ${tool.entityType ?? ""} ${tool.description} ${tool.conditionalPreparation?.missingInput(context) ?? ""}`.toLowerCase().includes(term)));
      const adapterGaps = canonicalCapabilityRegistry.filter((capability) => capability.source === "ui_compatibility"
        && capability.requiredGrant && context.permissions.includes(capability.requiredGrant)
        && (!query || `${capability.sourceId} ${capability.purpose}`.toLowerCase().includes(query)))
        .map((capability) => ({ operation: capability.sourceId, classification: "application_operation_missing_assistant_adapter",
          description: capability.purpose, permissionRequired: capability.requiredGrant }));
      const single = (query || args.entityType) && matches.length === 1 && readiness(matches[0], context).availability === "ready" ? preparationContract(matches[0]) : null;
      const inline = single?.inputSchema && JSON.stringify(single).length <= 16_000 ? { preparation: single } : {};
      return { status: "succeeded", result: { status: "succeeded", data: { operations: matches.map((adapter) => ({
        name: adapter.action?.operation ?? adapter.name, description: adapter.description, ...readiness(adapter, context), confirmation: adapter.action?.inspectionOnly ? "unavailable" : "GO after review",
        ...inline,
      })), adapterGaps, notice: "The server checks current permissions, target identity, and canonical validation again when preparing and executing a change. An adapter gap means the staff application has an operation that this assistant cannot prepare yet; an absent entry alone does not prove the application lacks an operation." } } };
    },
  };
  const prepare: AssistantOperatorSemanticTool = {
    name: "application.prepare_change",
    verifiedTargetArguments(context, args) {
      const adapter = typeof args.operation === "string" ? operations.get(args.operation) : undefined;
      if (!adapter?.action?.targetBinding || !available(adapter, context) || !args.arguments || typeof args.arguments !== "object" || Array.isArray(args.arguments)) return null;
      const bound = adapter.action.targetBinding(context, args.arguments as Record<string, unknown>);
      return bound.ok ? bound.arguments : null;
    },
    description: "Prepare a concrete application change using an operation returned by application.operations. Pass its business arguments under arguments. This returns a reviewed proposal only; the user must say GO before the server executes it.",
    inputSchema: { type: "object", additionalProperties: false, required: ["operation", "arguments"], properties: {
      operation: { type: "string", minLength: 1 }, arguments: { type: "object" },
    } },
    execute: async ({ arguments: args, context }) => {
      if (Object.keys(args).some((key) => key !== "operation" && key !== "arguments") || typeof args.operation !== "string"
        || !args.arguments || typeof args.arguments !== "object" || Array.isArray(args.arguments))
        return { status: "rejected", warning: "Supply a discovered operation and its business arguments." };
      const adapter = operations.get(args.operation);
      if (adapter?.conditionalPreparation) {
        if (!discoverable(adapter, context)) return { status: "rejected", warning: "That application change operation is unavailable for this signed-in user or session." };
        const missing = adapter.conditionalPreparation.missingInput(context);
        if (missing) return { status: "rejected", failureCategory: "business_validation", warning: missing,
          pendingQuestion: { subject: `prerequisite:${adapter.action?.operation ?? adapter.name}`, question: missing } };
      }
      if (adapter?.action?.targetBinding && adapter.action.requiredPermissions.every(p => context.permissions.includes(p)) && !adapter.action.contextAvailable(context)) {
        return { status: "rejected", failureCategory: "business_validation", failureCode: TARGET_BINDING_REJECTED, warning: "Resolve the intended target in the current context before preparing this operation. Nothing was submitted." };
      }
      if (!adapter || !available(adapter, context)) return { status: "rejected", warning: "That application change operation is unavailable for this signed-in user or session." };
      let businessArgs = args.arguments as Record<string, unknown>;
      if (adapter.action) {
        if (adapter.action.targetBinding) {
          const bound = adapter.action.targetBinding(context, businessArgs);
          if (!bound.ok) return { status: "rejected", failureCategory: "business_validation", failureCode: TARGET_BINDING_REJECTED, warning: bound.warning };
          businessArgs = bound.arguments;
        }
        const checked = adapter.action.input.safeParse(businessArgs);
        if (!checked.success) {
          const fields = checked.error.issues.flatMap(issue => issue.code === "invalid_type" && issue.received === "undefined" && typeof issue.path[0] === "string" ? [issue.path[0]] : []);
          return { status: "rejected", failureCategory: "business_validation", warning: fields.length ? `Missing required inputs: ${Array.from(new Set(fields)).join(", ")}. Nothing was submitted.` : "The supplied inputs do not match the selected operation. Inspect its contract and clarify the intended target or change. Nothing was submitted." };
        }
      }
      return adapter.execute({ arguments: businessArgs, context });
    },
  };
  return [describe, prepare];
}
