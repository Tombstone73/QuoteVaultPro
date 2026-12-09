import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { auditLogs, insertFormulaTemplateSchema, insertPricingFormulaSchema } from '@shared/schema';
import { db } from '../db';
import { SharedRepository } from '../storage/shared.repo';
import { boundedStaffDocument } from './boundedStaffDocument';
import { fingerprint } from './readEvidence';
import { defineStaffProtected, StaffOperationError, type StaffOperationActor, type StaffOperationTransaction } from './index';
import { writePricingLibrary } from './pricingLibrary';
import { settingsReceiptOwner } from './settingsCapture';

const formula = insertPricingFormulaSchema.extend({config:boundedStaffDocument(z.record(z.unknown())).nullable().optional()}).strict();
const template = insertFormulaTemplateSchema.strict();
const hasFields = (v:object) => Object.keys(v).length > 0;
const formulaEdit = formula.partial().strict().refine(hasFields);
const templateEdit = template.partial().strict().refine(hasFields);
const operations = {
  'pricing.create_formula': {kind:'formula',edit:false,path:'/api/pricing-formulas'},
  'pricing.create_template': {kind:'template',edit:false,path:'/api/formula-templates'},
  'pricing.apply_formula_input': {kind:'formula',edit:true,path:'/api/pricing-formulas/:id'},
  'pricing.apply_template_input': {kind:'template',edit:true,path:'/api/formula-templates/:id'},
} as const;
export type PricingInputOperation = keyof typeof operations;
const admin = (a:StaffOperationActor) => ['owner','admin'].includes(a.organizationRole ?? '');
const ids = (rows:{id:string;name:string}[]) => rows.map(({id,name})=>({id,name})).sort((a,b)=>a.id.localeCompare(b.id));

async function resolveInput(op:PricingInputOperation, a:StaffOperationActor, targetId:string|null, raw:unknown, tx?:StaffOperationTransaction) {
  const {kind,edit}=operations[op];
  if (edit !== Boolean(targetId)) throw new StaffOperationError(400,'Invalid pricing editor target');
  const repo=new SharedRepository(tx);
  const fields=(kind==='formula' ? edit ? formulaEdit : formula : edit ? templateEdit : template).parse(raw);
  const current=targetId ? kind==='formula' ? await repo.getPricingFormulaById(a.organizationId,targetId) : await repo.getFormulaTemplateById(a.organizationId,targetId) : null;
  if (edit && !current) throw new StaffOperationError(404,'Pricing library record not found');
  const defaults=kind==='formula' ? {isActive:true,description:null,expression:null,code:null,config:null} : {isActive:true,description:null,category:null};
  const after={...(current ?? defaults),...fields};
  const linked=kind==='formula' && targetId ? (await repo.getPricingFormulaWithProducts(a.organizationId,targetId))?.products ?? [] : [];
  const beforeProducts=kind==='template' && current && 'formula' in current ? await repo.getProductsByTemplateExpression(a.organizationId,current.formula) : linked;
  const afterProducts=kind==='template' && 'formula' in after && typeof after.formula==='string' ? await repo.getProductsByTemplateExpression(a.organizationId,after.formula) : linked;
  const details={targetId,before:current ?? null,after,productsBefore:ids(beforeProducts),productsAfter:ids(afterProducts),
    productEffect:kind==='formula'?'Existing product links stay in place. Future calculations using this formula use the saved definition.':'Product matches use exact expression text; no product is rewritten.',
    historyEffect:'Stored costs, historical quote and invoice amounts, and snapshots are unchanged.'};
  return {fields,details,revision:fingerprint(details,16*1024*1024)};
}

