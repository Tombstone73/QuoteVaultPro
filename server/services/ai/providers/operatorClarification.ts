import { assistantOperatorDecisionSchema, cleanOperatorDecisionSchema } from "../../assistant/operatorRuntime";
import { validateMaterialPartialCandidate } from "../../assistant/materialPendingReview";
import { AiProviderResponseError } from "./AiProviderAdapter";

const object = (properties: Record<string, unknown>, required = Object.keys(properties)) => ({ type: "object", additionalProperties: false, properties, required });
const text = { type: "string" };
const span = object({ start: { type: "integer", minimum: 0 }, end: { type: "integer", minimum: 1 } });
const sourced = object({ value: text, span });

export const genericClarificationFunction = {
  name: "operator_ask_user",
  description: "Ask a question and wait for the user. Call alone. Does not authorize or execute an operation.",
  parameters: object({ question: text, missingInformation: { type: "array", items: text, minItems: 1, maxItems: 12 } }),
};

export const clarificationFunction = {
  name: "operator_ask_user",
  description: "Ask one necessary business question and wait for the user. Call alone. This does not execute, prepare or authorize any application operation. Material confirmation fields require exact spans from the original goal.",
  parameters: object({
    question: text, missingInformation: { type: "array", items: text, minItems: 1, maxItems: 12 },
    clarification: object({ kind: { type: "string", enum: ["binary_confirmation", "single_field"] } }),
    materialCandidate: object({ familyName: sourced, dimension: object({ key: text, displayName: sourced }), colors: { type: "array", items: sourced }, supplier: sourced, price: object({ amount: { type: "number" }, unit: text, span }), sku: { type: "null" } }),
  }, ["question", "missingInformation"]),
};

/** A wire projection, not an application operation. Server schemas remain authoritative. */
export function decodeClarification(args: Record<string, unknown>, source: string | undefined, count: number, generic = false): string {
  if (generic && Object.keys(args).some(key => key !== "question" && key !== "missingInformation")) {
    throw new AiProviderResponseError({ kind: "malformed_response", message: "Invalid native clarification." });
  }
  const parsed = (generic ? cleanOperatorDecisionSchema : assistantOperatorDecisionSchema).safeParse({ ...args, kind: "ask_user" });
  if (count !== 1 || source === undefined || "kind" in args || "workingSummary" in args || !parsed.success || parsed.data.kind !== "ask_user"
    || ("materialCandidate" in parsed.data && parsed.data.materialCandidate && !validateMaterialPartialCandidate(parsed.data.materialCandidate, source))) {
    throw new AiProviderResponseError({ kind: "malformed_response", message: "Invalid native clarification." });
  }
  return JSON.stringify(parsed.data);
}
