import { z } from 'zod';
import { AssistantOrchestrationService, type AssistantToolExecutionAudit } from './orchestration';
import { createStage2AssistantToolAdapters } from './assistantToolAdapters';
import { assistantToolRegistry, isAuthorizedForAssistantTool } from './toolRegistry';
import { createOperatorCapabilityBindings, type OperatorCapabilityBinding } from './operatorCapabilityBindings';
import type { AssistantOperatorToolExecutor, AssistantOperatorTrustedContext } from './operatorRuntime';
import { readInputJsonSchema } from './readToolDescriptor';
import { StaffInputValidationError, StaffOperationError, type StaffOperationActor, type StaffOperationRegistry } from '../../operations';
import { makeNativeOperationCard } from './execution/nativeOperationReview';
import type { NativeHistoryCheck } from '@shared/assistantOperatorEvidence';
import { captureCatalogCheck, captureInspectCheck } from './nativeHistoryAuthority';
import { releasedObservation } from './operatorAnalysisWorkspace';
import { documentImages, type WithDocumentImages } from '../ai/documentImages';

const name = z.string().min(1).max(120);
const discover = z.object({ query: z.string().max(120).optional(), offset: z.number().int().min(0).max(10000).optional(), limit: z.number().int().min(1).max(30).optional() }).strict();
const inspect = z.object({ operation: name }).strict();
const dispatch = inspect.extend({ arguments: z.record(z.unknown()) });
const doors = [
  { name: 'application.discover', description: 'Find authorized reads and review-only preparations by domain, name or description. Omit query to browse; use nextOffset for more.', inputSchema: readInputJsonSchema(discover) },
  { name: 'application.inspect', description: 'Inspect one operation by exact name for business inputs, choices and review requirements. Inspection does not run it.', inputSchema: readInputJsonSchema(inspect) },
  { name: 'application.dispatch', description: 'Call an authorized read or prepare a review by exact operation name, with business arguments matching its inspected schema. Cannot execute GO.', inputSchema: readInputJsonSchema(dispatch) },
];

type AuthorizedOperations = {
  discovered: Awaited<ReturnType<StaffOperationRegistry['discover']>>;
  entries: { name: string; kind: OperatorCapabilityBinding['kind']; description: string }[];
};

function staffActor(context: AssistantOperatorTrustedContext): StaffOperationActor {
  return { ...context.scope, organizationRole: context.actor.organizationRole ?? null, email: context.actor.email,
    previewReads: context.actor.userId === context.scope.userId ? context.actor.previewReads : undefined,
    permissions: context.permissions, releasedDataset: releasedObservation(context), sourceContext: { conversationId: context.conversationId, activeAttachmentIds: context.activeAttachmentIds ?? [] } };
}