// Staging is a browser transport only. Nothing in the model-facing contract accepts expression text or JSON config.
export async function capturePricingInput(op:PricingInputOperation,a:StaffOperationActor,id:string|null,raw:unknown,tx:StaffOperationTransaction) {
  if (!admin(a)) throw new StaffOperationError(403,'Organization administrator required');
  const {fields,revision,details}=await resolveInput(op,a,id,raw,tx);
  const captureId=randomUUID();
  await tx.execute(sql`delete from pricing_library_inputs where expires_at <= now()`);
  await tx.execute(sql`insert into pricing_library_inputs (id,organization_id,user_id,operation,target_id,fields,revision,expires_at)
    values (${captureId},${a.organizationId},${a.userId},${op},${id},${JSON.stringify(fields)}::jsonb,${revision},now()+interval '20 minutes')`);
  return {captureId,operation:op,review:details};
}

async function captured(op:PricingInputOperation,a:StaffOperationActor,captureId:string,tx?:StaffOperationTransaction,consume=false) {
  const predicate=sql`id=${captureId} and organization_id=${a.organizationId} and user_id=${a.userId} and operation=${op} and expires_at > clock_timestamp()`;
  const query=consume ? sql`delete from pricing_library_inputs where ${predicate} returning target_id, fields, revision` : sql`select target_id, fields, revision from pricing_library_inputs where ${predicate}`;
  const [row]=(await (tx ?? db).execute(query)).rows;
  if (!row) throw new StaffOperationError(404,'Editor input unavailable or expired. Prepare a new input in the browser.');
  const targetId=row.target_id as string|null;
  const resolved=await resolveInput(op,a,targetId,row.fields,tx);
  if (resolved.revision!==row.revision) throw new StaffOperationError(409,'Pricing definition or product matches changed. Review again in the browser.');
  return {...resolved,targetId};
}

// Native editors receive their full saved record. GO receipts never contain authored expressions or config blobs.
const nativeResults=new WeakMap<object,unknown>();
export const pricingEditorResult=(receipt:object)=>nativeResults.get(receipt) ?? receipt;
function receipt(record:object) {
  const result={id:'id' in record?record.id:null,success:true};
  nativeResults.set(result,record);
  return result;
}
function reviewFields(record:object|null) {
  if (!record) return null;
  return Object.fromEntries(Object.entries(record).map(([key,value])=>[key,
    ['expression','formula','config'].includes(key) && value!=null ? {source:'Native pricing editor',fingerprint:fingerprint(value,4*1024*1024)} : value]));
}

export const pricingInputOperations=(Object.keys(operations) as PricingInputOperation[]).map(id=>{
  const {kind,edit,path}=operations[id];
  return defineStaffProtected({id,version:'1',available:admin,authorize:()=>{},authorizeReceipt:settingsReceiptOwner,input:z.object({captureId:z.string().uuid()}).strict(),
    description:`${edit?'Update':'Create'} a pricing ${kind} with the reference from Prepare for review in its native editor. No expression is evaluated.`,
    transports:[{method:edit?'PATCH':'POST',path}],effects:[`${edit?'Update':'Create'} the pricing ${kind} and write an actor audit entry. Do not rewrite products or historical financial records.`],
    preview:async(a,{captureId},tx)=>{
      const {details,revision}=await captured(id,a,captureId,tx);
      return {revision,details:{...details,before:reviewFields(details.before),after:reviewFields(details.after),organizationId:a.organizationId,ownerId:a.userId},summary:`${edit?'Update':'Create'} pricing ${kind}: ${details.after.name}`};
    },execute:async(a,{captureId},tx)=>{
      const {fields,targetId}=await captured(id,a,captureId,tx,true);
      if (targetId) return receipt(await writePricingLibrary(tx,a,kind,targetId,fields));
      const repo=new SharedRepository(tx);
      const created=kind==='formula' ? await repo.createPricingFormula(a.organizationId,formula.parse(fields)) : await repo.createFormulaTemplate(a.organizationId,template.parse(fields));
      await tx.insert(auditLogs).values({organizationId:a.organizationId,userId:a.userId,entityType:`pricing_${kind}`,entityId:created.id,actionType:'CREATE',description:`Created pricing ${kind}`,newValues:created});
      return receipt(created);
    },
  });
});
