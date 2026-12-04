import type { AssistantOperatorSemanticTool } from "./operatorToolExecutor";
import { canonicalCapabilityRegistry } from "./canonicalCapabilityRegistry";
import { readInputJsonSchema } from "./readToolDescriptor";
import type { AssistantOperatorTrustedContext } from "./operatorRuntime";
import { TARGET_BINDING_REJECTED } from "./gatewayTargetBinding";

/** Index declared fields and operation names, not arbitrary schema values. */
function schemaTerms(schema: unknown): string[] {
  if (!schema || typeof schema !== "object") return [];
  const node = schema as Record<string, unknown>;
  const properties = Object.entries(node.properties ?? {});
  return [...properties.flatMap(([key, child]) => [key, ...schemaTerms(child)]),
    ...(typeof node.const === "string" ? [node.const] : []),
    ...[node.items, ...[node.oneOf, node.anyOf].flatMap(value => Array.isArray(value) ? value : [])].flatMap(schemaTerms)];
}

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
  const searchTerms = new Map(adapters.map(tool => [tool, schemaTerms(preparationContract(tool).inputSchema).join(" ").toLowerCase()]));
  const matchesQuery = (tool: AssistantOperatorSemanticTool, terms: string[], context: AssistantOperatorTrustedContext) => {
    if (!discoverable(tool, context)) return false;
    const text = `${tool.name} ${tool.action?.operation ?? ""} ${tool.action?.entityType ?? tool.entityType ?? ""} ${tool.description} ${searchTerms.get(tool)} ${tool.conditionalPreparation?.missingInput(context) ?? ""}`.toLowerCase();
    return terms.every(term => text.includes(term));
  };
  const describe: AssistantOperatorSemanticTool = {
    name: "application.operations",
    matchesDiscovery: (terms, context) => adapters.some(tool => matchesQuery(tool, terms, context)),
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
      const terms = query.split(/[\s._/-]+/).filter(Boolean);
      const matches = adapters.filter(tool => (!args.entityType || args.entityType === (tool.action?.entityType ?? tool.entityType)) && matchesQuery(tool, terms, context));
      const adapterGaps = canonicalCapabilityRegistry.filter((capability) => capability.source === "ui_compatibility"
        && capability.parityStatus !== "deliberately_ai_ineligible" && !operations.has(capability.sourceId ?? "")
        && capability.requiredGrant && context.permissions.includes(capability.requiredGrant)
        && (!args.entityType || capability.sourceId?.split(".")[0].replace(/s$/, "") === args.entityType)
        && terms.every(term => `${capability.sourceId} ${capability.purpose}`.toLowerCase().includes(term)))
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
    preparationReplayIdentity(args) {
      // A malformed envelope must not poison a corrected request or a same-named read.
      if (Object.keys(args).length !== 2 || typeof args.operation !== "string" || !args.arguments || typeof args.arguments !== "object" || Array.isArray(args.arguments)) return undefined;
      const binding = operations.get(args.operation);
      if (!binding) return undefined;
      const inputs = args.arguments as Record<string, unknown>;
      return { name: binding.action?.operation ?? binding.name, arguments: binding.canonicalReplayArguments?.(inputs) ?? inputs };
    },
    directPreparationOperation(tool) {
      const binding = operations.get(tool.name);
      return binding && binding.execute === tool.execute ? binding.action?.operation ?? binding.name : undefined;
    },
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
          const issues = checked.error.issues.slice(0, 8);
          const paths = issues.map(issue => issue.path.join(".") || "arguments");
          const guidance = issues.map((issue, i) => issue.code === "invalid_type" ? `${paths[i]} requires ${issue.expected}`
            : issue.code === "invalid_enum_value" ? `${paths[i]} must be one of ${issue.options.join(", ")}`
            : issue.code === "unrecognized_keys" ? `remove undeclared fields from ${paths[i]}` : `check ${paths[i]} against the operation contract`);
          return { status: "rejected", failureCategory: "business_validation", validationIssuePaths: paths, validationIssueCodes: issues.map(issue => issue.code),
            warning: `Correct these inputs: ${guidance.join("; ")}. Nothing was submitted.` };
        }
      }
      const observation = await adapter.execute({ arguments: businessArgs, context });
      if (observation.status === "rejected" && observation.failureCategory === "argument_validation" && observation.validationIssuePaths?.length) {
        const declared = new Set(schemaTerms(preparationContract(adapter).inputSchema));
        const fields = observation.validationIssuePaths.filter(path => path.length <= 160 && path.split(".").every(part => declared.has(part) || /^\d{1,4}$/.test(part))).slice(0, 8).join(", ");
        if (!fields) return observation;
        return { ...observation, warning: `${observation.warning ?? "Invalid operation inputs."} Check ${fields} against the inspected contract.` };
      }
      return observation;
    },
  };
  return [describe, prepare];
}
