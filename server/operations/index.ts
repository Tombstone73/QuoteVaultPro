import type { Express, Request, Response, RequestHandler } from 'express';
import { bindPlatformSession, type PlatformSessionAuthority } from '../services/platformSessionAuthority';
import {bindPreviewLifecycle} from '../services/previewLifecycleAuthority';
import {bindDiagnosticCart} from '../services/diagnosticCartAuthority';
import { z } from 'zod';
import { zodToJsonSchema } from 'zod-to-json-schema';
import { normalizeOrganizationRole, resolveOrganizationRoleAuthority } from '@shared/organizationRoleAuthority';
import type { db } from '../db';
import { nativeHumanChallengeSchema, type NativeHumanChallenge } from '@shared/nativeHumanChallenge';
import { isBoundedStaffDocument } from './boundedStaffDocument';
import {fingerprint,readReceiptSchema,readProjectionSchema,type ReadEvidencePolicy,type ReadReceipt} from './readEvidence';
import {pureReadEvidence,type PureReadFields} from './readEvidence';

export type StaffOperationTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
export interface StaffOperationActor {
  readonly platformSession?: PlatformSessionAuthority;
  readonly previewLifecycle?: ReturnType<typeof bindPreviewLifecycle>;
  readonly diagnosticCart?: ReturnType<typeof bindDiagnosticCart>;
  /** Issued only by the validated GO transaction, never parsed from a transport. */
  readonly confirmedReview?: { readonly planId:string; readonly operation:string; readonly version:string; readonly revision:string; readonly browserSession?:import('./nativeBrowserDelivery').BrowserSession };
  readonly documentVision?: boolean;
  readonly currentOrderId?: string;
  readonly previewReads?: import('../services/staffPreviewReadAuthority').PreviewReadAuthority;
  /** Ephemeral server-released data for bounded calculations. Never from HTTP or model arguments. */
  readonly releasedDataset?: import('../services/reporting/rowAnalysis').ReleasedDataset;
  readonly sourceContext?: {readonly conversationId:string;readonly activeAttachmentIds:readonly string[]};
  readonly organizationId: string;
  readonly userId: string;
  readonly organizationRole: string | null;
  readonly permissions: readonly string[];
  readonly email?: string | null;
  readonly ipAddress?: string | null;
  readonly userAgent?: string | null;
}

export class StaffOperationError extends Error {
  constructor(readonly status: number, message: string, readonly code?: string) { super(message); }
}
export class StaffOperationUnavailable extends StaffOperationError {
  constructor() { super(404,'Staff operation unavailable'); }
}

export class StaffInputValidationError extends StaffOperationError {
  readonly issues: { path: string; code: string; reason?: string }[];
  constructor(error: z.ZodError | StaffInputValidationError['issues'], message = 'The submitted fields do not match the operation contract.') {
    super(400, message);
    if (Array.isArray(error)) {
      this.issues = error.slice(0, 30).map(issue => ({ path: issue.path.slice(0, 256), code: issue.code, reason: issue.reason?.slice(0, 256) }));
      return;
    }
    this.issues = error.issues.slice(0, 30).map(issue => {
      // Zod messages may contain the rejected value. Only expose structural
      // metadata and explicitly marked, schema-authored guidance.
      const reason = issue.code === 'invalid_type' ? `Expected ${issue.expected}.`
        : issue.code === 'invalid_enum_value' ? `Use one of: ${issue.options.join(', ')}.`
        : issue.code === 'custom' && typeof issue.params?.staffInputGuidance === 'string' ? issue.params.staffInputGuidance : undefined;
      return { path: issue.path.join('.').slice(0, 256), code: issue.code, ...(reason && { reason: reason.slice(0, 256) }) };
    });
  }
}

