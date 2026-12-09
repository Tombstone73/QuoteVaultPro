import type { AssistantConversationDetailRecord } from "./assistantService";
import { orderSearchReadDescriptor } from "./readToolDescriptors";
import { isAuthorizedForAssistantTool } from "./toolRegistry";

const object = (v: unknown): Record<string, unknown> => v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : {};

export const mayReadOrderEvidence = (permissions: readonly string[]) => isAuthorizedForAssistantTool(orderSearchReadDescriptor.requiredPermission, { permissions });

export function containsOrderReadEvidence(conversation: AssistantConversationDetailRecord): boolean {
  return conversation.messages.some(message => message.role === 'assistant' && message.structuredCards?.some(value => {
    const card = object(value);
    return card.title === 'Orders' || card.kind === 'order_summary' || (Array.isArray(card.sourceLinks) && card.sourceLinks.some(link => object(link).entityType === 'order'));
  }));
}
