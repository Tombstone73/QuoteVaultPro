import type { AssistantOperatorSemanticTool as Tool } from './operatorToolExecutor';
import { createOrderPreparationTools } from './orderPreparationTools';
import { createQuoteApplicationTools, createQuoteEditorApplicationTools } from './quoteApplicationTools';
import { createPurchaseOrderAttachmentTool } from './purchaseOrderAttachmentTool';
import { createAssistantAttachmentAnalysisTools } from './attachmentAnalysisTools';
import { createProductionCompletionTool } from './productionCompletionTool';
import { createPhysicalReadinessTool } from './physicalReadinessTool';
import { createProductCloneApplicationTool } from './productCloneApplicationTool';
import { productionIntakeBinding } from './productionIntakeBinding';
import { createMaterialCapabilityTools } from './materialCapabilityBindings';
import { createExistingProductCapabilityBinding } from './existingProductCapabilityBinding';
import { operatorAnalysisInputSchema, runOperatorAnalysis } from './operatorAnalysisWorkspace';
import { readInputJsonSchema } from './readToolDescriptor';

export type OperatorCapabilityBinding = {
  tool: Tool;
  kind: 'read' | 'preparation';
  permits(permissions: readonly string[]): boolean;
  /** Some preparations are only exposed via application.operations on legacy turns. */
  legacyDirect?: boolean;
  /** Scoped read bindings return live configuration choices; never embed tenant values in the catalog. */
  choiceReads?: readonly string[];
  cleanExclusion?: string;
  attachmentArgument?: string;
};

/** Portable bindings, assembled once per turn. Never infer grants from a name or a user message. */
export function createOperatorCapabilityBindings(options: { vision: boolean; message?: string }): OperatorCapabilityBinding[] {
  const staff = 'assistant.internal_staff';
  const requires = (...grants: string[]) => (permissions: readonly string[]) => grants.every(g => permissions.includes(g));
  const order = requires(staff, 'assistant.orders.create');
  const quoteCreate = requires(staff, 'assistant.quotes.create_draft');
  const quoteEdit = requires(staff, 'assistant.quotes.update_draft');
  const prep = (tool: Tool, entityType: string, permits: OperatorCapabilityBinding['permits'], legacyDirect = true, choiceReads?: string[]): OperatorCapabilityBinding => ({ tool: { ...tool, entityType }, kind: 'preparation', permits, legacyDirect, choiceReads });
  const read = (tool: Tool, permits: OperatorCapabilityBinding['permits']): OperatorCapabilityBinding => ({ tool, kind: 'read', permits, legacyDirect: true });
  return [
    read({ name: 'analysis.run', description: 'Calculate over an already-authorized current-turn or retained observation using bounded declarative operations. No code, SQL, network or record access.', inputSchema: readInputJsonSchema(operatorAnalysisInputSchema),
      async execute({ arguments: args, context }) {
        try { return { status: 'succeeded', result: { status: 'succeeded', data: runOperatorAnalysis(args, context), provenance: { sourceLinks: [], freshness: { capturedAt: new Date().toISOString() } } } }; }
        catch (error) { return { status: 'rejected', warning: error instanceof Error ? error.message : 'The requested analysis could not be run safely.' }; }
      },
    }, () => true),
    prep(createExistingProductCapabilityBinding(), 'product', requires('assistant.products.update_existing_product'), true, ['products.get_pricing']),
    ...createMaterialCapabilityTools().map(tool => tool.name === 'materials.prepare_action' ? prep(tool, 'material', requires('assistant.materials.create'), true, ['materials.lookup']) : read(tool, requires('assistant.materials.create'))),
    ...createAssistantAttachmentAnalysisTools({ vision: options.vision }).map(tool => ({ ...read(tool, requires(staff)), attachmentArgument: 'attachmentId' })),
    ...createOrderPreparationTools().map(tool => tool.name === 'orders.prepare_create' ? prep(tool, 'order', order, true, ['orders.inspect_configuration', 'orders.inspect_preparation']) : read(tool, order)),
    { ...prep(createPurchaseOrderAttachmentTool(options.message ?? ''), 'purchase_order', order), cleanExclusion: 'This adapter derives product and pricing corrections from turn text rather than structured staff decisions.' },
    ...createQuoteApplicationTools().map(tool => tool.name === 'quotes.prepare_create' ? prep(tool, 'quote', quoteCreate, true, ['quotes.inspect_configuration']) : read(tool, p => quoteCreate(p) || quoteEdit(p))),
    ...createQuoteEditorApplicationTools().map(tool => tool.name === 'quotes.editor_save' ? prep(tool, 'quote', quoteEdit, true, ['quotes.inspect_editor', 'quotes.inspect_configuration']) : read(tool, quoteEdit)),
    prep(createProductCloneApplicationTool(), 'product', requires('assistant.products.clone_to_inactive_draft'), false),
    ...([
      [productionIntakeBinding(), 'Intake proposal issuance depends on a legacy instruction phrase check.'],
      [createPhysicalReadinessTool(), 'Line, quantity, override and reason are bound using a legacy instruction parser.'],
      [createProductionCompletionTool(), 'Completion proposal issuance depends on an exact legacy completion phrase.'],
    ] as const).map(([tool, cleanExclusion]) => ({ ...prep(tool, 'order', requires(...tool.action!.requiredPermissions), false), cleanExclusion })),
  ];
}

/** These legacy entries cannot be assembled at all without their specific turn services/state. */
export const nonPortableOperations = [
  { name: 'products.begin_draft', grants: ['assistant.products.create_inactive_draft'], reason: 'The Product Builder owns an active proposal session and its continuation decisions.' },
  { name: 'products.apply_operations', grants: ['assistant.products.update_inactive_draft'], reason: 'Draft edits require the authoritative active Product Builder proposal.' },
  { name: 'products.preview_draft_pricing', grants: ['assistant.products.update_inactive_draft'], reason: 'Preview requires the current Product Builder draft revision and proposal ID.' },
  { name: 'fulfillment.prepare_pickup', grants: ['assistant.fulfillment.record_pickup'], reason: 'The pickup preview requires a legacy pending action with verified order, line, workspace and quantity.' },
  { name: 'purchasing.prepare_vendor_document', grants: ['assistant.purchasing.attach_vendor_document'], reason: 'Requires the reviewed original identity, verified source checkpoints and versioned purchasing decisions.' },
  { name: 'quotes.plan_internal_notes', grants: ['assistant.quotes.add_internal_note'], reason: 'This composite issues a separate confirmation token during planning rather than a turn-bound proposal for GO.' },
] as const;
