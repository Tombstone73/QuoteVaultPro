import type { AssistantConversationDetailRecord } from './assistantService';
import type { AssistantOperatorTask } from './operatorTaskContext';
import { assistantToolRegistry, isAuthorizedForAssistantTool } from './toolRegistry';

const record = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const definitions = Array.from(assistantToolRegistry.values());

/** Check the whole history before releasing any part: a cardless later turn,
 * user reply, or task summary can repeat facts from a previous tool. */
export function mayReplayRegisteredReads(conversation: AssistantConversationDetailRecord, task: AssistantOperatorTask | null, permissions: readonly string[], title: (toolName: string) => string): boolean {
  const finance = isAuthorizedForAssistantTool('finance_read', { permissions });
  const allReadPolicies = definitions.every(tool => isAuthorizedForAssistantTool(tool.requiredPermission, { permissions }));
  // The repository returns at most 500 messages. Missing ancestors can carry
  // a different authority classification from the retained suffix.
  if (!allReadPolicies && conversation.messages.length >= 500) return false;
  function allowed(name: string, value: unknown) {
    const tool = definitions.find(entry => entry.name === name);
    if (!tool || !isAuthorizedForAssistantTool(tool.requiredPermission, { permissions })) return false;
    const data = record(value);
    if (!finance && name === 'orders.get_summary' && ('orderTotal' in record(data.operational) || data.invoice != null)) return false;
    if (!finance && name === 'orders.get_due_summary' && Array.isArray(data.orders) && data.orders.some(item => 'orderTotal' in record(item))) return false;
    return true;
  }
  for (const message of conversation.messages) {
    if (message.role !== 'assistant') continue;
    // Older planner/continuation responses can be prose without the Operator
    // read-result cards. Missing origin is not evidence of a public answer.
    if (!allReadPolicies && message.provider !== 'operator_runtime' && !message.structuredCards?.length) return false;
    for (const value of message.structuredCards ?? []) {
      const card = record(value);
      if ((record(card.details).reviewKind === 'vendor_purchasing' || String(record(card.plan).action ?? '').startsWith('purchasing.')) &&
        (!permissions.includes('assistant.internal_staff') || !permissions.includes('assistant.purchasing.attach_vendor_document'))) return false;
      if (['tool_warning', 'permission_denied', 'not_found'].includes(String(card.kind)) && card.details == null && Array.isArray(card.sourceLinks) && !card.sourceLinks.length) continue;
      const sources = definitions.filter(tool => title(tool.name) === card.title);
      if (!sources.length) {
        if (card.toolStatus === 'succeeded' || card.toolStatus === 'partial') return false;
        continue;
      }
      // A generic legacy title can represent pricing as well as several
      // ordinary reads. Only a registered result shape can narrow its source.
      if (sources.some(tool => !allowed(tool.name, card.details))) {
        if (sources.length === 1) return false;
        const matched = sources.filter(tool => tool.resultSchema.safeParse(card.details).success);
        if (!matched.length || matched.some(tool => !allowed(tool.name, card.details))) return false;
      }
    }
  }
  if (!task) return true;
  if (!allReadPolicies && task.workingSummary && !conversation.messages.some(message => message.role === 'assistant')) return false;
  const observations = task.semanticChanges.trustedReadObservations;
  if (observations !== undefined && (!Array.isArray(observations) || !observations.every(item => {
    const { toolName, data } = record(item);
    if (toolName === 'analysis.run' || toolName === 'web.open' || toolName === 'web.search') return true; // other reads feeding analysis are checked independently
    return typeof toolName === 'string' && allowed(toolName, data);
  }))) return false;
  const recent = task.semanticChanges.recentOperatorOperations;
  if (recent !== undefined && (!Array.isArray(recent) || recent.some(name => typeof name !== 'string' || definitions.some(tool => tool.name === name && !allowed(name, undefined))))) return false;
  // Orphaned prose snapshots have no original response against which to
  // establish lineage. Do not release them on the strength of their text.
  const snapshot = task.semanticChanges.recentCompletedOperatorTurn;
  if (snapshot && !allReadPolicies && !conversation.messages.some(message => message.role === 'assistant' && message.content === record(snapshot).response)) return false;
  return true;
}
