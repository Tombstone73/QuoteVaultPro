import { existingProductEditOperationsSchema, existingProductEditProviderInputSchema, existingProductEditValidationDetails } from './existingProductEditContract';
import { ExistingProductEditError, existingProductEditService } from './existingProductEditService';
import { existingProductIdForMutation } from './trustedProductState';
import type { AssistantOperatorSemanticTool } from './operatorToolExecutor';

export function createExistingProductCapabilityBinding(): AssistantOperatorSemanticTool {
  return { name: 'products.apply_existing_operations', entityType: 'product',
    description: 'Prepare a protected edit to one resolved existing Product. Inspect its current configuration and option choices first. Provide supported business operations only. A proposal requires human GO; publication is separate.', inputSchema: existingProductEditProviderInputSchema,
    async execute({ arguments: args, context }) {
      const parsed = existingProductEditOperationsSchema.safeParse(args);
      if (!parsed.success) {
        const details = existingProductEditValidationDetails(parsed.error);
        const op = Array.isArray(args.operations) && args.operations[0]?.op;
        return { status: 'rejected', warning: 'Existing-product edits require one or more supported business operations.', failureCategory: 'argument_validation', failureCode: 'invalid_arguments', failingStep: 'ExistingProductEditOperations', validationSchema: 'ExistingProductEditOperations', validationIssuePaths: details.paths, validationIssueCodes: details.codes, ...(typeof op === 'string' && /^[a-z][a-z0-9_]{0,79}$/.test(op) && { operationType: op }) };
      }
      const operationType = parsed.data.operations[0]?.op;
      try {
        const productId = existingProductIdForMutation(context);
        if (!productId) return { status: 'rejected', warning: 'Resolve exactly one existing product before preparing an edit.', failureCategory: 'entity_resolution', failureCode: 'existing_product_target_unresolved', failingStep: 'existing_product_resolution', operationType };
        const target = { organizationId: context.scope.organizationId, productId };
        if (!await existingProductEditService.trustedContext(target)) return { status: 'rejected', warning: 'The resolved existing product is no longer available for editing.', failureCategory: 'entity_resolution', failureCode: 'existing_product_not_found', failingStep: 'existing_product_resolution', operationType };
        const proposal = await existingProductEditService.buildProposal({ ...target, operations: parsed.data });
        const summary = proposal.changes.map(change => `${change.field}: ${change.before} → ${change.after}`).join('; ');
        const link = { label: proposal.productName, href: `/products/${encodeURIComponent(proposal.productId)}/edit`, entityType: 'product' as const, entityId: proposal.productId };
        return { status: 'succeeded', result: { status: 'succeeded', data: { response: `Prepared protected existing-product edit: ${summary}. GO is required before any change.`, taskDomain: 'products', targetType: 'existing_product' }, provenance: { sourceLinks: [link], freshness: { capturedAt: new Date().toISOString() } } }, presentation: { cards: [{ kind: 'action_proposal', title: `Review existing product edit: ${proposal.productName}`, summary: `${summary}. No change has been made; GO is required.`, sourceLinks: [{ ...link, label: `Open ${proposal.productName}` }], plan: { action: 'products.update_existing_product', productId: proposal.productId, operations: parsed.data.operations, proposalFingerprint: proposal.fingerprint } } as any] } };
      } catch (error) {
        return { status: 'rejected', warning: error instanceof ExistingProductEditError ? error.message : 'The existing product could not be prepared for editing.', failureCategory: error instanceof ExistingProductEditError ? 'business_validation' : 'operation_preparation', failureCode: error instanceof ExistingProductEditError ? error.code : 'existing_product_preparation_failed', failingStep: 'existing_product_proposal', operationType };
      }
    },
  };
}
