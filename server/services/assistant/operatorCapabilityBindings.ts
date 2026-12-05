import type { AssistantOperatorSemanticTool as Tool } from './operatorToolExecutor';
import { createOrderPreparationTools } from './orderPreparationTools';
import { createQuoteApplicationTools, createQuoteEditorApplicationTools } from './quoteApplicationTools';
import { createAssistantAttachmentAnalysisTools } from './attachmentAnalysisTools';
import { createProductCloneApplicationTool } from './productCloneApplicationTool';
import { createMaterialCapabilityTools } from './materialCapabilityBindings';
import { createExistingProductCapabilityBinding } from './existingProductCapabilityBinding';
import { operatorAnalysisInputSchema, runOperatorAnalysis } from './operatorAnalysisWorkspace';
import { readInputJsonSchema } from './readToolDescriptor';

export type OperatorCapabilityBinding = {
  tool: Tool;
  kind: 'read' | 'preparation';
  permits(permissions: readonly string[]): boolean;
  /** Scoped read bindings return live configuration choices; never embed tenant values in the catalog. */
  choiceReads?: readonly string[];
  attachmentArgument?: string;
};

/** Portable bindings, assembled once per turn. Never infer grants from a name or a user message. */
export function createOperatorCapabilityBindings(options: { vision: boolean }): OperatorCapabilityBinding[] {
  const staff = 'assistant.internal_staff';
  const requires = (...grants: string[]) => (permissions: readonly string[]) => grants.every(g => permissions.includes(g));
  const order = requires(staff, 'assistant.orders.create');
  const quoteCreate = requires(staff, 'assistant.quotes.create_draft');
  const quoteEdit = requires(staff, 'assistant.quotes.update_draft');
  const prep = (tool: Tool, entityType: string, permits: OperatorCapabilityBinding['permits'], choiceReads?: string[]): OperatorCapabilityBinding => ({ tool: { ...tool, entityType }, kind: 'preparation', permits, choiceReads });
  const read = (tool: Tool, permits: OperatorCapabilityBinding['permits']): OperatorCapabilityBinding => ({ tool, kind: 'read', permits });
  return [
    read({ name: 'analysis.run', description: 'Calculate over an already-authorized current-turn or retained observation using bounded declarative operations. No code, SQL, network or record access.', inputSchema: readInputJsonSchema(operatorAnalysisInputSchema),
      async execute({ arguments: args, context }) {
        try { return { status: 'succeeded', result: { status: 'succeeded', data: runOperatorAnalysis(args, context), provenance: { sourceLinks: [], freshness: { capturedAt: new Date().toISOString() } } } }; }
        catch (error) { return { status: 'rejected', warning: error instanceof Error ? error.message : 'The requested analysis could not be run safely.' }; }
      },
    }, () => true),
    prep(createExistingProductCapabilityBinding(), 'product', requires('assistant.products.update_existing_product'), ['products.get_pricing']),
    ...createMaterialCapabilityTools().map(tool => tool.name === 'materials.prepare_action' ? prep(tool, 'material', requires('assistant.materials.create'), ['materials.lookup']) : read(tool, requires('assistant.materials.create'))),
    ...createAssistantAttachmentAnalysisTools({ vision: options.vision }).map(tool => ({ ...read(tool, requires(staff)), attachmentArgument: 'attachmentId' })),
    ...createOrderPreparationTools().map(tool => tool.name === 'orders.prepare_create' ? prep(tool, 'order', order, ['orders.inspect_configuration', 'orders.inspect_preparation']) : read(tool, order)),
    ...createQuoteApplicationTools().map(tool => tool.name === 'quotes.prepare_create' ? prep(tool, 'quote', quoteCreate, ['quotes.inspect_configuration']) : read(tool, p => quoteCreate(p) || quoteEdit(p))),
    ...createQuoteEditorApplicationTools().map(tool => tool.name === 'quotes.editor_save' ? prep(tool, 'quote', quoteEdit, ['quotes.inspect_editor', 'quotes.inspect_configuration']) : read(tool, quoteEdit)),
    prep(createProductCloneApplicationTool(), 'product', requires('assistant.products.clone_to_inactive_draft')),
  ];
}

/** Report gaps without importing or constructing any retired handler. */
export const nonPortableOperations = [
  { name: 'orders.prepare_from_attachment', grants: ['assistant.orders.create'], reason: 'No structured document correction and review binding.' },
  { name: 'production.intake_line_items', grants: ['assistant.production.intake_line_items'], reason: 'No structured production intake review binding.' },
  { name: 'fulfillment.adjust_physical_readiness', grants: ['assistant.fulfillment.add_note'], reason: 'No structured line and readiness review binding.' },
  { name: 'production.complete_job', grants: ['assistant.production.update_job_status'], reason: 'No structured production completion review binding.' },
  { name: 'products.begin_draft', grants: ['assistant.products.create_inactive_draft'], reason: 'The Product Builder owns an active proposal session and its continuation decisions.' },
  { name: 'products.apply_operations', grants: ['assistant.products.update_inactive_draft'], reason: 'Draft edits require the authoritative active Product Builder proposal.' },
  { name: 'products.preview_draft_pricing', grants: ['assistant.products.update_inactive_draft'], reason: 'Preview requires the current Product Builder draft revision and proposal ID.' },
  { name: 'fulfillment.prepare_pickup', grants: ['assistant.fulfillment.record_pickup'], reason: 'The pickup preview requires a legacy pending action with verified order, line, workspace and quantity.' },
  { name: 'purchasing.prepare_vendor_document', grants: ['assistant.purchasing.attach_vendor_document'], reason: 'Requires the reviewed original identity, verified source checkpoints and versioned purchasing decisions.' },
  { name: 'quotes.plan_internal_notes', grants: ['assistant.quotes.add_internal_note'], reason: 'This composite issues a separate confirmation token during planning rather than a turn-bound proposal for GO.' },
] as const;
