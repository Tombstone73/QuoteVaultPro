import {createCipheriv, createDecipheriv, createHash, createHmac, randomBytes} from 'node:crypto';
import {z} from 'zod';
import type {StaffOperationActor} from './index';

const hash = z.string().regex(/^[a-f0-9]{64}$/);
// No free text, query parameters, raw results or bearer tokens in durable receipts.
const safeSelector=z.union([z.string().uuid(),z.string().date(),z.number().int().min(0).max(127)]);
const selectors=z.array(safeSelector.nullable()).max(8);
export const readProjectionSchema = z.object({view:z.number().int().min(0).max(255), rows:z.array(z.object({ref:z.string().uuid(), fingerprint:hash}).strict()).max(200), sealedPreview:z.string().min(38).max(32768).regex(/^[A-Za-z0-9_-]+$/).optional(),exact:z.object({selectors,display:hash,contract:hash}).strict().optional()}).strict();
export const readReceiptSchema = z.object({version:z.number().int().positive(), projection:readProjectionSchema, binding:hash}).strict();
export type ReadProjection = z.infer<typeof readProjectionSchema>;
export type ReadReceipt = z.infer<typeof readReceiptSchema>;
export interface ReadEvidencePolicy {
  /** Do not release data to a conversation that cannot subsequently reauthorize it. */
  requireReceipt?: boolean;
  version:number;
  capture(result:unknown,input?:unknown,actor?:StaffOperationActor):ReadProjection;
  reauthorize(actor:StaffOperationActor, projection:ReadProjection):Promise<boolean>;
}

/** Compare what a native read disclosed, rather than the mutable business
 * values. A changed field or linked row must be reviewed by the native read
 * again, while an edit to an existing value does not erase its history. */
function disclosureFingerprint(value: unknown): string {
  let visited = 0;
  const shape = (item: unknown, depth: number): unknown => {
    if (++visited > 20_000 || depth > 32) throw new Error('Read disclosure is too large');
    if (Array.isArray(item)) return item.map(child => shape(child,depth+1))
      .sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b)));
    if (item && typeof item === 'object') {
      const fields = Object.entries(item).sort(([a],[b])=>a.localeCompare(b));
      return fields.map(([key,child])=>[key,
        /(?:^id$|_id$|Id$)/.test(key) && (typeof child === 'string' || typeof child === 'number')
          ? ['identity',child] : shape(child,depth+1)]);
    }
    return 'value';
  };
  return fingerprint(shape(value,0));
}

/** Opt in only after the native read's row, linked-record and field visibility
 * has been reviewed. Store sealed inputs and a disclosure fingerprint, then
 * run that native read for every historical release. */
export function nativeReplayEvidence(operation: string,
  reload: (actor: StaffOperationActor, input: unknown) => Promise<unknown>): ReadEvidencePolicy {
  const exact = sealedReadEvidence(operation,z.unknown(),
    async (actor,input)=>disclosureFingerprint(await reload(actor,input)));
  return {version:1,requireReceipt:true,
    capture(result,raw,actor) {
      return exact.capture(disclosureFingerprint(result),raw,actor);
    },
    reauthorize:exact.reauthorize};
}

/** Only for a fixed projection whose entire disclosure is governed by the
 * operation's current membership and availability policy, with no row ACL. */
export function tenantProjectionEvidence(version = 1): ReadEvidencePolicy {
  return {version,capture:()=>({view:254,rows:[]}),
    reauthorize:async (_actor,receipt)=>receipt.view===254 && receipt.rows.length===0};
}

/** The native owner supplies the identities disclosed by a fixed projection
 * and a current visibility query, not a comparison of historical values.
 * The registry separately rechecks membership, grants and operation availability. */
