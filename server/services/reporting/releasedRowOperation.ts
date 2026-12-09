import { defineStaffRead, StaffOperationError } from '../../operations';
import { analyzeReleasedRows, analysisInputSchema } from './rowAnalysis';

export const releasedRowAnalysis = defineStaffRead({
  id: 'analysis.run', description: 'Filter, group, calculate and summarize rows already released to this workspace. No record lookup, code execution or external access.',
  input: analysisInputSchema, transports: [{ method: 'GET', path: '/api/ai-reports/:reportId' }],
  available: () => true, authorize: () => {}, retainProjection: true,
  // This operation introduces no independent data authority. The source read
  // remains responsible for releasing rows and its own history receipt.
  evidence: { version: 1, capture: () => ({ view: 0, rows: [] }), reauthorize: async (_actor, p) => p.view === 0 && !p.rows.length },
  read(actor, input) {
    if (!actor.releasedDataset) throw new StaffOperationError(400, 'No released dataset is available.');
    try { return analyzeReleasedRows(input, actor.releasedDataset); }
    catch { throw new StaffOperationError(400, 'The selected rows cannot be analyzed with this program.'); }
  },
});
