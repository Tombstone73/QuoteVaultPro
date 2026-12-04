import { z } from 'zod';
import { AssistantOrchestrationService, type AssistantToolExecutionAudit } from './orchestration';
import { createStage2AssistantToolAdapters } from './assistantToolAdapters';
import { assistantToolRegistry, isAuthorizedForAssistantTool } from './toolRegistry';
import { createApplicationOperationTools } from './applicationOperationTools';
import { createOperatorCapabilityBindings, nonPortableOperations, type OperatorCapabilityBinding } from './operatorCapabilityBindings';
import type { AssistantOperatorToolExecutor, AssistantOperatorTrustedContext } from './operatorRuntime';
import { readInputJsonSchema } from './readToolDescriptor';
import { canonicalCapabilityRegistry } from './canonicalCapabilityRegistry';

const name = z.string().min(1).max(120);
const discover = z.object({ query: z.string().max(120).optional(), offset: z.number().int().min(0).max(10000).optional(), limit: z.number().int().min(1).max(30).optional() }).strict();
const inspect = z.object({ operation: name }).strict();
const dispatch = inspect.extend({ arguments: z.record(z.unknown()) });
const doors = [
  { name: 'application.discover', description: 'Find authorized reads and review-only preparations by domain, name or description. Omit query to browse; use nextOffset for more.', inputSchema: readInputJsonSchema(discover) },
  { name: 'application.inspect', description: 'Inspect one operation by exact name for business inputs, choices and review requirements. Inspection does not run it.', inputSchema: readInputJsonSchema(inspect) },
  { name: 'application.dispatch', description: 'Call an authorized read or prepare a review by exact operation name, with business arguments matching its inspected schema. Cannot execute GO.', inputSchema: readInputJsonSchema(dispatch) },
];

