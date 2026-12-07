import { z } from 'zod';
import type { AssistantToolExecutionAudit } from './orchestration';
import type { AssistantOperatorToolExecutor, AssistantOperatorTrustedContext } from './operatorRuntime';
import { readInputJsonSchema } from './readToolDescriptor';
import { StaffInputValidationError, StaffOperationError, StaffOperationUnavailable, type StaffOperationActor, type StaffOperationRegistry } from '../../operations';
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
  { name: 'application.discover', description: 'Find authorized native reads and preparations with their input schemas. Use a targeted query and nextOffset for more; inspect only if you need deeper details or choices.', inputSchema: readInputJsonSchema(discover) },
  { name: 'application.inspect', description: 'Inspect one operation by exact name for business inputs, choices and review requirements. Inspection does not run it.', inputSchema: readInputJsonSchema(inspect) },
  { name: 'application.dispatch', description: 'Call an authorized read or prepare a review by exact operation name, with business arguments matching its inspected schema. Cannot execute GO.', inputSchema: readInputJsonSchema(dispatch) },
];

type AuthorizedOperations = {
  discovered: Awaited<ReturnType<StaffOperationRegistry['discover']>>;
  entries: { name: string; kind: 'preparation' | 'read'; description: string }[];
};

/** Shared by the capability report and every discovery page, against the same app instance. */
export async function listAuthorizedStaffOperations(actor: StaffOperationActor, staff?: StaffOperationRegistry, query = ''): Promise<AuthorizedOperations> {
  const discovered = actor.permissions.includes('assistant.internal_staff') && staff ? await staff.discover(actor, undefined, query) : [];
  return { discovered, entries: discovered.map(op => ({ name: op.id, kind: op.kind === 'protected' ? 'preparation' : 'read', description: op.description })) };
}

function staffActor(context: AssistantOperatorTrustedContext): StaffOperationActor {
  return { ...context.scope, organizationRole: context.actor.organizationRole ?? null, email: context.actor.email,
    currentOrderId: context.context?.entityType === 'order' ? context.context.entityId ?? undefined : undefined,
    previewReads: context.actor.userId === context.scope.userId ? context.actor.previewReads : undefined,
    platformSession: context.actor.userId === context.scope.userId ? context.actor.platformSession : undefined,
    previewLifecycle: context.actor.userId === context.scope.userId ? context.actor.previewLifecycle : undefined,
    diagnosticCart: context.actor.userId === context.scope.userId ? context.actor.diagnosticCart : undefined,
    permissions: context.permissions, releasedDataset: releasedObservation(context), sourceContext: { conversationId: context.conversationId, activeAttachmentIds: context.activeAttachmentIds ?? [] } };
}

/** An operation has one source of execution and inspection. Only generic doors are provider functions. */
export function createCleanCapabilityGateway(options: {
  vision: boolean; writeAudit?: (event: AssistantToolExecutionAudit) => void | Promise<void>;
  staffOperations?: StaffOperationRegistry;
  recordHistoryCheck?: (check: NativeHistoryCheck, freshNativeRead?: boolean) => void;
}): AssistantOperatorToolExecutor & { listAuthorized(actor: StaffOperationActor): Promise<AuthorizedOperations> } {
  const listAuthorized = (actor: StaffOperationActor) => listAuthorizedStaffOperations(actor, options.staffOperations);
  const guidance = (id: string) => {
    const inputGuidance = options.staffOperations?.inputGuidanceForAuthorizedDescriptor(id);
    return inputGuidance ? {inputGuidance} : {};
  };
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
        const {page,total} = await staff?.discoverPage(actor,{query,offset,limit}) ?? {page:[],total:0};
        if (staff) options.recordHistoryCheck?.(captureCatalogCheck(page,true));
        const operations = page.map(op => ({name:op.id,kind:op.kind==='read'?'read':'preparation',description:op.description,inputSchema:op.inputSchema,
          ...guidance(op.id)}));
        return success({ operations, total, nextOffset: offset + limit < total ? offset + limit : null });
      }
      if (toolName !== 'application.inspect' && toolName !== 'application.dispatch') return rejected;
      if (staff && typeof args.operation === 'string' && staff.kindOf(args.operation)) {
        const id = args.operation;
        try {
          if (toolName === 'application.inspect') {
            if (!inspect.safeParse(args).success) return rejected;
             const spec = await staff.inspect(id, actor);
             options.recordHistoryCheck?.(captureInspectCheck(id,spec));
              return success({...spec, name: id, kind: spec.kind === 'protected' ? 'preparation' : 'read', confirmation: spec.kind === 'protected' ? 'GO after review' : 'not_required',
                ...guidance(id)});
          }
          const parsed = dispatch.safeParse(args);
          if (!parsed.success) return rejected;
          if (staff.kindOf(id) === 'read') {
             const {data,receipt,record,links} = await staff.readWithReceipt(id,actor,parsed.data.arguments);
              if (!receipt) console.warn('[ASSISTANT_HISTORY] Native read lacks verifiable evidence', {operation:id,correlationId:context.correlationId});
              // The read already passed the native registry's membership,
              // input, and row authorization. Only its durable replay proof is absent.
              options.recordHistoryCheck?.(receipt ? {kind:'nativeRead',operation:id,receipt} : {kind:'blocked'}, !receipt);
             if (record !== undefined) {
               if (record === null) return { toolName: id, status: 'not_found', result: { status: 'not_found', data: null } };
               return { toolName: id, status: 'succeeded', result: { status: 'succeeded', data, provenance: {
                 sourceLinks: [record],
                 freshness: { capturedAt: new Date().toISOString() } } } };
             }
              const images = options.vision && (data as WithDocumentImages | null)?.[documentImages];
               if (links || staff.retainsProjection(id)) return { toolName: id, status: 'succeeded', ...(images && { [documentImages]: images }), result: { status: 'succeeded', data,
                provenance: { sourceLinks: links ?? [], freshness: { capturedAt: new Date().toISOString() } } } };
            return { toolName: id, status: 'succeeded', result: { status: 'succeeded', data } };
          }
          const preview = await staff.preview(id, actor, parsed.data.arguments);
          const card = makeNativeOperationCard(id, preview);
          options.recordHistoryCheck?.(card.kind === 'action_proposal' && typeof card.plan?.proposalId === 'string'
            ? {kind: 'review', operation: id, proposalId: card.plan.proposalId} : {kind: 'blocked'});
          return { toolName: id, status: 'succeeded', presentation: { cards: [card] } };
         } catch (err) {
           if (err instanceof StaffOperationUnavailable) return rejected;
          if (err instanceof StaffInputValidationError) return { toolName: id, status: 'rejected', warning: err.message,
            validationIssuePaths: err.issues.map(issue => issue.path), validationIssueCodes: err.issues.map(issue => issue.code), inputIssues: err.issues };
          // Unlike structural validation, domain errors can describe protected row state.
          options.recordHistoryCheck?.({kind: 'blocked'});
          if (err instanceof StaffOperationError) return {toolName: id, status: err.status === 403 ? 'permission_denied' : 'rejected', warning: err.message};
          return {toolName: id, status: 'failed', warning: 'PrintersHero could not complete this request. Check the inputs or try again.'};
        }
      }
      return rejected;
    },
  };
}
