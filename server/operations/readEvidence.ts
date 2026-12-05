import {createHash} from 'node:crypto';
import {z} from 'zod';
import type {StaffOperationActor} from './index';

const hash = z.string().regex(/^[a-f0-9]{64}$/);
// No free text, query parameters, raw results or bearer tokens in durable receipts.
export const readProjectionSchema = z.object({view:z.number().int().min(0).max(255), rows:z.array(z.object({ref:z.string().uuid(), fingerprint:hash}).strict()).max(200), sealedPreview:z.string().min(38).max(32768).regex(/^[A-Za-z0-9_-]+$/).optional()}).strict();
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

/** Native list owners supply the current scoped projection query. Never capture rows omitted by pagination as if they had been checked. */
export function listReadEvidence(load:(actor:StaffOperationActor, ids:string[], view:number)=>Promise<unknown>, project = completeList):ReadEvidencePolicy {
  return {version:1,capture(result) {
    const {rows,view}=project(result);
    if (rows.length>200) throw new Error('Receipt too large');
    return {view, rows:rows.map(row=>({ref:z.string().uuid().parse(row.id),fingerprint:fingerprint(row)}))};
  },async reauthorize(actor,receipt) {
    const current=project(await load(actor,receipt.rows.map(row=>row.ref),receipt.view));
    const byId=new Map(current.rows.map(row=>[row.id,fingerprint(row)]));
    return receipt.view===current.view && receipt.rows.every(row=>byId.get(row.ref)===row.fingerprint);
  }};
}
function completeList(value:unknown):{rows:Record<string,unknown>[];view:number} {
  const rows=z.array(z.record(z.unknown())).max(200);
  if (Array.isArray(value)) return {rows:rows.parse(value),view:0};
  const p=z.object({items:rows,page:z.literal(1),pageSize:z.number().int().positive(),totalCount:z.number().int().nonnegative(),totalPages:z.number().int().max(1),hasNext:z.literal(false),hasPrev:z.literal(false)}).strict().parse(value);
  if (p.totalCount!==p.items.length) throw new Error('Incomplete row projection');
  return {view:1,rows:p.items};
}
