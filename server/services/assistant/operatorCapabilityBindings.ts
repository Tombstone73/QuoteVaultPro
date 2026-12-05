import type { AssistantOperatorSemanticTool as Tool } from './operatorToolExecutor';
import { createOrderPreparationTools } from './orderPreparationTools';
import { createQuoteApplicationTools, createQuoteEditorApplicationTools } from './quoteApplicationTools';
import { createAssistantAttachmentAnalysisTools } from './attachmentAnalysisTools';
import { createProductCloneApplicationTool } from './productCloneApplicationTool';
import { createMaterialCapabilityTools } from './materialCapabilityBindings';
import { createExistingProductCapabilityBinding } from './existingProductCapabilityBinding';
import { operatorAnalysisInputSchema, runOperatorAnalysis } from './operatorAnalysisWorkspace';
import { readInputJsonSchema } from './readToolDescriptor';
import type { StaffOperationRegistry } from '../../operations';
import { quoteConfiguration, quoteEditorState } from '../../operations/quoteChoices';

export type OperatorCapabilityBinding = {
  tool: Tool;
  kind: 'read' | 'preparation';
  permits(permissions: readonly string[]): boolean;
  /** Scoped read bindings return live configuration choices; never embed tenant values in the catalog. */
  choiceReads?: readonly string[];
  attachmentArgument?: string;
};

/** Portable bindings, assembled once per turn. Never infer grants from a name or a user message. */
export function createOperatorCapabilityBindings(options: { vision: boolean; staffOperations?: StaffOperationRegistry }): OperatorCapabilityBinding[] {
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
    ...createQuoteApplicationTools().flatMap(tool => tool.name === 'quotes.prepare_create' ? [prep(tool, 'quote', quoteCreate, [quoteConfiguration.id])]
      : options.staffOperations?.implementsRead(quoteConfiguration) ? [] : [read(tool, p => quoteCreate(p) || quoteEdit(p))]),
    ...createQuoteEditorApplicationTools().flatMap(tool => tool.name === 'quotes.editor_save' ? [prep(tool, 'quote', quoteEdit, [quoteEditorState.id, quoteConfiguration.id])]
      : options.staffOperations?.implementsRead(quoteEditorState) ? [] : [read(tool, quoteEdit)]),
    prep(createProductCloneApplicationTool(), 'product', requires('assistant.products.clone_to_inactive_draft')),
  ];
}