/** Only call after staff authentication and tenantContext. No role, org, or grants from request input. */
export function staffActorFromRequest(req: Request & { user?: unknown; actorOrgRole?: string }): StaffOperationActor {
  const user = req.user as { id?: string; claims?: { sub?: string }; email?: string; accountType?: string; role?: string } | undefined;
  const userId = user?.id ?? user?.claims?.sub;
  const authority = resolveOrganizationRoleAuthority(req.actorOrgRole ?? req.orgRole);
  if (!userId || !req.organizationId || user?.accountType === 'PORTAL_CUSTOMER' || user?.role === 'customer' || !authority.role ||
    (user?.id && user.claims?.sub && user.id !== user.claims.sub)) {
    throw new StaffOperationError(403, 'Staff organization context required');
  }
  return { organizationId: req.organizationId, userId, organizationRole: authority.role, platformSession: bindPlatformSession(req),previewLifecycle:bindPreviewLifecycle(req),diagnosticCart:bindDiagnosticCart(req),
    permissions: authority.grants, email: user?.email ?? null, ipAddress: req.ip ?? null, userAgent: req.get('user-agent') ?? null };
}

type Result<T> = T | Promise<T>;
export type StaffOperationTransport = { method: 'GET' | 'POST' | 'PATCH' | 'DELETE' | 'PUT'; path: string; kind?: 'authenticated-binary' | 'attended-selector' | 'attended-payment' };
type BrowserDecision=(req:Request,res:Response,actor:StaffOperationActor)=>Promise<unknown>;
const privateDecisions=new WeakMap<StaffOperationTransport,BrowserDecision>();
export function attendedPaymentDecision<S extends z.ZodTypeAny>(path:string,schema:S,decide:(actor:StaffOperationActor,body:z.output<S>,req:Request,res:Response)=>Promise<unknown>){
  const selector=Object.freeze({method:'POST' as const,path,kind:'attended-payment' as const});
  privateDecisions.set(selector,async(req,res,actor)=>{const body=schema.safeParse(req.body??{});if(!body.success)return res.status(400).json({success:false,code:'INVALID_REQUEST',error:'Invalid request',details:body.error.flatten()});return decide(actor,body.data,req,res);});
  return selector;
}
type Schema = z.ZodType<Record<string, unknown>, z.ZodTypeDef, any>;
type Policy<S extends Schema> = {
  id: string;
  description: string;
  /** Static guidance for callers; does not change the authorization contract. */
  inputGuidance?: Readonly<Record<string, string>>;
  transports: readonly StaffOperationTransport[];
  input: S;
  available(this: void, actor: StaffOperationActor, tx?: StaffOperationTransaction): Result<boolean>;
  /** Throw if the target is inaccessible or its current state forbids this operation. */
  authorize(actor: StaffOperationActor, input: z.output<S>, tx?: StaffOperationTransaction): Result<void>;
  choices?(actor: StaffOperationActor): Result<Record<string, unknown>>;
};
type Read<S extends Schema> = Policy<S> & {
  /** Set only after reviewing the dispatch schema, effects and returned fields for an external tenant read. */
  mcpRead?: true | {
    input?: Schema;
    nativeInput?(args: Record<string, unknown>): Record<string, unknown>;
    project?(data: unknown, args: Record<string, unknown>): unknown;
  };
  /** Optional narrower advertised input for this transport. Runtime input stays authoritative. */
  dispatchInput?(actor: StaffOperationActor): Schema;
  /** Optional narrower projection for release outside the native UI (e.g. raw audit payloads). */
  projectForDispatch?(actor: StaffOperationActor, data: unknown, input: z.output<S>): unknown;
  evidence?: ReadEvidencePolicy;
  pureReadFields?: PureReadFields;
  /** This read must not release a result to chat unless it can be reauthorized. */
  requiresHistory?: boolean;
  /** Reduced DTO safe for bounded continuation after verifying its native receipt. */
  retainProjection?: boolean;
  /** Single-record result with a canonical staff link; null means the record was not visible. */
  recordLink?(data: unknown): { label: string; href: string; entityId: string };
  sourceLinks?(data: unknown, input: z.output<S>): { label: string; href: string; entityId: string }[];
  read(actor: StaffOperationActor, input: z.output<S>, transport?: 'mcp'): Result<unknown>;
};
type Preview = { summary: string; details: Record<string, unknown> };
type Protected<S extends Schema> = Policy<S> & {
  /** A narrower field contract for this actor, used for inspection and every write path. */
  inputForActor?(actor: StaffOperationActor): Schema;
  humanChallenge?: Readonly<NativeHumanChallenge> | { resolve(input:z.output<S>):NativeHumanChallenge }['resolve'];
  /** Read access to the actor's receipt, NOT permission to repeat the write. Prefer current row ownership;
   * if the write deleted the row, use only server-reviewed ownership evidence and current grants. */
  authorizeReceipt?(actor: StaffOperationActor, input: z.output<S>, tx: StaffOperationTransaction | undefined, reviewedDetails: Readonly<Record<string, unknown>>): Result<void>;
  /** Fixed completion prose, independent of the pre-write review. */
  completedReceipt?: string;
  /** Throw unless the actor can still see the full historical review, including its targets.
   * Without an explicit policy, only an unchanged native preview may be released. */
  authorizeHistoricalReview?(actor: StaffOperationActor, input: z.output<S>, reviewedDetails: Readonly<Record<string, unknown>>): Result<void>;
  version: string;
  effects: readonly string[];
  /** Read-only reconstruction of a persisted preview; never used by preview, planning or execution. */
  historicalPreviews?: Readonly<Record<string, {rebuild(actor:StaffOperationActor,input:z.output<S>):Result<Preview & {revision:string}>}['rebuild']>>;
  preview(actor: StaffOperationActor, input: z.output<S>, tx?: StaffOperationTransaction): Result<Preview & { revision: string }>;
  execute(actor: StaffOperationActor, input: z.output<S>, tx: StaffOperationTransaction): Result<unknown>;
};
export function defineStaffRead<S extends Schema>(definition: Read<S>) { return { ...definition, kind: 'read' as const }; }
export function defineStaffProtected<S extends Schema>(definition: Protected<S>) { return { ...definition, kind: 'protected' as const }; }
type Workspace<S extends Schema> = Policy<S> & Pick<Protected<S>, 'inputForActor' | 'execute'>;
/** Internal preparation that only writes isolated working state. Never commits a business record. */
export function defineStaffWorkspace<S extends Schema>(definition: Workspace<S>) { return { ...definition, kind: 'workspace' as const }; }
type Operation = ReturnType<typeof defineStaffRead> | ReturnType<typeof defineStaffProtected> | ReturnType<typeof defineStaffWorkspace>;
export function staffDispatchKind(kind: Operation['kind']) { return kind === 'protected' ? 'preparation' as const : kind; }
export type StaffDispatchKind = ReturnType<typeof staffDispatchKind>;
export type StaffOperationPreview = { version: string; revision: string; effects: string[]; input: Record<string, unknown>; preview: Preview; humanChallenge?: NativeHumanChallenge };

