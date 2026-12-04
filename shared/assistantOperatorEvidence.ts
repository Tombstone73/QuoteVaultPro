/** Server-authored continuity stored with the turn, not part of the browser
 * API or an execution contract. Never put raw documents or plan tokens here. */
export type AssistantOperatorEvidence = {
  version: 1;
  authority: string;
  attachmentIds: string[];
  observations: { toolName: string; data: unknown; capturedAt: string; warning?: string }[];
};
