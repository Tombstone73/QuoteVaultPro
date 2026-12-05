import {
  type AssistantToolName,
  type AssistantToolResultEnvelope,
} from "@shared/assistantContracts";
import {
  containsForbiddenModelArgument,
  createAssistantToolRegistry,
  isAuthorizedForAssistantTool,
  stripUntrustedModelIdentity,
  validateAssistantToolResult,
  type AssistantToolAdapters,
  type AssistantToolDefinition,
  type AssistantTrustedToolContext,
} from "./toolRegistry";

export type AssistantToolFailureCategory =
  | "timeout"
  | "core_query_failed"
  | "optional_enrichment_failed"
  | "adapter_failed"
  | "result_validation_failed"
  | "audit_persistence_failed"
  | "message_persistence_failed"
  | "permission_denied"
  | "not_found"
  | "invalid_input";

export type AssistantToolFailureCode =
  | "unknown_tool"
  | "invalid_arguments"
  | "unauthorized"
  | "adapter_missing"
  | "invalid_result"
  | "timeout"
  | "tool_failed"
  | "core_query_failed"
  | "optional_enrichment_failed"
  | "adapter_failed"
  | "result_validation_failed";

/**
 * An adapter may opt into a safe, domain-specific failure classification.
 * Its fields are deliberately constrained so neither raw database errors nor
 * stack traces can cross the orchestration boundary.
 */
export class AssistantToolExecutionError extends Error {
  constructor(
    readonly category: Extract<AssistantToolFailureCategory, "core_query_failed" | "optional_enrichment_failed" | "adapter_failed" | "result_validation_failed">,
    readonly safeCode: Extract<AssistantToolFailureCode, "core_query_failed" | "optional_enrichment_failed" | "adapter_failed" | "result_validation_failed">,
    readonly failingStep: string,
    readonly coreResultSucceeded = false,
  ) {
    super(safeCode);
    this.name = "AssistantToolExecutionError";
  }
}

export interface AssistantToolExecutionAudit {
  correlationId: string;
  toolName: AssistantToolName;
  toolVersion: "v1";
  auditCategory: string;
  status: "succeeded" | "not_found" | "permission_denied" | "partial" | "failed" | "rejected" | "timed_out";
  durationMs: number;
  /** A stable logical read family, separate from an externally retained
   * compatibility tool name. It contains no model arguments or record IDs. */
  logicalCapability?: string;
  /** Present only for an established non-Investigation read tool so telemetry
   * can show that it entered through a compatibility projection. */
  compatibilityToolName?: AssistantToolName;
  /** Never raw input or model output. */
  failureCode?: AssistantToolFailureCode;
  failureCategory?: AssistantToolFailureCategory;
  failingStep?: string;
  coreResultSucceeded?: boolean;
  /** Safe request-schema metadata for authorized server diagnostics only. It
   * deliberately contains no argument values, message, tenant, or provider output. */
  validationDiagnostic?: {
    stage: "request_validation";
    fieldPath: string;
    issueCode: string;
    expectedPrimitiveType?: string;
    receivedPrimitiveType?: string;
  };
  /** Safe aggregate metadata for bounded investigation reads. Never carries
   * resource IDs, arguments, prompt text, or provider output. */
  operationalMetadata?: {
    resourceTypes: readonly string[];
    resultCount: number;
    depth?: number;
    truncated?: boolean;
  };
}

function readAuditIdentity(toolName: AssistantToolName): Pick<AssistantToolExecutionAudit, "logicalCapability" | "compatibilityToolName"> {
  return toolName.startsWith("investigation.")
    ? { logicalCapability: `investigation.${toolName.slice("investigation.".length)}` }
    : { logicalCapability: `legacy.${toolName}`, compatibilityToolName: toolName };
}

export interface AssistantToolExecution {
  toolName: AssistantToolName | string;
  status: AssistantToolExecutionAudit["status"];
  result?: AssistantToolResultEnvelope;
  warning?: string;
  failureCategory?: AssistantToolFailureCategory;
  failureCode?: AssistantToolFailureCode;
  failingStep?: string;
  coreResultSucceeded?: boolean;
}

function safeOperationalMetadata(toolName: AssistantToolName, result: AssistantToolResultEnvelope): AssistantToolExecutionAudit["operationalMetadata"] | undefined {
  if (!toolName.startsWith("investigation.") || !result.data || typeof result.data !== "object") return undefined;
  const data = result.data as Record<string, any>;
  if (toolName === "investigation.search") return { resourceTypes: Array.from(new Set<string>((data.matches ?? []).map((match: any) => match?.resource?.type).filter((type: unknown): type is string => typeof type === "string"))), resultCount: Array.isArray(data.matches) ? data.matches.length : 0 };
  if (toolName === "investigation.get") return { resourceTypes: typeof data.snapshot?.type === "string" ? [data.snapshot.type] : [], resultCount: data.snapshot ? 1 : 0 };
  if (toolName === "investigation.related") return { resourceTypes: Array.from(new Set<string>((data.edges ?? []).flatMap((edge: any) => [edge?.from?.type, edge?.to?.type]).filter((type: unknown): type is string => typeof type === "string"))), resultCount: Array.isArray(data.edges) ? data.edges.length : 0, ...(typeof data.returnedDepth === "number" ? { depth: data.returnedDepth } : {}), ...(typeof data.truncated === "boolean" ? { truncated: data.truncated } : {}) };
  return { resourceTypes: typeof data.resource?.type === "string" ? [data.resource.type] : [], resultCount: Array.isArray(data.events) ? data.events.length : 0 };
}