function resolveHumanChallenge(op: Extract<Operation,{kind:'protected'}>, input:Record<string,unknown>) {
  return typeof op.humanChallenge === 'function' ? nativeHumanChallengeSchema.parse(op.humanChallenge(input)) : op.humanChallenge;
}

function verifyHumanChallenge(required: NativeHumanChallenge | undefined, go?: {humanChallenge?: unknown}) {
  if (!required) return;
  if (!go) throw new StaffOperationError(403,'Human confirmation required.');
  if (go.humanChallenge !== required.phrase) throw new StaffOperationError(400,`Confirmation must exactly match "${required.phrase}".`);
}

// Reject stripping/passthrough objects, arbitrary records and opaque input nodes even inside arrays or unions.
function checkSchema(schema: z.ZodTypeAny, root = false): void {
  if (!root && isBoundedStaffDocument(schema)) return;
  if (schema instanceof z.ZodEffects && schema._def.effect.type === 'refinement') return checkSchema(schema.innerType(), root);
  if (schema instanceof z.ZodObject) {
    if (schema._def.unknownKeys !== 'strict' || !(schema._def.catchall instanceof z.ZodNever)) throw new Error('Staff operation objects must be strict');
    for (const child of Object.values<z.ZodTypeAny>(schema.shape)) checkSchema(child);
    return;
  }
  if (!root) {
    if (schema instanceof z.ZodOptional || schema instanceof z.ZodNullable) return checkSchema(schema.unwrap());
    if (schema instanceof z.ZodDefault) return checkSchema(schema.removeDefault());
    if (schema instanceof z.ZodArray) return checkSchema(schema.element);
    if (schema instanceof z.ZodUnion || schema instanceof z.ZodDiscriminatedUnion) {
      for (const option of schema.options) checkSchema(option);
      return;
    }
    if (schema instanceof z.ZodString || schema instanceof z.ZodBoolean || schema instanceof z.ZodNumber ||
      schema instanceof z.ZodLiteral || schema instanceof z.ZodNull || schema instanceof z.ZodEnum || schema instanceof z.ZodNativeEnum) return;
  }
  throw new Error(`Unsupported staff operation input type: ${schema._def.typeName}`);
}

