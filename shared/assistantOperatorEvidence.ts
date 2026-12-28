/** Server-authored continuity stored with the turn, not part of the browser
 * API or an execution contract. Never put raw documents or plan tokens here. */
export type NativeHistoryCheck =
  | { kind: 'blocked' } | {kind: 'catalog'; digest: string}
  | {kind: 'catalogEntries'; entries: {id:string; digest:string}[]; includesSchemas?:true}
  | {kind:'nativeRead'; operation:string; receipt:unknown}
  | { kind: 'review'; operation: string; proposalId: string }
  | { kind: 'inspect'; operation: string; digest: string };

export type AssistantOperatorEvidence = ({ version: 1 } | {version: 2; nativeChecks: NativeHistoryCheck[] } | {version: 3 }) & {
  attachmentAction?: {kind:'inspect';attachmentId:string};
  /** Server-authored continuation lineage. The receipt itself stays with the execution. */
  continuation?: { planId: string; objectiveTurnId: string; depth: number };
  awaitingObjectiveInput?: true;
  objectiveTurnId?: string;
  /** This turn's provider received only the authorized/redacted conversation projection. */
  projectedHistory?: true;
  /** Prior authorized turns eligible to supply continuity to this response. */
  historyDependencies?: string[];
  orderPriceComparisons?: {orderKey:string; line:number; revision:string; printedTotalCents?:number}[];
  authority: string;
  attachmentIds: string[];
  observations: { toolName: string; data: unknown; capturedAt: string; warning?: string }[];
};