/** An operation has one source of execution and inspection. Only generic doors are provider functions. */
export function createCleanCapabilityGateway(options: {
  vision: boolean; writeAudit?: (event: AssistantToolExecutionAudit) => void | Promise<void>;
  staffOperations?: StaffOperationRegistry;
  recordHistoryCheck?: (check: NativeHistoryCheck) => void;
}): AssistantOperatorToolExecutor & { listAuthorized(actor: StaffOperationActor): Promise<AuthorizedOperations> } {
  const reads = new AssistantOrchestrationService(createStage2AssistantToolAdapters(), options.writeAudit);
  const bindings = createOperatorCapabilityBindings(options);
  type Context = AssistantOperatorTrustedContext;
  type Operation = { name: string; description: string; kind: OperatorCapabilityBinding['kind']; permitted(ctx: Pick<Context, 'permissions'>): boolean;
    inspect(ctx: Context): Promise<Record<string, unknown>>; execute(args: Record<string, unknown>, ctx: Context): ReturnType<AssistantOperatorToolExecutor['execute']> };
  const operations = new Map<string, Operation>();
  function register(op: Operation) {
    if (operations.has(op.name) || doors.some(d => d.name === op.name)) throw new Error(`Duplicate capability binding: ${op.name}`);
    operations.set(op.name, op);
  }
  // Mounted applications get these contracts exclusively from procurement. An
  // accidental same-ID registration cannot replace the approved projection.
  for (const def of Array.from(assistantToolRegistry.values())) {
    // Investigation and header search are installed by the staff application. The
    // external MCP bridge has a separate contract; it is never an ordinary fallback.
    if (def.name === 'search.global' || def.name.startsWith('investigation.')) continue;
    if (options.staffOperations && def.nativeOwner) {
      if (options.staffOperations.kindOf(def.name) && !def.nativeOwner(options.staffOperations)) throw new Error(`Unexpected owner for ${def.name}`);
      continue;
    }
    register({ name: def.name, description: def.description, kind: 'read',
    permitted: ctx => isAuthorizedForAssistantTool(def.requiredPermission, ctx),
    inspect: async () => ({ inputSchema: def.providerInputSchema ?? readInputJsonSchema(def.inputSchema), confirmation: 'not_required', ...(def.readSemantics && { coverage: def.readSemantics }) }),
    execute: (args, ctx) => reads.executeTool(def.name, args, ctx),
    });
  }
  for (const { tool, kind, permits, choiceReads } of bindings) {
    const operation = tool.name;
    register({ name: operation, description: tool.description, kind,
      permitted: ctx => permits(ctx.permissions),
      inspect: async ctx => {
        const catalog = choiceReads && await listAuthorized(staffActor(ctx));
        const visible = catalog && new Set(catalog.entries.map(op => op.name));
        const nativeChoices = catalog?.discovered.filter(op => choiceReads?.includes(op.id));
        if (nativeChoices?.length) options.recordHistoryCheck?.(captureCatalogCheck(nativeChoices));
        return { inputSchema: tool.inputSchema, confirmation: kind === 'preparation' ? 'GO after review' : 'not_required',
          ...(choiceReads && { choiceReads: choiceReads.filter(id => visible?.has(id)) }) };
      },
      execute: async (args, context) => {
        return { toolName: operation, ...await tool.execute({ context, arguments: args }) };
      },
    });
  }
  async function listAuthorized(actor: StaffOperationActor) {
    const staff = options.staffOperations;
    const discovered = actor.permissions.includes('assistant.internal_staff') && staff ? await staff.discover(actor) : [];
    const mounted = new Set(staff?.coverage().map(op => op.id));
    const native = discovered.map(op => ({ name: op.id, kind: op.kind === 'protected' ? 'preparation' as const : 'read' as const, description: op.description }));
    const remaining = actor.permissions.includes('assistant.internal_staff') ? Array.from(operations.values()).filter(op => !mounted.has(op.name) && op.permitted(actor)) : [];
    return { discovered, entries: [...native, ...remaining.map(({ name, kind, description }) => ({ name, kind, description }))] };
  }
  return {
    listAuthorized,
    catalog: () => doors,
    async execute({ toolName, arguments: args, context }) {
      const rejected = { toolName, status: 'rejected' as const, warning: 'The operation is unavailable or the gateway arguments are invalid.' };
      const success = (data: Record<string, unknown>) => ({ toolName, status: 'succeeded' as const, result: { status: 'succeeded' as const, data } });
      if (!context.scope.userId || context.actor.userId !== context.scope.userId || !context.permissions.includes('assistant.internal_staff')) return { toolName, status: 'permission_denied' };
      const staff = options.staffOperations;
      const actor = { ...staffActor(context), documentVision: options.vision };
      // A migrated operation is exclusively governed by its native policy, even
      // if an older projection had the same name and would have allowed access.
      if (toolName === 'application.discover') {
        const parsed = discover.safeParse(args);
        if (!parsed.success) return rejected;
        const { query = '', offset = 0, limit = 20 } = parsed.data;
        const terms = query.toLowerCase().split(/[\s./_-]+/).filter(Boolean);
        const { discovered, entries } = await listAuthorized(actor);
        const matches = entries.filter(op => terms.every(t => `${op.name} ${op.description}`.toLowerCase().includes(t)));
        const total = matches.length;
        if (staff) {
          const ids = new Set(matches.map(match => match.name));
          const matched = discovered.filter(op => ids.has(op.id));
          options.recordHistoryCheck?.(captureCatalogCheck(matched.length <= 100 ? matched : discovered));
        }
        return success({ operations: matches.slice(offset, offset + limit).map(({ name, description, kind }) => ({ name, description, kind })), total, nextOffset: offset + limit < total ? offset + limit : null });
      }
      if (toolName !== 'application.inspect' && toolName !== 'application.dispatch') return rejected;
      if (staff && typeof args.operation === 'string' && staff.kindOf(args.operation)) {
        const id = args.operation;
        try {
          if (toolName === 'application.inspect') {
            if (!inspect.safeParse(args).success) return rejected;
             const spec = await staff.inspect(id, actor);
             options.recordHistoryCheck?.(captureInspectCheck(id,spec));
             return success({...spec, inputSchema: staff.dispatchInput(id, actor) ?? spec.inputSchema, name: id, kind: spec.kind === 'protected' ? 'preparation' : 'read', confirmation: spec.kind === 'protected' ? 'GO after review' : 'not_required'});
          }
          const parsed = dispatch.safeParse(args);
          if (!parsed.success) return rejected;
          if (staff.kindOf(id) === 'read') {
             const {data,receipt,record} = await staff.readWithReceipt(id,actor,parsed.data.arguments);
             options.recordHistoryCheck?.(receipt ? {kind:'nativeRead',operation:id,receipt} : {kind:'blocked'});
             if (record !== undefined) {
               if (record === null) return { toolName: id, status: 'not_found', result: { status: 'not_found', data: null } };
               return { toolName: id, status: 'succeeded', result: { status: 'succeeded', data, provenance: {
                 sourceLinks: [record],
                 freshness: { capturedAt: new Date().toISOString() } } } };
             }
              const images = options.vision && (data as WithDocumentImages | null)?.[documentImages];
              if (staff.retainsProjection(id)) return { toolName: id, status: 'succeeded', ...(images && { [documentImages]: images }), result: { status: 'succeeded', data,
               provenance: { sourceLinks: [], freshness: { capturedAt: new Date().toISOString() } } } };
            return { toolName: id, status: 'succeeded', result: { status: 'succeeded', data } };
          }
          const preview = await staff.preview(id, actor, parsed.data.arguments);
          const card = makeNativeOperationCard(id, preview);
          options.recordHistoryCheck?.(card.kind === 'action_proposal' && typeof card.plan?.proposalId === 'string'
            ? {kind: 'review', operation: id, proposalId: card.plan.proposalId} : {kind: 'blocked'});
          return { toolName: id, status: 'succeeded', presentation: { cards: [card] } };
         } catch (err) {
          if (err instanceof StaffInputValidationError) return { toolName: id, status: 'rejected', warning: err.message,
            validationIssuePaths: err.issues.map(issue => issue.path), validationIssueCodes: err.issues.map(issue => issue.code) };
          // Unlike structural validation, domain errors can describe protected row state.
          options.recordHistoryCheck?.({kind: 'blocked'});
          if (err instanceof StaffOperationError) return {toolName: id, status: err.status === 403 ? 'permission_denied' : 'rejected', warning: err.message};
          return {toolName: id, status: 'failed', warning: 'PrintersHero could not complete this request. Check the inputs or try again.'};
        }
      }
      const op = typeof args.operation === 'string' && operations.get(args.operation);
      if (!op || !op.permitted(context)) return rejected;
      if (toolName === 'application.inspect') return inspect.safeParse(args).success ? success({ name: op.name, kind: op.kind, description: op.description, ...await op.inspect(context) }) : rejected;
      const parsed = dispatch.safeParse(args);
      return parsed.success ? op.execute(parsed.data.arguments, context) : rejected;
    },
  };
}