export type AssistantToolAuditWriter = (event: AssistantToolExecutionAudit) => Promise<void> | void;

function primitiveType(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

function reportedPrimitiveType(value: unknown): string {
  // Zod reports primitive names (for example "number") as metadata strings.
  // Preserve that metadata rather than describing the metadata value itself as
  // a string.
  return typeof value === "string" && /^(?:string|number|boolean|undefined|null|object|array|bigint|symbol|function)$/i.test(value)
    ? value.toLowerCase()
    : primitiveType(value);
}

function safeValidationDiagnostic(error: { issues: Array<{ path: Array<string | number>; code: string; expected?: unknown; received?: unknown }> }): NonNullable<AssistantToolExecutionAudit["validationDiagnostic"]> {
  const issue = error.issues[0];
  return {
    stage: "request_validation",
    fieldPath: issue?.path.map(String).join(".") || "root",
    issueCode: issue?.code ?? "invalid_input",
    ...(typeof issue?.expected === "string" ? { expectedPrimitiveType: issue.expected } : {}),
    ...(issue && "received" in issue ? { receivedPrimitiveType: reportedPrimitiveType(issue.received) } : {}),
  };
}

export class AssistantOrchestrationService {
  private readonly registry: ReadonlyMap<AssistantToolName, AssistantToolDefinition>;

  constructor(
    adapters: AssistantToolAdapters,
    private readonly writeAudit: AssistantToolAuditWriter = () => undefined,
  ) {
    this.registry = createAssistantToolRegistry(adapters);
  }

  /** Safe catalog for an Operator model. Schemas, permissions, tenant scope,
   * and execution metadata deliberately remain server-side. */
  catalog(context?: Pick<AssistantTrustedToolContext, "permissions">): Array<{ name: AssistantToolName; description: string; inputSchema?: Record<string, unknown> }> {
    return Array.from(this.registry.values()).filter((tool) => !context || isAuthorizedForAssistantTool(tool.requiredPermission, context)).map((tool) => ({
      name: tool.name,
      description: tool.description,
      ...(tool.providerInputSchema ? { inputSchema: tool.providerInputSchema } : {}),
    }));
  }

  /** Dispatch one read through its registered schema, authorization and deadline. */
  async executeTool(
    toolName: string,
    args: Record<string, unknown>,
    trustedContext: Omit<AssistantTrustedToolContext, "signal">,
  ): Promise<AssistantToolExecution> {
    const started = Date.now();
    const tool = this.registry.get(toolName as AssistantToolName);
    if (!tool) {
      await this.audit({
        correlationId: trustedContext.correlationId,
        toolName: toolName as AssistantToolName,
        ...readAuditIdentity(toolName as AssistantToolName),
        toolVersion: "v1",
        auditCategory: "assistant_rejected_tool",
        status: "rejected",
        durationMs: Date.now() - started,
        failureCode: "unknown_tool",
      });
      return { toolName, status: "rejected", warning: "The requested business tool is not available." };
    }
    if (containsForbiddenModelArgument(args)) {
      return this.reject(tool, trustedContext, started, "invalid_arguments", "The tool request included unsupported fields.");
    }
    // Identity-shaped model arguments are discarded rather than accepted; the
    // adapter sees only server-derived scope, actor, and permission context.
    const parsedInput = tool.inputSchema.safeParse(stripUntrustedModelIdentity(args));
    if (!parsedInput.success) {
      return this.reject(tool, trustedContext, started, "invalid_arguments", "The tool request could not be validated.", "rejected", safeValidationDiagnostic(parsedInput.error));
    }
    if (!isAuthorizedForAssistantTool(tool.requiredPermission, trustedContext)) {
      return this.reject(tool, trustedContext, started, "unauthorized", "You do not have permission to view that information.", "permission_denied");
    }
    if (!tool.adapter) {
      return this.reject(tool, trustedContext, started, "adapter_missing", "This business tool is not configured yet.");
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), tool.timeoutMs);
    try {
      let rawResult: unknown;
      try {
        rawResult = await this.withToolDeadline(
          tool.adapter.execute(parsedInput.data, { ...trustedContext, signal: controller.signal }),
          controller.signal,
        );
      } catch (error) {
        return this.failedExecution(tool, trustedContext, started, controller.signal.aborted
          ? { category: "timeout", code: "timeout", step: "tool_execution" }
          : this.safeAdapterFailure(error));
      }

      let result: AssistantToolResultEnvelope;
      try {
        result = validateAssistantToolResult(tool, rawResult);
      } catch {
        return this.failedExecution(tool, trustedContext, started, {
          category: "result_validation_failed",
          code: "result_validation_failed",
          step: "result_validation",
        });
      }
      await this.audit({
        correlationId: trustedContext.correlationId,
        toolName: tool.name,
        ...readAuditIdentity(tool.name),
        toolVersion: tool.version,
        auditCategory: tool.auditCategory,
        status: result.status,
        durationMs: Date.now() - started,
        ...(safeOperationalMetadata(tool.name, result) ? { operationalMetadata: safeOperationalMetadata(tool.name, result) } : {}),
        ...(result.status === "not_found" ? { failureCategory: "not_found" as const, failingStep: "core_lookup", coreResultSucceeded: false } : {}),
      });
      return { toolName: tool.name, status: result.status, result, warning: result.warning };
    } finally {
      clearTimeout(timeout);
    }
  }

  private withToolDeadline<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
    return Promise.race([
      operation,
      new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(new Error("tool_timeout")), { once: true })),
    ]);
  }

  private safeAdapterFailure(error: unknown): { category: AssistantToolFailureCategory; code: AssistantToolFailureCode; step: string; coreResultSucceeded: boolean } {
    if (error instanceof AssistantToolExecutionError) {
      return {
        category: error.category,
        code: error.safeCode,
        step: error.failingStep,
        coreResultSucceeded: error.coreResultSucceeded,
      };
    }
    return { category: "adapter_failed", code: "adapter_failed", step: "adapter_execution", coreResultSucceeded: false };
  }

  private async failedExecution(
    tool: AssistantToolDefinition,
    trustedContext: Omit<AssistantTrustedToolContext, "signal">,
    started: number,
    failure: { category: AssistantToolFailureCategory; code: AssistantToolFailureCode; step: string; coreResultSucceeded?: boolean },
  ): Promise<AssistantToolExecution> {
    const timedOut = failure.category === "timeout";
    await this.audit({
      correlationId: trustedContext.correlationId,
      toolName: tool.name,
      ...readAuditIdentity(tool.name),
      toolVersion: tool.version,
      auditCategory: tool.auditCategory,
      status: timedOut ? "timed_out" : "failed",
      durationMs: Date.now() - started,
      failureCode: failure.code,
      failureCategory: failure.category,
      failingStep: failure.step,
      coreResultSucceeded: failure.coreResultSucceeded ?? false,
    });
    return {
      toolName: tool.name,
      status: timedOut ? "timed_out" : "failed",
      warning: tool.name === "analytics.customer_balance"
        ? "Current invoice outstanding is unavailable because the authoritative customer Accounts Receivable read could not be completed. No balance amount is established."
        : timedOut ? "The business lookup timed out. Please try again." : "The business lookup could not be completed.",
      failureCategory: failure.category,
      failureCode: failure.code,
      failingStep: failure.step,
      coreResultSucceeded: failure.coreResultSucceeded ?? false,
    };
  }

  private async reject(
    tool: AssistantToolDefinition,
    trustedContext: Omit<AssistantTrustedToolContext, "signal">,
    started: number,
    failureCode: AssistantToolExecutionAudit["failureCode"],
    warning: string,
    status: AssistantToolExecutionAudit["status"] = "rejected",
    validationDiagnostic?: AssistantToolExecutionAudit["validationDiagnostic"],
  ): Promise<AssistantToolExecution> {
    await this.audit({
      correlationId: trustedContext.correlationId,
      toolName: tool.name,
      ...readAuditIdentity(tool.name),
      toolVersion: tool.version,
      auditCategory: tool.auditCategory,
      status,
      durationMs: Date.now() - started,
      failureCode,
      ...(validationDiagnostic ? { validationDiagnostic } : {}),
      failureCategory: failureCode === "invalid_arguments" ? "invalid_input" : failureCode === "unauthorized" ? "permission_denied" : "adapter_failed",
      failingStep: "request_validation",
      coreResultSucceeded: false,
    });
    return {
      toolName: tool.name,
      status,
      warning,
      failureCategory: failureCode === "invalid_arguments" ? "invalid_input" : failureCode === "unauthorized" ? "permission_denied" : "adapter_failed",
      failureCode,
      failingStep: "request_validation",
      coreResultSucceeded: false,
    };
  }

  private async audit(event: AssistantToolExecutionAudit): Promise<void> {
    try {
      await this.writeAudit(event);
    } catch {
      // Auditing should be persisted by the integration layer, but a transient
      // audit writer failure must not make normal application workflows fail.
    }
  }
}