export function scopedReadEvidence(
  legacy: ReadEvidencePolicy,
  disclosed: (result: unknown, input: unknown) => readonly string[],
  visible: (actor: StaffOperationActor, refs: string[]) => Promise<readonly string[]>,
  scopeVersion = 1,
): ReadEvidencePolicy {
  const scopeFingerprint = (ref: string) => fingerprint(['native-visibility',scopeVersion,ref]);
  return {version:legacy.version, requireReceipt:legacy.requireReceipt,
    capture(result,input) {
      return {view:255,rows:Array.from(new Set(disclosed(result,input)),ref=>({ref,fingerprint:scopeFingerprint(ref)}))};
    },
    async reauthorize(actor, receipt) {
      if (receipt.view !== 255) return legacy.reauthorize(actor,receipt);
      const refs=receipt.rows.map(row=>row.ref);
      if (receipt.rows.some(row=>row.fingerprint!==scopeFingerprint(row.ref))) return false;
      const allowed=new Set(await visible(actor,refs));
      return refs.every(id=>allowed.has(id));
    }};
}

/** A bounded native parent projection. Match membership of disclosed children,
 * not their mutable values or the order of the current result. */
export function parentScopedReadEvidence<T, I>(parent: (input: I) => string,
  children: (result: T) => readonly string[], visible: (actor: StaffOperationActor, parentId: string, ids: string[]) => Promise<readonly string[]>): ReadEvidencePolicy {
  const entry = (ref: string, kind: string) => ({ref, fingerprint:fingerprint(['parent-scope:v1',kind,ref])});
  return {version:1,capture(result,input) {
    return {view:1,rows:[entry(parent(input as I),'parent'),...Array.from(new Set(children(result as T)),id=>entry(id,'child'))]};
  },async reauthorize(actor,{view,rows:[root,...rows]}) {
    if(view!==1 || !root || root.fingerprint!==entry(root.ref,'parent').fingerprint || rows.some(row=>row.fingerprint!==entry(row.ref,'child').fingerprint)) return false;
    const ids=rows.map(row=>row.ref);
    const allowed=new Set(await visible(actor,root.ref,ids));
    return ids.every(id=>allowed.has(id));
  }};
}

/** A domain declaration of purity and nonsecret selectors; never derive this from a GET verb or field name. */
export type PureReadFields = Readonly<Record<string,'uuid'|'date'|readonly string[]>>;
export function pureReadEvidence(fields:PureReadFields,reload:(actor:StaffOperationActor,input:Record<string,unknown>)=>Promise<unknown>):ReadEvidencePolicy {
  const entries=Object.entries(fields).sort(([a],[b])=>a.localeCompare(b)), contract=fingerprint(entries);
  if(entries.length>8 || entries.some(([,type])=>Array.isArray(type) && (type.length>128 || new Set(type).size!==type.length))) throw new Error('Invalid pure read options');
  return {version:1,capture(display,input) {
    const args=z.record(z.unknown()).parse(input);
    if(Object.keys(args).some(key=>!Object.hasOwn(fields,key))) throw new Error('Unreviewed replay field');
    const values=entries.map(([key,type])=>{
      const v=args[key]; if(v===undefined) return null;
      if(type==='uuid') return z.string().uuid().parse(v);
      if(type==='date') return z.string().date().parse(v);
      const index=type.indexOf(z.string().parse(v)); if(index<0) throw new Error('Unknown replay option');return index;
    });
    return {view:3,rows:[],exact:{contract,selectors:values,display:fingerprint(display)}};
  },async reauthorize(actor,{view,exact}) {
    if(view!==3 || exact?.contract!==contract || exact.selectors.length!==entries.length) return false;
    const args:Record<string,unknown>={};
    for(let index=0;index<entries.length;index++) {
      const [key,type]=entries[index];
      const v=exact.selectors[index]; if(v===null) continue;
      if(type==='uuid') args[key]=z.string().uuid().parse(v);
      else if(type==='date') args[key]=z.string().date().parse(v);
      else {if(typeof v!=='number' || v>=type.length)return false;args[key]=type[v];}
    }
    return fingerprint(await reload(actor,args))===exact.display;
  }};
}

