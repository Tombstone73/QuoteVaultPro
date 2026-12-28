import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { AssistantToolExecutionAudit } from './orchestration';
import type { AssistantOperatorToolExecutor, AssistantOperatorTrustedContext } from './operatorRuntime';
import { readInputJsonSchema } from './readToolDescriptor';
import { StaffInputValidationError, StaffOperationError, StaffOperationUnavailable, type StaffOperationActor, type StaffOperationRegistry } from '../../operations';
import { makeNativeOperationCard } from './execution/nativeOperationReview';
import { releasedObservation } from './operatorAnalysisWorkspace';
import { documentImages, type WithDocumentImages } from '../ai/documentImages';

import { canOpenPublicUrl, createPublicWebResearchTools, isPublicWebResearchConfigured } from './publicWebResearch';

const publicWebTools = createPublicWebResearchTools();
function canResearch(context?: AssistantOperatorTrustedContext): context is AssistantOperatorTrustedContext {
  return Boolean(context?.scope.organizationId && context.scope.userId && context.scope.userId === context.actor.userId
    && context.permissions.includes('assistant.internal_staff') && !context.readOnly);
}
const name = z.string().min(1).max(120).regex(/^[a-zA-Z][a-zA-Z0-9_.-]*$/);
const discover = z.object({ query: z.string().max(120).optional(), kind: z.enum(['read', 'preparation']).optional(), offset: z.number().int().min(0).max(10000).optional(), limit: z.number().int().min(1).max(30).optional(), includeSchemas: z.boolean().optional() }).strict();
const inspect = z.object({ operation: name }).strict();
const dispatch = inspect.extend({ arguments: z.record(z.unknown()) });
const doors = [
  { name: 'application.discover', description: 'Search authorized operations. Filter by kind for reads or protected preparations. Use nextOffset to continue the same search. If no match, try fewer terms or browse with no query. Inspect an exact operation for its full schema.', inputSchema: readInputJsonSchema(discover) },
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
}): AssistantOperatorToolExecutor & { listAuthorized(actor: StaffOperationActor): Promise<AuthorizedOperations> } {
  const listAuthorized = (actor: StaffOperationActor) => listAuthorizedStaffOperations(actor, options.staffOperations);
  const guidance = (id: string) => {
    const inputGuidance = options.staffOperations?.inputGuidanceForAuthorizedDescriptor(id);
    return inputGuidance ? {inputGuidance} : {};
  };
  return {
    listAuthorized,
    initialCatalog: async context => context.scope.userId === context.actor.userId && context.permissions.includes('assistant.internal_staff') && options.staffOperations
      ? options.staffOperations.modelCatalog(staffActor(context)) : [],
    catalog(context) {
      if (!canResearch(context)) return doors;
      const search = isPublicWebResearchConfigured();
      const read = search || Boolean(context.staffSuppliedUrls?.length);
      const observations = context.analysisObservations ?? [];
      const render = read && !observations.some(o => o.gatewayToolName === 'web.render') && observations.some(o =>
        o.toolName === 'web.open' && o.gatewayToolName === 'web.open' && o.status === 'succeeded' &&
        (o.result?.data as {rendererAvailability?: string} | undefined)?.rendererAvailability === 'ready');
      const web = publicWebTools.filter(tool => tool.name === 'web.open' ? read : tool.name === 'web.search' ? search : render);
      return [...doors, ...web.map(({ name, description, inputSchema }) => ({ name, description, inputSchema }))];
    },
    async execute({ toolName, arguments: args, context }) {
      const unavailable = { toolName, status: 'rejected' as const, failureCode: 'operation_not_available',
        warning: 'This operation is unavailable in your current staff context. Discover authorized operations and inspect the exact name.' };
      const invalidEnvelope = (error: z.ZodError) => {
        const { issues } = new StaffInputValidationError(error);
        return { toolName, status: 'rejected' as const, failureCode: 'invalid_gateway_envelope',
          failureCategory: 'argument_validation', warning: 'Correct the gateway input fields before retrying.',
          validationIssuePaths: issues.map(issue => issue.path), validationIssueCodes: issues.map(issue => issue.code), inputIssues: issues };
      };
      const success = (data: Record<string, unknown>) => ({ toolName, status: 'succeeded' as const, result: { status: 'succeeded' as const, data } });
      if (!context.scope.userId || context.actor.userId !== context.scope.userId || !context.permissions.includes('assistant.internal_staff')) return { toolName, status: 'permission_denied' };
      const publicTool = publicWebTools.find(tool => tool.name === toolName);
      if (publicTool) {
        if (!canResearch(context)) return unavailable;
        if (toolName === 'web.open' && !canOpenPublicUrl(args.url, context)) {
          return { toolName, status: 'rejected', warning: 'Use a public link supplied by staff or returned by a successful search or document discovery in this turn.' };
        }
        return { toolName, ...await publicTool.execute({ arguments: args, context }) };
      }
      const staff = options.staffOperations;
      const actor = { ...staffActor(context), documentVision: options.vision };
      // A migrated operation is exclusively governed by its native policy, even
      // if an older projection had the same name and would have allowed access.
      if (toolName === 'application.discover') {
        const parsed = discover.safeParse(args);
        if (!parsed.success) return invalidEnvelope(parsed.error);
        const { query = '', kind, offset = 0, limit = 20, includeSchemas = false } = parsed.data;
        const nativeKind = kind === 'preparation' ? 'protected' : kind;
        const { page, total } = await staff?.discoverPage(actor, { query, kind: nativeKind, offset, limit, compact: !includeSchemas }) ?? { page: [], total: 0 };
        const operations = page.map(op => ({
          name: op.id, kind: op.kind === 'read' ? 'read' : 'preparation', description: op.description,
          ...('inputSchema' in op ? { inputSchema: op.inputSchema, ...guidance(op.id) } : { input: op.input }),
        }));
        const nextOffset = offset + limit < total ? offset + limit : null;
        const searchStatus = total === 0 ? 'no_matches' : operations.length === 0 ? 'offset_past_end' : 'matched';
        const searchGuidance = searchStatus === 'no_matches' && (query.trim() || kind)
          ? 'No authorized results matched these filters. Try fewer terms or remove the query or kind filter.'
          : searchStatus === 'offset_past_end' ? 'This offset is past the end of the results. Restart at offset 0 with the same filters.' : undefined;
        return success({ operations, total, nextOffset, searchStatus, ...(searchGuidance && { guidance: searchGuidance }) });
      }
      if (toolName !== 'application.inspect' && toolName !== 'application.dispatch') return unavailable;
      const parsed = (toolName === 'application.inspect' ? inspect : dispatch).safeParse(args);
      if (!parsed.success) return invalidEnvelope(parsed.error);
      const id = parsed.data.operation;
      if (staff && staff.kindOf(id)) {
        let stage: "inspect" | "read" | "preview" | "review_card" = toolName === "application.inspect" ? "inspect" : "read";
        try {
          if (toolName === 'application.inspect') {
             const spec = await staff.inspect(id, actor);
              return success({...spec, name: id, kind: spec.kind === 'protected' ? 'preparation' : 'read', confirmation: spec.kind === 'protected' ? 'GO after review' : 'not_required',
                ...guidance(id)});
          }
          if (!('arguments' in parsed.data)) return unavailable;
          const input = parsed.data.arguments as Record<string, unknown>;
          if (context.readOnly && staff.kindOf(id) !== 'read') {
            await staff.inspect(id, actor);
            return {toolName:id,status:'rejected',failureCode:'read_only_turn',warning:'This turn is limited to reading the selected attachment.'};
          }
          if (staff.kindOf(id) === 'read') {
             const {data,record,links} = await staff.readForDispatch(id,actor,input);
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
          stage = "preview";
          const preview = await staff.preview(id, actor, input);
          stage = "review_card";
          const card = makeNativeOperationCard(id, preview);
          return { toolName: id, status: 'succeeded', presentation: { cards: [card] } };
         } catch (err) {
           if (err instanceof StaffOperationUnavailable) return unavailable;
          if (err instanceof StaffInputValidationError) return { toolName: id, status: 'rejected', warning: err.message, failureCode: 'invalid_operation_arguments', failureCategory: 'argument_validation',
            validationIssuePaths: err.issues.map(issue => issue.path), validationIssueCodes: err.issues.map(issue => issue.code), inputIssues: err.issues };
          if (err instanceof StaffOperationError) return {toolName: id, status: err.status === 403 ? 'permission_denied' : 'rejected', warning: err.message, failureCode: err.code};
          const errorCode = typeof err === 'object' && err !== null && 'code' in err && typeof err.code === 'string' && /^[A-Z0-9_]{1,80}$/.test(err.code) ? err.code : null;
          const reference = /^[A-Za-z0-9_-]{1,100}$/.test(context.correlationId) ? context.correlationId : randomUUID();
          console.error('[AI_OPERATOR_NATIVE_PREVIEW_FAILED]', {operation:id, correlationId:reference, stage, errorName:err instanceof Error ? err.name : typeof err, errorCode});
          return {toolName: id, status: 'failed', failureCode: 'native_server_error',
            warning: 'PrintersHero could not complete this operation because of a server error. Support reference: ' + reference + '.'};
        }
      }
      return unavailable;
    },
  };
}
