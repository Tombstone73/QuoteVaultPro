import { cleanOperatorDecisionSchema } from "../../assistant/operatorRuntime";
import { AiProviderResponseError } from "./AiProviderAdapter";

const object = (properties: Record<string, unknown>, required = Object.keys(properties)) => ({ type: "object", additionalProperties: false, properties, required });
const text = { type: "string" };

export const clarificationFunction = {
  name: "operator_ask_user",
  description: "Ask a question and wait for the user. Call alone. Does not authorize or execute an operation.",
  parameters: object({ question: text, missingInformation: { type: "array", items: text, minItems: 1, maxItems: 12 } }),
};

/** A wire projection, not an application operation. Server schemas remain authoritative. */
export function decodeClarification(args: Record<string, unknown>, allowed: boolean | undefined, count: number): string {
  if (Object.keys(args).some(key => key !== "question" && key !== "missingInformation")) {
    throw new AiProviderResponseError({ kind: "malformed_response", message: "Invalid native clarification." });
  }
  const parsed = cleanOperatorDecisionSchema.safeParse({ ...args, kind: "ask_user" });
  if (count !== 1 || !allowed || !parsed.success || parsed.data.kind !== "ask_user") {
    throw new AiProviderResponseError({ kind: "malformed_response", message: "Invalid native clarification." });
  }
  return JSON.stringify(parsed.data);
}
