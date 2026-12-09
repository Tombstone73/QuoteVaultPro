import { hasOperationalEventScope, recordOperationalDependency, type OperationalEventOrigin } from './operationalDependencyEvents';

export const pendingQuoteApproval = (status?: string | null) => status === 'pending_approval';

export function stageQuoteApprovalTransition(input: {
  organizationId: string; quoteId: string; previousStatus?: string | null; nextStatus?: string | null;
  origin: OperationalEventOrigin;
}): void {
  if (pendingQuoteApproval(input.previousStatus) === pendingQuoteApproval(input.nextStatus) || !hasOperationalEventScope()) return;
  recordOperationalDependency({ organizationId: input.organizationId, entityId: input.quoteId,
    dependencies: ['quotes.approvals'], origin: input.origin });
}
