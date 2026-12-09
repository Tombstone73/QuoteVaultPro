import { createHash } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { organizations, userOrganizations, users } from '@shared/schema';
import { z } from 'zod';
import { db } from '../db';
import { defineStaffRead, defineStaffProtected, StaffOperationError, type StaffOperationActor, type StaffOperationRegistry, type StaffOperationTransaction, type StaffOperationTransport } from '../operations';
import { afterOperationalCommit, hasOperationalEventScope } from './operationalDependencyEvents';
import {withOperationalEventScope} from './operationalDependencyEvents';
import { ProductPlanningAiAssistant } from './productPlanningAi';
import { planningAvailable } from './productPlanningOperations';
import type { AiProviderAdapter } from './ai/providers/AiProviderAdapter';
import { aiProviderResolver } from './ai/aiProviderResolver';
import { describeConfiguredJsonRequest } from './ai/providers/configuredProvider';

type Actor = StaffOperationActor;
type Tx = StaffOperationTransaction;
export type PlanningProviderDependencies = {provider?: AiProviderAdapter; resolve?: typeof aiProviderResolver.resolveProvider};
export function planningDigest(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value, (_k,v) => v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map(k => [k,v[k]])) : v)).digest('hex');
}

type Prompt = {system: string; user: string; promptVersion: string};
type Destination = Awaited<ReturnType<typeof aiProviderResolver.resolveProvider>>;
function envelope(orgId: string, prompt: Prompt, cfg: Destination) {
  const wire = describeConfiguredJsonRequest({orgId,feature:'feature_review',...prompt},cfg);
  return { orgId, feature: 'feature_review', ...prompt, enabled: cfg.enabled, provider: cfg.provider, model: cfg.model, mode: cfg.mode,
    source: cfg.source, endpointDigest: planningDigest(wire.endpoint),body:wire.body,timeoutMs:wire.timeoutMs };
}

export function planningWork<R>(source: unknown, run: (ai: ProductPlanningAiAssistant) => Promise<R>, save: (analysis: R, tx: Tx) => Promise<unknown>) {
  return {source, run, finish: async (ai: ProductPlanningAiAssistant) => {
    const analysis = await run(ai);
    return (tx: Tx) => save(analysis, tx);
  }};
}

export async function planningSubmissionResult(actor: Actor, id: string) {
  const {rows: [row]} = await db.execute(sql`select state,result from product_planning_provider_submissions where id=${id} and organization_id=${actor.organizationId} and actor_user_id=${actor.userId}`);
  if (!row) throw new StaffOperationError(404, 'Planning submission not found.');
  if (row.state !== 'succeeded') throw new StaffOperationError(409, `Planning submission ${id} is ${row.state}; no provider resend performed.`);
  return row.result;
}

export function registerPlanningSubmissionStatus(registry:StaffOperationRegistry) {
  registry.register(defineStaffRead({id:'productPlanning.submissionStatus',description:'Inspect your planning submissions and their delivery state without resending.',
    input:z.object({id:z.string().uuid().optional()}).strict(),available:planningAvailable,authorize:()=>{},
    transports:[{method:'GET',path:'/api/product-planning/provider-submissions'}],
    read: async (actor,{id}) => (await db.execute(sql`select id,operation,revision,state,created_at,claimed_at,finished_at from product_planning_provider_submissions
      where organization_id=${actor.organizationId} and actor_user_id=${actor.userId} and operation like 'productPlanning.%' ${id ? sql`and id=${id}`:sql``} order by created_at desc,id limit 50`)).rows,
  }));
}

type SubmissionPolicy = (actor: Actor, tx?: Tx) => boolean | Promise<boolean>;
async function currentAccess(actor: Actor, tx: Tx, available:SubmissionPolicy) {
  const [r] = await tx.select({role: userOrganizations.role, accountType: users.accountType}).from(userOrganizations)
    .innerJoin(users, eq(users.id,userOrganizations.userId)).innerJoin(organizations, eq(organizations.id,userOrganizations.organizationId))
    .where(and(eq(userOrganizations.userId, actor.userId),eq(userOrganizations.organizationId,actor.organizationId),eq(userOrganizations.isActive,true),eq(organizations.isArchived,false),eq(organizations.deleteState,'active'))).for('share');
  if (!r || r.accountType === 'PORTAL_CUSTOMER' || r.role !== actor.organizationRole || !await available(actor, tx)) throw new StaffOperationError(403,'Provider submission authority changed.');
}

export function registerPlanningSubmission<S extends z.ZodType<Record<string,unknown>,z.ZodTypeDef,any>>(registry: StaffOperationRegistry, def: {
  id: string; description: string; transports: StaffOperationTransport[]; input: S; effects: string[];
  choices?: (actor: Actor) => Promise<Record<string,unknown>>;
  load(actor: Actor, input: z.output<S>, tx?: Tx): Promise<ReturnType<typeof planningWork>>;
}, deps: PlanningProviderDependencies = {}) {
  async function prepare(actor: Actor, input: z.output<S>, tx?: Tx) {
    const work = await def.load(actor, input, tx);
    const capture = new Error('Captured native prompt');
    let request: ReturnType<typeof envelope> | undefined;
    // Interrupt at the actual prompt boundary, before provider I/O or usage accounting.
    const inspector = new ProductPlanningAiAssistant(deps.provider, undefined, deps.resolve, (p,c) => {request=envelope(actor.organizationId,p,c); throw capture;});
    try {await work.run(inspector);} catch (error) {if (error !== capture) throw error;}
    if (!request) throw new Error('Planning analysis did not produce a native request');
    const revision = planningDigest([1,def.id,actor.organizationId,actor.userId,actor.organizationRole,input,work.source,request]);
    const finish=()=>work.finish(new ProductPlanningAiAssistant(deps.provider, undefined, deps.resolve, (prompt,cfg) => {
      if (planningDigest(envelope(actor.organizationId,prompt,cfg)) !== planningDigest(request)) throw new Error('Provider routing changed.');
    }));
    return {finish, request, revision};
  }
  registerDurableProviderSubmission(registry,{...def,available:planningAvailable,prepare});
}

