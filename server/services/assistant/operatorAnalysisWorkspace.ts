import type { AssistantOperatorTrustedContext } from './operatorRuntime';
import { analyzeReleasedRows, type ReleasedDataset } from '../reporting/rowAnalysis';
export { analysisInputSchema as operatorAnalysisInputSchema } from '../reporting/rowAnalysis';

export function releasedObservation(context: AssistantOperatorTrustedContext): ReleasedDataset {
  return ({ source, toolName }) => {
    const observations = source === 'current_turn' ? context.analysisObservations : context.task?.trustedObservations;
    const observation = [...(observations ?? [])].reverse().find(item => item.toolName === toolName);
    return observation && ('data' in observation ? observation.data : observation.result?.data);
  };
}

export const runOperatorAnalysis = (input: unknown, context: AssistantOperatorTrustedContext) => analyzeReleasedRows(input, releasedObservation(context));
