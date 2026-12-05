import {createHash} from 'node:crypto';
import {z} from 'zod';
import type {StaffOperationActor} from './index';

const hash = z.string().regex(/^[a-f0-9]{64}$/);
// No free text, query parameters, raw results or bearer tokens in durable receipts.
export const readProjectionSchema = z.object({view:z.number().int().min(0).max(255), rows:z.array(z.object({ref:z.string().uuid(), fingerprint:hash}).strict()).max(200)}).strict();
export const readReceiptSchema = z.object({version:z.number().int().positive(), projection:readProjectionSchema, binding:hash}).strict();
export type ReadProjection = z.infer<typeof readProjectionSchema>;
export type ReadReceipt = z.infer<typeof readReceiptSchema>;
export interface ReadEvidencePolicy {
  version:number;
  capture(result:unknown):ReadProjection;
  reauthorize(actor:StaffOperationActor, projection:ReadProjection):Promise<boolean>;
}
export function fingerprint(value:unknown) {
  const json=JSON.stringify(value, (_key,v)=>v && typeof v==='object' && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]])) : v);
  if (typeof json!=='string' || Buffer.byteLength(json)>512_000) throw new Error('Unverifiable projection');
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