/** Each feature supplies its own native access check and exact wire request. Only the durable claim/delivery mechanism is shared. */
export function registerDurableProviderSubmission<S extends z.ZodType<Record<string,unknown>,z.ZodTypeDef,any>>(registry:StaffOperationRegistry,def:{
  id:string; description:string; transports:StaffOperationTransport[]; input:S; effects:string[]; available:SubmissionPolicy;
  choices?:(actor:Actor)=>Promise<Record<string,unknown>>;
  requireBoundGo?:boolean;
  /** A settlement changes its own target. Reauthorize the committed actor-owned submission, not a repeat settlement. */
  settledReceipt?:boolean;
  authorizeSettled?:(actor:Actor,input:z.output<S>,tx?:Tx)=>Promise<void>;
  prepare:(actor:Actor,input:z.output<S>,tx?:Tx)=>Promise<{revision:string;request:{provider:string|null;model:string|null;mode:string;promptVersion:string;enabled:boolean};finish:()=>Promise<(tx:Tx)=>Promise<unknown>>}>;
}) {
  const prepare=def.prepare;

  async function deliver(actor: Actor, id: string, input: z.output<S>, revision: string) {
    // This commit is the send fence. A crash after it is ambiguous, never a reclaimable lease.
    const claim = await db.transaction(async tx => {
      await currentAccess(actor, tx,def.available);
      const {rows} = await tx.execute(sql`update product_planning_provider_submissions set state='claimed', claimed_at=now()
        where id=${id} and state='queued' and actor_user_id=${actor.userId} and organization_id=${actor.organizationId} and operation=${def.id} and revision=${revision} returning provider_request`);
      if (!rows.length) return null;
      const prepared = await prepare(actor,input,tx);
      if (prepared.revision !== revision || planningDigest(rows[0].provider_request) !== planningDigest(prepared.request)) {
        await tx.execute(sql`update product_planning_provider_submissions set state='stale',finished_at=now() where id=${id}`); return null;
      }
      return prepared;
    });
    if (!claim) return;
    try {
      const save = await claim.finish();
      await withOperationalEventScope(()=>db.transaction(async tx => {
        await currentAccess(actor,tx,def.available);
        if ((await prepare(actor,input,tx)).revision !== revision) {
          await tx.execute(sql`update product_planning_provider_submissions set state='stale',finished_at=now() where id=${id}`); return;
        }
        const result = await save(tx);
        await tx.execute(sql`update product_planning_provider_submissions set state='succeeded',result=${JSON.stringify(result)}::jsonb,finished_at=now() where id=${id} and state='claimed'`);
      }, {isolationLevel:'serializable'}),{origin:'staff'});
    } catch {
      await db.execute(sql`update product_planning_provider_submissions set state='uncertain',finished_at=now() where id=${id} and state='claimed'`);
    }
  }

  registry.register(defineStaffProtected({...def, authorize: () => {}, version: '1',
    ...((def.requireBoundGo || def.settledReceipt) && {authorizeReceipt: async (actor:Actor,input:z.output<S>,tx:Tx|undefined,details:Readonly<Record<string,unknown>>) => {
      if(def.settledReceipt && (!def.requireBoundGo||def.authorizeSettled)){
        const {rows}=await(tx??db).execute(sql`select id from product_planning_provider_submissions where organization_id=${actor.organizationId} and actor_user_id=${actor.userId} and operation=${def.id} and revision=${String(details.sourceRevision)} and input=${JSON.stringify(input)}::jsonb limit 1`);
        if(rows.length){await def.authorizeSettled?.(actor,input,tx);return;}
      }
      if ((await prepare(actor,input,tx)).revision !== details.sourceRevision) throw new StaffOperationError(403,'Review context changed.');
    }}),
    preview: async (actor,input,tx) => {
      const {request,revision} = await prepare(actor,input,tx);
      return {revision, summary: `Submit request: ${def.description}`, details: {...(def.settledReceipt?{organizationId:actor.organizationId}:{}),provider:request.provider,model:request.model,mode:request.mode,promptVersion:request.promptVersion,
         delivery:'GO records the submission. Claimed or uncertain submissions are not automatically resent.',
        providerEnabled:request.enabled,requestDigest:planningDigest(request),sourceRevision:revision,input}};
    },
    execute: async (actor,input,tx) => {
      if (!hasOperationalEventScope()) throw new Error('Planning submission requires a commit scope.');
      const {request,revision} = await prepare(actor,input,tx);
      if (def.requireBoundGo && (actor.confirmedReview?.operation !== def.id || actor.confirmedReview.revision !== revision)) throw new StaffOperationError(403,'Confirmed review required.');
      const {rows:[row]} = await tx.execute(sql`insert into product_planning_provider_submissions (organization_id,actor_user_id,actor_role,operation,revision,input,provider_request)
        values (${actor.organizationId},${actor.userId},${actor.organizationRole},${def.id},${revision},${JSON.stringify(input)}::jsonb,${JSON.stringify(request)}::jsonb)
        on conflict (organization_id,actor_user_id,operation,revision) do update set revision=excluded.revision returning id,state`);
      const id = String(row.id);
      if (row.state === 'queued') afterOperationalCommit(() => deliver(actor,id,input,revision));
      return {submissionId:id};
    },
  }));
}