/** An operation has one source of execution and inspection. Only generic doors are provider functions. */
export function createCleanCapabilityGateway(options: {
  vision: boolean; message?: string; writeAudit?: (event: AssistantToolExecutionAudit) => void | Promise<void>;
  bindings?: typeof createOperatorCapabilityBindings;
}): AssistantOperatorToolExecutor {
  const reads = new AssistantOrchestrationService(createStage2AssistantToolAdapters(), options.writeAudit);
  const assembled = (options.bindings ?? createOperatorCapabilityBindings)(options);
  const bindings = assembled.filter(b => !b.cleanExclusion);
  const [description, preparation] = createApplicationOperationTools(bindings.filter(b => b.kind === 'preparation').map(b => b.tool));
  type Context = AssistantOperatorTrustedContext;
  type Operation = { name: string; description: string; kind: OperatorCapabilityBinding['kind']; permitted(ctx: Context): boolean;
    inspect(ctx: Context): Promise<Record<string, unknown>>; execute(args: Record<string, unknown>, ctx: Context): ReturnType<AssistantOperatorToolExecutor['execute']> };
  const operations = new Map<string, Operation>();
  function register(op: Operation) {
    if (operations.has(op.name) || doors.some(d => d.name === op.name)) throw new Error(`Duplicate capability binding: ${op.name}`);
    operations.set(op.name, op);
  }
  for (const def of Array.from(assistantToolRegistry.values())) register({ name: def.name, description: def.description, kind: 'read',
    permitted: ctx => isAuthorizedForAssistantTool(def.requiredPermission, ctx),
    inspect: async () => ({ inputSchema: def.providerInputSchema ?? readInputJsonSchema(def.inputSchema), confirmation: 'not_required', ...(def.readSemantics && { coverage: def.readSemantics }) }),
    execute: (args, ctx) => reads.executeTool(def.name, args, ctx),
  });
  for (const { tool, kind, permits, choiceReads, attachmentArgument } of bindings) {
    const operation = tool.action?.operation ?? tool.name;
    register({ name: operation, description: tool.description, kind,
      permitted: ctx => permits(ctx.permissions) && (tool.action?.requiredPermissions ?? []).every(p => ctx.permissions.includes(p)) && (tool.conditionalPreparation?.requiredPermissions ?? []).every(p => ctx.permissions.includes(p)) && (!tool.action || !!tool.conditionalPreparation || tool.action.contextAvailable(ctx)),
      inspect: async ctx => {
        const details = kind === 'preparation' ? (await description.execute({ context: ctx, arguments: { operation } })).result?.data as Record<string, unknown> : { inputSchema: tool.inputSchema, confirmation: 'not_required' };
        const { nextTool: _legacyDoor, ...contract } = details;
        return { ...contract, ...(choiceReads && { choiceReads: choiceReads.filter(id => operations.get(id)?.permitted(ctx)) }) };
      },
      execute: async (args, context) => {
        if (attachmentArgument && (typeof args[attachmentArgument] !== 'string' || !context.activeAttachmentIds?.includes(args[attachmentArgument] as string))) {
          return { toolName: operation, status: 'rejected', warning: 'Select an active attachment from this conversation.' };
        }
        return { toolName: operation, ...(kind === 'preparation' ? await preparation.execute({ context, arguments: { operation, arguments: args } }) : await tool.execute({ context, arguments: args })) };
      },
    });
  }
  return {
    catalog: () => doors,
    async execute({ toolName, arguments: args, context }) {
      const rejected = { toolName, status: 'rejected' as const, warning: 'The operation is unavailable or the gateway arguments are invalid.' };
      const success = (data: Record<string, unknown>) => ({ toolName, status: 'succeeded' as const, result: { status: 'succeeded' as const, data } });
      if (!context.permissions.includes('assistant.internal_staff')) return { toolName, status: 'permission_denied' };
      if (toolName === 'application.discover') {
        const parsed = discover.safeParse(args);
        if (!parsed.success) return rejected;
        const { query = '', offset = 0, limit = 20 } = parsed.data;
        const terms = query.toLowerCase().split(/[\s./_-]+/).filter(Boolean);
        const matches = Array.from(operations.values()).filter(op => op.permitted(context) && terms.every(t => `${op.name} ${op.description}`.toLowerCase().includes(t)));
        const exclusions = [
          ...assembled.filter(b => b.cleanExclusion && b.permits(context.permissions)).map(b => ({ name: b.tool.action?.operation ?? b.tool.name, reason: b.cleanExclusion! })),
          ...nonPortableOperations.filter(b => b.grants.every(p => context.permissions.includes(p))).map(({ name, reason }) => ({ name, reason })),
        ];
        const represented = new Set([...Array.from(operations.keys()), ...exclusions.map(e => e.name)]);
        // UI and execution commands are inventory, never implied callable adapters.
        const adapterGaps = canonicalCapabilityRegistry.filter(c => c.source === 'ui_compatibility' && c.sourceId && !represented.has(c.sourceId) && c.aiEligibility !== 'hard_denied' && c.parityStatus !== 'deliberately_ai_ineligible' && c.requiredGrant && context.permissions.includes(c.requiredGrant))
          .map(c => ({ name: c.sourceId!, reason: 'No structured preparation binding for this staff operation.' }));
        const gaps = [...exclusions, ...adapterGaps].filter(e => terms.every(t => `${e.name} ${e.reason}`.toLowerCase().includes(t)));
        const total = matches.length;
        return success({ operations: matches.slice(offset, offset + limit).map(({ name, description, kind }) => ({ name, description, kind })), total, nextOffset: offset + limit < Math.max(total, gaps.length) ? offset + limit : null, unavailable: gaps.slice(offset, offset + limit) });
      }
      if (toolName !== 'application.inspect' && toolName !== 'application.dispatch') return rejected;
      const op = typeof args.operation === 'string' && operations.get(args.operation);
      if (!op || !op.permitted(context)) return rejected;
      if (toolName === 'application.inspect') return inspect.safeParse(args).success ? success({ name: op.name, kind: op.kind, description: op.description, ...await op.inspect(context) }) : rejected;
      const parsed = dispatch.safeParse(args);
      return parsed.success ? op.execute(parsed.data.arguments, context) : rejected;
    },
  };
}