function operationInputSchema(op: Operation, actor: StaffOperationActor) {
  const schema = op.kind === 'read' ? op.dispatchInput?.(actor) : op.inputForActor?.(actor);
  return zodToJsonSchema(schema ?? op.input);
}

function compactInput(schema: Record<string, unknown>): string {
  const properties = schema.properties && typeof schema.properties === 'object' ? schema.properties as Record<string, Record<string, unknown>> : {};
  const required = new Set(Array.isArray(schema.required) ? schema.required : []);
  return Object.entries(properties).map(([key, field]) => {
    const choices = Array.isArray(field.enum) && field.enum.length <= 8 ? `=${field.enum.join('|')}` : field.const !== undefined ? `=${String(field.const)}` : '';
    const type = typeof field.type === 'string' ? field.type : field.anyOf ? 'choice' : 'object';
    return `${key}${required.has(key) ? '' : '?'}:${type}${choices}`;
  }).join(', ');
}

function summary(op: Operation) {
  return { id: op.id, kind: op.kind, description: op.description, effects: op.kind === 'protected' ? [...op.effects] : [] };
}

// Stored reviews travel through JSONB. Compare the same representation during preparation and confirmation.
function reviewRecord(record: Record<string, unknown>): Record<string, unknown> {
  return JSON.parse(JSON.stringify(record, function (key, value) {
    const original = this[key];
    if (original instanceof Date) return original.toISOString();
    if (value === null || typeof value === 'string' || typeof value === 'boolean' || Number.isFinite(value)) return value;
    if (value === undefined && !Array.isArray(this)) return undefined;
    if (original === value && (Array.isArray(value) || (value && typeof value === 'object' &&
      (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)))) return value;
    throw new Error('Protected operation review contains a non-JSON value');
  }));
}

function requireActor(actor: StaffOperationActor) {
  if (!actor?.organizationId?.trim() || !actor.userId?.trim() || !normalizeOrganizationRole(actor.organizationRole)) {
    throw new StaffOperationError(403, 'Staff organization context required');
  }
}

export class StaffOperationRegistry {
  private readonly operations = new Map<string, Operation>();
  private readonly attendedPosts=new Map<string,string>();
  private checkMembership?: (actor: StaffOperationActor, tx?: StaffOperationTransaction) => Promise<boolean>;

  /** Installed on the production app registry, including reads during long-running turns. */
  useMembershipCheck(check: NonNullable<StaffOperationRegistry['checkMembership']>) { this.checkMembership = check; }

  register(op: Operation) {
    this.install(op, false);
  }

  // A composition reads through other installed staff contracts. It is not the
  // handler for their HTTP routes and must not claim their transport coverage.
  registerComposedRead<S extends Schema>(op: Read<S>) {
    this.install(defineStaffRead({ ...op, transports: [] }), true);
  }

  private install(op: Operation, composed: boolean) {
    if(op.kind==='read' && op.pureReadFields) {
      if(op.evidence || !op.transports.length || op.transports.some(t=>t.method!=='GET')) throw new Error('Invalid replayable read declaration');
      const read=op;
      op={...read,evidence:pureReadEvidence(read.pureReadFields!,async(a,args)=>{
        const data=await this.read(read.id,a,args);
        return read.projectForDispatch ? read.projectForDispatch(a,data,args) : data;
      })};
    }
    if (op.kind === 'read' && op.requiresHistory && !op.evidence) throw new Error(`Missing history policy for ${op.id}`);
    if (!/^[a-z][a-zA-Z0-9_.-]*$/.test(op.id) || !op.description.trim()) throw new Error('Invalid staff operation metadata');
    if (this.operations.has(op.id)) throw new Error(`Duplicate staff operation: ${op.id}`);
    checkSchema(op.input, true);
    if (op.kind === 'read' && typeof op.mcpRead === 'object' && op.mcpRead.input) checkSchema(op.mcpRead.input, true);
    if ((!composed && !op.transports?.length) || op.transports.some(t => !t.path.startsWith('/api/') || !['GET', 'POST', 'PATCH', 'DELETE', 'PUT'].includes(t.method))) {
      throw new Error(`Staff operation ${op.id} must identify its native transport`);
    }
    if (op.kind === 'protected' && (!op.version.trim() || !op.effects.length || op.effects.some(e => !e.trim()))) {
      throw new Error(`Protected operation ${op.id} must declare a version and effects`);
    }
    this.operations.set(op.id, Object.freeze(op.kind === 'protected' ? { ...op, effects: Object.freeze([...op.effects]), ...(op.humanChallenge && typeof op.humanChallenge !== 'function' && {humanChallenge:Object.freeze(nativeHumanChallengeSchema.parse(op.humanChallenge))}) } : { ...op }));
  }