/** One exact displayed result, followed by opaque selectors for rebuilding its conditional view. */
export function dynamicChoiceEvidence<T>(options: {
  target:(display:T)=>string;
  selectors:(input:unknown)=>unknown[];
  reload:(actor:StaffOperationActor,ref:string,selectorHashes:string[])=>Promise<T>;
}):ReadEvidencePolicy {
  return {version:1,capture(result,input) {
    const ref=z.string().uuid().parse(options.target(result as T));
    return {view:2,rows:[result,...options.selectors(input)].map(value=>({ref,fingerprint:fingerprint(value)}))};
  },async reauthorize(actor,{rows,view}) {
    const [display,...selectors]=rows;
    if(view!==2 || !display || selectors.some(s=>s.ref!==display.ref)) return false;
    const current=await options.reload(actor,display.ref,selectors.map(s=>s.fingerprint));
    return fingerprint(current)===display.fingerprint;
  }};
}
export function fingerprint(value:unknown, maxBytes = 512_000) {
  const json=JSON.stringify(value, (_key,v)=>v && typeof v==='object' && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]])) : v);
  if (typeof json!=='string' || Buffer.byteLength(json)>maxBytes) throw new Error('Unverifiable projection');
  return createHash('sha256').update(json).digest('hex');
}

/** Exact replay for native reads whose validated filters include private text. */
export function sealedReadEvidence<S extends z.ZodTypeAny>(operation: string, schema:S,
  reload:(actor:StaffOperationActor,input:z.output<S>)=>Promise<unknown>):ReadEvidencePolicy {
  const key = () => {
    const secret = process.env.SESSION_SECRET;
    if (!secret?.trim()) throw new Error('Read receipt sealing unavailable');
    return createHmac('sha256', secret).update('native-read-receipt:v1').digest();
  };
  const binding = (actor: StaffOperationActor) => Buffer.from(JSON.stringify([operation,actor.organizationId,actor.userId]));
  return {version:1,capture(result,input,actor) {
    if (!actor) throw new Error('Read receipt requires an actor');
    const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm',key(),iv);
    cipher.setAAD(binding(actor));
    const payload = JSON.stringify({input:schema.parse(input),digest:fingerprint(result)});
    const data = Buffer.concat([cipher.update(payload,'utf8'),cipher.final()]);
    return {view:4,rows:[],sealedPreview:Buffer.concat([iv,cipher.getAuthTag(),data]).toString('base64url')};
  },async reauthorize(actor,{view,rows,sealedPreview}) {
    if (view!==4 || rows.length || !sealedPreview) return false;
    const data = Buffer.from(sealedPreview,'base64url');
    const cipher = createDecipheriv('aes-256-gcm',key(),data.subarray(0,12));
    cipher.setAAD(binding(actor)); cipher.setAuthTag(data.subarray(12,28));
    const {input,digest}=z.object({input:schema,digest:hash}).strict().parse(JSON.parse(Buffer.concat([cipher.update(data.subarray(28)),cipher.final()]).toString('utf8')));
    return fingerprint(await reload(actor,input))===digest;
  }};
}

/** Native list owners supply the current scoped projection query. Never capture rows omitted by pagination as if they had been checked. */
export function listReadEvidence(load:(actor:StaffOperationActor, ids:string[], view:number)=>Promise<unknown>, project = completeList, historicalRowAccess = false):ReadEvidencePolicy {
  return {version:1,capture(result) {
    const {rows,view}=project(result);
    if (rows.length>200) throw new Error('Receipt too large');
    return {view, rows:rows.map(row=>({ref:z.string().uuid().parse(row.id),fingerprint:fingerprint(historicalRowAccess ? ['scoped-row:v1',row.id] : row)}))};
  },async reauthorize(actor,receipt) {
    const current=project(await load(actor,receipt.rows.map(row=>row.ref),receipt.view));
    const byId=new Map(current.rows.map(row=>[row.id,fingerprint(row)]));
    return receipt.view===current.view && receipt.rows.every(row=>byId.has(row.ref) &&
      (byId.get(row.ref)===row.fingerprint || historicalRowAccess && fingerprint(['scoped-row:v1',row.ref])===row.fingerprint));
  }};
}
function completeList(value:unknown):{rows:Record<string,unknown>[];view:number} {
  const rows=z.array(z.record(z.unknown())).max(200);
  if (Array.isArray(value)) return {rows:rows.parse(value),view:0};
  const p=z.object({items:rows,page:z.literal(1),pageSize:z.number().int().positive(),totalCount:z.number().int().nonnegative(),totalPages:z.number().int().max(1),hasNext:z.literal(false),hasPrev:z.literal(false)}).strict().parse(value);
  if (p.totalCount!==p.items.length) throw new Error('Incomplete row projection');
  return {view:1,rows:p.items};
}
