import type { AssistantOperatorObservation, AssistantOperatorTrustedContext } from './operatorRuntime';

/** Native adapter contract. createCleanCapabilityGateway is the sole dispatcher. */
export type AssistantOperatorSemanticTool = {
  name: string;
  description: string;
  inputSchema?: Record<string, unknown>;
  entityType?: string;
  execute(input: { arguments: Record<string, unknown>; context: AssistantOperatorTrustedContext }): Promise<Omit<AssistantOperatorObservation, 'step' | 'toolName'>>;
};