  /** Composition diagnostics only; not a caller-facing discovery surface. */
  implementsRead<S extends Schema>(def: Read<S>) {
    const mounted = this.operations.get(def.id);
    return mounted?.kind === 'read' && mounted.read === def.read && mounted.input === def.input &&
      mounted.available === def.available && mounted.authorize === def.authorize;
  }
  kindOf(id: string) { return this.operations.get(id)?.kind; }
  /** Native HTTP branch only: policy lookup precedes private input parsing and delivery.
   * No dispatch method can select this callback or get its unprojected browser response. */
  bindAttendedPost(selector:ReturnType<typeof attendedPaymentDecision>):RequestHandler {
    const {path}=selector,owners=Array.from(this.operations.values()).filter(op=>op.transports.includes(selector)),decide=privateDecisions.get(selector);
    if(arguments.length!==1||owners.length!==1||!decide||this.attendedPosts.has(path))throw new Error(`Invalid native payment decision: ${path}`);
    const id=owners[0].id;this.attendedPosts.set(path,id);
    return async(req,res,next)=>{try{
      if(req.method!=='POST'||req.route?.path!==path)throw new StaffOperationError(404,'Native payment route mismatch');
      const actor=staffActorFromRequest(req);await this.lookup(id,actor);
      await decide(req,res,actor);
    }catch(e){if(e instanceof StaffOperationError)return res.status(e.status).json({success:false,error:e.message});next(e);}};
  }
  retainsProjection(id: string) { const op = this.operations.get(id); return op?.kind === 'read' && op.retainProjection === true && !!op.evidence; }

  /** Diagnostic subset of the actual authorized catalog, never a discovery filter. */
  async readHistoryCoverage(actor: StaffOperationActor) {
    const offered = (await this.discover(actor)).filter(op => op.kind === 'read').map(op => op.id);
    return {offered, missingPolicy:offered.filter(id => {
      const op = this.operations.get(id);
      return op?.kind === 'read' && !op.evidence;
    })};
  }

  /** Diagnostics from the mounted catalog; this does not filter discovery. */
  async protectedHistoryCoverage(actor: StaffOperationActor) {
    const offered=(await this.discover(actor)).filter(op=>op.kind==='protected').map(op=>op.id);
    const protectedOp=(id:string)=>this.operations.get(id) as Extract<Operation,{kind:'protected'}>;
    return {offered,
      withoutReceiptAuthority:offered.filter(id=>!protectedOp(id).authorizeReceipt),
      withoutMinimalCompletion:offered.filter(id=>!protectedOp(id).authorizeReceipt||!protectedOp(id).completedReceipt),
      completedReviewUsesPreview:offered.filter(id=>!protectedOp(id).authorizeHistoricalReview)};
  }

  coverage() {
    return Array.from(this.operations.values(), op => ({ id: op.id, transports: op.transports.filter(t=>t.kind!=='attended-payment'||this.attendedPosts.get(t.path)===op.id).map(t=>({...t})) }));
  }

  mcpReadDisposition(id: string) {
    const op = this.operations.get(id);
    if (!op) return 'unregistered';
    if (op.kind !== 'read') return 'protected';
    if (op.requiresHistory || op.evidence?.requireReceipt) return 'requires_ph_history';
    if (op.transports.some(transport => transport.kind)) return 'requires_native_transport';
    return op.mcpRead ? 'available' : 'external_projection_unreviewed';
  }

  async discover(actor: StaffOperationActor, ids?: readonly string[], query = '') {
    return this.authorizedCatalog(actor, ids, query);
  }

