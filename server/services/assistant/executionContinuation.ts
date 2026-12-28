import { assistantSourceLinkSchema, type AssistantSourceLink } from "@shared/assistantContracts";
import type { ExecutionCommandResult, ExecutionPlanRecord } from "./execution/types";
import { nativeReviewAction } from "./execution/nativeOperationReview";

export const continuationRequestPrefix = "execution-followup:";
export const maxExecutionContinuations = 8;

export function canContinueExecution(plan: ExecutionPlanRecord) {
  return !!plan.turnId && ["succeeded", "partially_failed", "failed"].includes(plan.status);
}

const asRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

function recordLinks(details: Record<string, unknown>): AssistantSourceLink[] {
  const candidates = Array.isArray(details.sourceLinks) ? details.sourceLinks.slice(0, 10) : [];
  for (const record of Object.values(details).slice(0, 20).map(asRecord)) {
    const href = record.sourceLink ?? record.editorLink ?? record.href;
    if (typeof href === "string") candidates.push({ label: "Open record", href });
  }
  const links = new Map<string, AssistantSourceLink>();
  for (const candidate of candidates) {
    const parsed = assistantSourceLinkSchema.safeParse(candidate);
    if (!parsed.success) continue;
    const { href } = parsed.data;
    if (!/^\/[a-z][a-z\d-]*(?:\/|\?|$)/i.test(href) || /[\\\s]|^\/api(?:\/|$)|[?&][^=]*(?:token|secret|signature|key)=/i.test(href)) continue;
    links.set(href, parsed.data);
    if (links.size === 10) break;
  }
  return Array.from(links.values());
}

export function protectedExecutionTarget(plan: ExecutionPlanRecord) {
  const review = asRecord(plan.sanitizedArguments);
  const native = plan.commandName === nativeReviewAction;
  const operation = native && typeof review.operation === "string" ? review.operation : plan.commandName;
  const input = native ? asRecord(asRecord(review.snapshot).input) : review;
  return { operation, input };
}

export function approvedExecutionEvidence(plan: ExecutionPlanRecord, receipt: ExecutionCommandResult) {
  const { operation, input } = protectedExecutionTarget(plan);
  const targets = Object.fromEntries(Object.entries(input).filter(([key, value]) =>
    /^[a-z][a-zA-Z]*Id$/.test(key) && !/user|token|credential|secret|paymentintent/i.test(key) &&
    typeof value === "string" && /^[a-z\d][a-z\d:_-]{0,127}$/i.test(value)).slice(0, 16));
  const links = recordLinks(asRecord(receipt.details));
  return {
    operation, input, links,
    observation: {
      toolName: "approved_execution",
      capturedAt: new Date(plan.updatedAt).toISOString(),
      data: { operation, status: receipt.status, summary: receipt.summary.slice(0, 2000), targets, links,
        steps: receipt.steps.slice(0, 20).map(step => ({ status: step.status, summary: step.summary.slice(0, 500) })) },
    },
  };
}