  /** Request-scoped model index of the same native operations discover uses. */
  async modelCatalog(actor: StaffOperationActor) {
    const visible = await this.authorizedCatalog(actor);
    return visible.map(entry => {
      const op = this.operations.get(entry.id)!;
      return { id: entry.id, kind: staffDispatchKind(entry.kind),
        description: entry.description.replace(/\s+/g,' ').trim().slice(0,160), input: compactInput(operationInputSchema(op,actor) as Record<string, unknown>) };
    });
  }

  async discoverPage(actor: StaffOperationActor, options: { query?: string; ids?: readonly string[]; offset?: number; limit?: number; compact?: boolean; mcp?: boolean }) {
    const ids = options.mcp ? (options.ids ?? Array.from(this.operations.keys()))
      .filter(id => this.mcpReadDisposition(id) === 'available') : options.ids;
    const visible = await this.authorizedCatalog(actor, ids, options.query);
    const offset = options.offset ?? 0;
    const page = visible.slice(offset, options.limit === undefined ? undefined : offset + options.limit);
    return { total: visible.length, page: page.map(entry => {
      const op = this.operations.get(entry.id)!;
      const external = options.mcp && op.kind === 'read' && typeof op.mcpRead === 'object' ? op.mcpRead.input : undefined;
      const schema = external ? zodToJsonSchema(external, { $refStrategy: 'none' }) : operationInputSchema(op, actor);
      return options.compact ? { ...entry, input: compactInput(schema as Record<string, unknown>) }
        : { ...entry, inputSchema: schema };
    }) };
  }

  private async authorizedCatalog(actor: StaffOperationActor, ids?: readonly string[], query = '') {
    requireActor(actor);
    if (this.checkMembership && !await this.checkMembership(actor)) return [];
    const visible = [];
    // Some policies read current membership or feature settings. Share their
    // decision only within this enumeration, never across actors or requests.
    const decisions = new Map<Operation['available'], boolean>();
    const terms = query.toLowerCase().split(/[\s./_-]+/).filter(Boolean);
    const candidates = ids === undefined ? Array.from(this.operations.values())
      : Array.from(new Set(ids), id => this.operations.get(id));
    for (const op of candidates) {
      if (!op) continue;
      // Match only static metadata here. Counts and pagination still use authorized results.
      if (terms.length) {
        const text = `${op.id} ${op.description}`.toLowerCase();
        if (!terms.every(term => text.includes(term))) continue;
      }
      const policy = op.available;
      if (!decisions.has(policy)) decisions.set(policy, await policy(actor));
      if (decisions.get(policy)) visible.push(summary(op));
    }
    return visible.sort((a, b) => a.id.localeCompare(b.id));
  }

  private async lookup(id: string, actor: StaffOperationActor, tx?: StaffOperationTransaction) {
    requireActor(actor);
    if (this.checkMembership && !await this.checkMembership(actor, tx)) throw new StaffOperationError(403, 'Current staff membership required');
    const op = this.operations.get(id);
    if (!op || !(await op.available(actor, tx))) throw new StaffOperationUnavailable();
    return op;
  }

  async inspect(id: string, actor: StaffOperationActor) {
    const op = await this.lookup(id, actor);
    return { ...summary(op), inputSchema: operationInputSchema(op, actor), choices: await op.choices?.(actor) ?? {} };
  }

  /** Only attach to descriptors already released by authorized discovery or inspection. */
  inputGuidanceForAuthorizedDescriptor(id: string) {
    return this.operations.get(id)?.inputGuidance;
  }

  private async receiptAccess(id: string, actor: StaffOperationActor, snapshot: StaffOperationPreview, tx?: StaffOperationTransaction) {
    const op = await this.lookup(id, actor, tx);
    if (op.kind !== 'protected') throw new StaffOperationError(404, 'Receipt unavailable');
    const parsed = await op.input.safeParseAsync(snapshot.input);
    if (!parsed.success) throw new StaffOperationError(404, 'Receipt unavailable');
    if (op.inputForActor && !(await op.inputForActor(actor).safeParseAsync(snapshot.input)).success) throw new StaffOperationError(404, 'Receipt unavailable');
    if (op.authorizeReceipt) await op.authorizeReceipt(actor, parsed.data, tx, snapshot.preview.details);
    else await op.authorize(actor, parsed.data, tx);
    return {op, input:parsed.data};
  }

  async authorizeReceipt(id: string, actor: StaffOperationActor, snapshot: StaffOperationPreview, tx?: StaffOperationTransaction) {
    await this.receiptAccess(id, actor, snapshot, tx);
  }

  async authorizeCompletedReview(id: string, actor: StaffOperationActor, snapshot: StaffOperationPreview) {
    const {op,input} = await this.receiptAccess(id, actor, snapshot);
    if (op.version !== snapshot.version) return this.authorizeSavedReview(id,actor,snapshot);
    if (op.authorizeHistoricalReview) await op.authorizeHistoricalReview(actor, input, snapshot.preview.details);
    else if (fingerprint(await this.preview(id, actor, snapshot.input)) !== fingerprint(snapshot)) throw new StaffOperationError(403, 'Historical review unavailable');
  }

  async authorizeMinimalCompletion(id: string, actor: StaffOperationActor, snapshot: StaffOperationPreview) {
    const op = await this.lookup(id, actor);
    if (op.kind !== 'protected' || op.version !== snapshot.version || !op.completedReceipt || !op.authorizeReceipt) return;
    await this.receiptAccess(id, actor, snapshot);
    return op.completedReceipt;
  }

  private async authorizedInput(op: Operation, actor: StaffOperationActor, raw: unknown, tx?: StaffOperationTransaction) {
    const parsed = await op.input.safeParseAsync(raw);
    if (!parsed.success) throw new StaffInputValidationError(parsed.error);
    if (op.kind !== 'read' && op.inputForActor && !(await op.inputForActor(actor).safeParseAsync(raw)).success) {
      throw new StaffOperationError(403, 'One or more submitted fields are not available to this staff role.');
    }
    await op.authorize(actor, parsed.data, tx);
    return parsed.data;
  }

  async read(id: string, actor: StaffOperationActor, raw: unknown) {
    const op = await this.lookup(id, actor);
    if (op.kind !== 'read') throw new StaffOperationError(400, 'Operation is not a read');
    return op.read(actor, await this.authorizedInput(op, actor, raw));
  }

  async runWorkspace(id: string, actor: StaffOperationActor, raw: unknown, tx: StaffOperationTransaction) {
    if (!tx) throw new Error('Workspace operation requires a transaction');
    const op = await this.lookup(id, actor, tx);
    if (op.kind !== 'workspace') throw new StaffOperationError(400, 'Operation does not write working state');
    return op.execute(actor, await this.authorizedInput(op, actor, raw, tx), tx);
  }

  async readForDispatch(id:string, actor:StaffOperationActor, raw:unknown) {
    return this.readWithReceipt(id,actor,raw,false);
  }

  async readForMcp(id: string, actor: StaffOperationActor, raw: unknown) {
    if (this.mcpReadDisposition(id) !== 'available') throw new StaffOperationUnavailable();
    const op = await this.lookup(id, actor);
    if (op.kind !== 'read') throw new StaffOperationUnavailable();
    const external = typeof op.mcpRead === 'object' ? op.mcpRead : undefined;
    let args: Record<string, unknown> = {};
    if (external?.input) {
      const parsed = await external.input.safeParseAsync(raw);
      if (!parsed.success) throw new StaffInputValidationError(parsed.error);
      args = parsed.data;
      raw = external.nativeInput?.(args) ?? args;
    }
    const result = await this.dispatchRead(op, actor, raw, false, 'mcp');
    return external?.project ? { ...result, data: external.project(result.data, args) } : result;
  }

  async readWithReceipt(id:string, actor:StaffOperationActor, raw:unknown, captureReceipt=true) {
    const op=await this.lookup(id,actor);
    if(op.kind!=='read') throw new StaffOperationError(400,'Operation is not a read');
    return this.dispatchRead(op, actor, raw, captureReceipt);
  }

  private async dispatchRead(op: Extract<Operation, {kind:'read'}>, actor: StaffOperationActor, raw: unknown, captureReceipt: boolean, transport?: 'mcp') {
    if(op.dispatchInput){
      const validated=await op.dispatchInput(actor).safeParseAsync(raw);
      if(!validated.success) throw new StaffInputValidationError(validated.error);
    }
    const input=await this.authorizedInput(op,actor,raw);
    const native=await (transport ? op.read(actor,input,transport) : op.read(actor,input));
    const data=op.projectForDispatch ? op.projectForDispatch(actor,native,input) : native;
    let receipt:ReadReceipt|null=null;
    if (captureReceipt && op?.kind==='read' && op.evidence) try {
      const projection=readProjectionSchema.parse(op.evidence.capture(data,input,actor)), version=op.evidence.version;
      receipt=readReceiptSchema.parse({version,projection,binding:fingerprint([actor.organizationId,actor.userId,op.id,version,projection])});
    } catch {
      if (op.evidence.requireReceipt || op.requiresHistory) throw new StaffOperationError(422,'This projection cannot be verified for conversation history. Use the browser view.');
    }
    const record = op?.kind === 'read' && op.recordLink ? (data == null ? null : op.recordLink(data)) : undefined;
    const links=op.sourceLinks ? op.sourceLinks(data,input).slice(0,10) : undefined;
    return {data,receipt,record,...(links?.length && {links})};
  }

  async verifyReadReceipt(id:string, actor:StaffOperationActor, raw:unknown) {
    const op=await this.lookup(id,actor), receipt=readReceiptSchema.parse(raw);
    if (op.kind!=='read' || !op.evidence || receipt.version!==op.evidence.version ||
      receipt.binding!==fingerprint([actor.organizationId,actor.userId,id,receipt.version,receipt.projection]) ||
      !await op.evidence.reauthorize(actor,receipt.projection)) throw new StaffOperationError(403,'Read receipt unavailable');
  }

  async preview(id: string, actor: StaffOperationActor, raw: unknown, tx?: StaffOperationTransaction): Promise<StaffOperationPreview> {
    const op = await this.lookup(id, actor, tx);
    if (op.kind !== 'protected') throw new StaffOperationError(400, 'Operation is not protected');
    const input = await this.authorizedInput(op, actor, raw, tx);
    return this.reviewSnapshot(op,input,op.version,await op.preview(actor,input,tx));
  }

  async authorizeSavedReview(id:string,actor:StaffOperationActor,snapshot:StaffOperationPreview):Promise<void> {
    const op=await this.lookup(id,actor);
    if(op.kind!=='protected') throw new StaffOperationError(403,'Historical review unavailable');
    const input=await this.authorizedInput(op,actor,snapshot.input);
    const format=snapshot.version===op.version ? op.preview : op.historicalPreviews && Object.hasOwn(op.historicalPreviews,snapshot.version) ? op.historicalPreviews[snapshot.version] : undefined;
    if(!format || fingerprint(this.reviewSnapshot(op,input,snapshot.version,await format(actor,input)))!==fingerprint(snapshot)) throw new StaffOperationError(403,'Historical review unavailable');
  }

  private reviewSnapshot(op:Extract<Operation,{kind:'protected'}>,input:Record<string,unknown>,version:string,{revision,summary,details}:Preview & {revision:string}):StaffOperationPreview {
    if (!revision?.trim() || !summary?.trim() || !details || Array.isArray(details) || typeof details !== 'object') throw new Error('Invalid protected operation preview');
    const humanChallenge=resolveHumanChallenge(op,input);
    return { version, revision, input: reviewRecord(input), preview: { summary, details: reviewRecord(details) }, effects: [...op.effects], ...(humanChallenge && {humanChallenge}) };
  }

  /** For authenticated native routes and the confirmed review transaction only. */
  async execute(id: string, actor: StaffOperationActor, raw: unknown, tx: StaffOperationTransaction, go?: {humanChallenge?: unknown}) {
    if (!tx) throw new Error('Protected execution requires a transaction');
    const op = await this.lookup(id, actor, tx);
    if (op.kind !== 'protected') throw new StaffOperationError(400, 'Operation is not protected');
    const input = await this.authorizedInput(op, actor, raw, tx);
    verifyHumanChallenge(resolveHumanChallenge(op,input),go);
    return op.execute(actor,input,tx);
  }
}

// A live registry on the application, never a process-global catalog or an import-time registration.
const registryKey = Symbol.for('printershero.staffOperations');
export function staffOperationsFor(app: Express): StaffOperationRegistry {
  const owner = app as Express & { [registryKey]?: StaffOperationRegistry };
  if (!Object.hasOwn(owner, registryKey)) Object.defineProperty(owner, registryKey, { value: new StaffOperationRegistry() });
  return owner[registryKey]!;
}
