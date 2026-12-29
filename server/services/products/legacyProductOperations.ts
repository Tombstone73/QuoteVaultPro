import type {Express} from 'express';
import {createHash, randomUUID} from 'node:crypto';
import {and,desc,eq,sql} from 'drizzle-orm';
import {z} from 'zod';
import {auditLogs,insertProductSchema,insertProductOptionSchema,insertProductVariantSchema,materials,pbv2TreeVersions,products} from '@shared/schema';
import {DEFAULT_VALIDATE_OPTS,validateTreeForPublish} from '@shared/pbv2/validator';
import {db} from '../../db';
import {defineStaffRead,defineStaffProtected,staffOperationsFor,StaffOperationError,type StaffOperationActor as Actor,type StaffOperationTransaction as Tx} from '../../operations';
import {boundedStaffDocument} from '../../operations/boundedStaffDocument';
import {SharedRepository} from '../../storage/shared.repo';
import {readPbv2OverrideConfig,writePbv2OverrideConfig} from '../../lib/pbv2OverrideConfig';
import {loadProductPublishReferences} from './canonicalProductPublishOperations';
import {validatePbv2MaterialReferences} from '../pbv2MaterialValidation';
import {productCsvTemplate,productCsvExport,processProductCsv,productCsvBatches} from './legacyProductCsv';
import {registerProductPatch} from './productPatch';
import {mcpPage} from '../mcp/readPage';

const id=z.string().trim().min(1);
const target=z.object({productId:id}).strict();
export const productAdmin=(a:Actor)=>a.organizationRole==='owner'||a.organizationRole==='admin';
export const fingerprint=(v:unknown)=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
export async function scopedProduct(a:Actor,productId:string,tx?:Tx){
  const [p]=await (tx??db).select().from(products).where(and(eq(products.id,productId),eq(products.organizationId,a.organizationId))).limit(1);
  if(!p)throw new StaffOperationError(404,'Product not found');return p;
}
const policy={available:productAdmin,authorize:async(a:Actor,input:{productId:string},tx?:Tx)=>{await scopedProduct(a,input.productId,tx);}};
export class OverrideError extends StaffOperationError {constructor(status:number,msg:string,readonly findings:unknown[]){super(status,msg);}}

async function csvPlan(text:string){
  let n=0;const groups:{name:string;variants:number;options:number}[]=[];
  const result=await processProductCsv(text,{
    product:async v=>{insertProductSchema.parse(v);groups.push({name:v.name,variants:0,options:0});return {id:String(groups.length-1)};},
    variant:async v=>{insertProductVariantSchema.parse(v);groups[Number(v.productId)].variants++;},
    option:async v=>{insertProductOptionSchema.parse(v);groups[Number(v.productId)].options++;return {id:`o${++n}`};},
  });
  if(!groups.length)throw new StaffOperationError(400,'CSV must include a PRODUCT row');
  if(groups.length>100)throw new StaffOperationError(413,'Stage batches of up to 100 PRODUCT groups, keeping every VARIANT and OPTION with its PRODUCT');
  return {counts:result.imported,groups};
}
function checkedCsv(text:unknown):string {
  if(typeof text!=='string'||!text.length||text.includes('\0'))throw new StaffOperationError(400,'CSV data is required');
  if(Buffer.byteLength(text)>3145728)throw new StaffOperationError(413,'Stage complete product groups in batches under 3 MB');
  return text;
}

const stageId='products.stage_csv';
const browserCsv=new WeakMap<Actor,{attachmentId:string;text:string}>();
export function nativeCsvForm(actor:Actor,csvData:unknown){
  const bound={...actor},attachmentId=randomUUID();
  browserCsv.set(bound,{attachmentId,text:checkedCsv(csvData)});
  return {actor:bound,input:{attachmentId}};
}
async function stagePlan(actor:Actor,attachmentId:string,tx?:Tx){
  const local=browserCsv.get(actor);
  let text:string,identity:string;
  if(local?.attachmentId===attachmentId){text=local.text;identity='browser';}
  else {
    if(!actor.sourceContext?.activeAttachmentIds.includes(attachmentId))throw new StaffOperationError(409,'Select a current product CSV original');
    const {readCurrentDocumentOriginal}=await import('../purchasing/currentDocumentOriginal');
    const f=await readCurrentDocumentOriginal(actor,attachmentId,tx);
    if(!('fileRecordId' in f)||!f.fileName.toLowerCase().endsWith('.csv')||f.bytes.length>3145728)throw new StaffOperationError(400,'Select a product CSV original under 3 MB');
    try{text=checkedCsv(new TextDecoder('utf-8',{fatal:true}).decode(f.bytes));}catch{throw new StaffOperationError(400,'Expected UTF-8 CSV text');}
    identity=fingerprint([actor.sourceContext.conversationId,attachmentId,f.fileRecordId,f.sha256]);
  }
  if(tx)await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${actor.organizationId+':'+actor.userId+':product-csv'},0))`);
  const database=tx??db;
  const [last]=await database.select({id:auditLogs.id,data:auditLogs.newValues}).from(auditLogs).where(and(eq(auditLogs.organizationId,actor.organizationId),eq(auditLogs.userId,actor.userId),eq(auditLogs.entityType,'product_csv_stage'))).orderBy(desc(auditLogs.createdAt),desc(auditLogs.id)).limit(1);
  const stored=(await database.execute(sql`select id, expires_at>now() as active from product_csv_sources where organization_id=${actor.organizationId} and user_id=${actor.userId} order by id`)).rows;
  const prior=stored.filter(r=>r.active).map(r=>String(r.id));
  const parts=await Promise.all(productCsvBatches(text).map(async csv=>({csv,manifest:await csvPlan(csv)})));
  const digest=fingerprint(parts.map(p=>p.csv));
  const receipt=last?.data as {digest?:string;ids?:string[]}|undefined;
  let reuse:string[]|undefined;
  if(receipt?.digest===digest){
    // Imports delete their source row. Expiration alone leaves the row, so a
    // completely unconsumed expired manifest can be safely staged again.
    if(!receipt.ids||receipt.ids.length!==parts.length||!receipt.ids.every(id=>stored.some(r=>r.id===id)))throw new StaffOperationError(409,'This manifest contains an already consumed batch; do not recreate imported batches.');
    if(receipt.ids.every(id=>prior.includes(id)))reuse=receipt.ids;
  }
  return {parts,digest,reuse,prior,revision:fingerprint([identity,digest,last?.id??null,prior])};
}
async function csvSource(a:Actor,sourceId:string,tx?:Tx){
  const {rows}=await (tx??db).execute(sql`select csv_text from product_csv_sources where id=${sourceId} and organization_id=${a.organizationId} and user_id=${a.userId} and expires_at>now()`);
  if(!rows[0])throw new StaffOperationError(404,'Staged product CSV expired, replaced or unavailable');return String(rows[0].csv_text);
}
const optionFields=insertProductOptionSchema.omit({productId:true}).strict();
const optionChange=z.discriminatedUnion('kind',[z.object({kind:z.literal('create'),form:boundedStaffDocument(optionFields)}).strict(),z.object({kind:z.literal('update'),id,form:boundedStaffDocument(optionFields.partial())}).strict(),z.object({kind:z.literal('delete'),id}).strict()]);
const overrideChange=z.discriminatedUnion('kind',[z.object({kind:z.literal('save'),treeJsonText:z.string().min(1),enable:z.boolean()}).strict(),z.object({kind:z.literal('toggle'),enabled:z.boolean()}).strict(),z.object({kind:z.literal('disable')}).strict()]);
async function overrideTarget(a:Actor,productId:string,tx?:Tx){const p=await scopedProduct(a,productId,tx),cfg=readPbv2OverrideConfig(p.pricingProfileConfig);const [tree]=cfg.treeVersionId?await (tx??db).select().from(pbv2TreeVersions).where(and(eq(pbv2TreeVersions.organizationId,a.organizationId),eq(pbv2TreeVersions.productId,productId),eq(pbv2TreeVersions.id,cfg.treeVersionId),eq(pbv2TreeVersions.status,'ARCHIVED'))).limit(1):[];return {p,cfg,tree};}
function parseOverride(text:string){try{return JSON.parse(text);}catch{throw new OverrideError(400,'Override JSON invalid',[{severity:'ERROR',code:'PBV2_E_OVERRIDE_JSON_PARSE',message:'Invalid JSON',path:'override.treeJsonText'}]);}}
async function validateOverride(p:typeof products.$inferSelect,tree:any,tx?:Tx){const refs=await loadProductPublishReferences(tx??db,p,tree);const check=validateTreeForPublish(tree,DEFAULT_VALIDATE_OPTS);const findings=[...check.findings,...validatePbv2MaterialReferences({treeJson:tree,productPrimaryMaterialId:p.primaryMaterialId,materials:refs.materials})];return {findings,refs,success:!findings.some(f=>f.severity==='ERROR')};}

export function registerLegacyProductOperations(app:Express){
  const ops=staffOperationsFor(app),empty=z.object({}).strict();
  registerProductPatch(app);
  ops.register(defineStaffProtected({id:stageId,version:'1',description:'Review and stage the selected original as complete product, variant and option import batches. Does not import catalog records.',transports:[{method:'POST',path:'/api/products/import/stage'}],input:z.object({attachmentId:z.string().uuid()}).strict(),available:productAdmin,authorize:()=>{},choices:async a=>({attachmentIds:a.sourceContext?.activeAttachmentIds??[]}),effects:['Reuse identical active batches or replace this administrator\'s staged batches','No product, variant or option is created'],preview:async(a,{attachmentId},tx)=>{
    const plan=await stagePlan(a,attachmentId,tx);return {summary:`Stage ${plan.parts.length} product import batch(es)`,revision:plan.revision,details:{batches:plan.parts.map(p=>p.manifest),sourceDigest:plan.digest,reused:plan.reuse??[],replaced:plan.reuse?[]:plan.prior}};
  },execute:async(a,{attachmentId},tx)=>{
    const plan=await stagePlan(a,attachmentId,tx);
    const ids=plan.reuse??plan.parts.map(()=>randomUUID());
    if(!plan.reuse){
      await tx.execute(sql`delete from product_csv_sources where organization_id=${a.organizationId} and user_id=${a.userId}`);
      for(const [i,p] of plan.parts.entries())await tx.execute(sql`insert into product_csv_sources(id,organization_id,user_id,csv_text,expires_at) values (${ids[i]},${a.organizationId},${a.userId},${p.csv},now()+interval '1 hour')`);
      await tx.insert(auditLogs).values({organizationId:a.organizationId,userId:a.userId,entityType:'product_csv_stage',entityId:ids[0],actionType:'CREATE',description:'Staged product import batches',newValues:{digest:plan.digest,ids}});
    }
    const batches=plan.parts.map((p,i)=>({sourceId:ids[i],...p.manifest}));return batches.length===1?{...batches[0],batches}:{sourceId:null,batches};
  }}));
  for(const [op,path,produce] of [['products.csv_template','/api/products/csv-template',async(_a:Actor)=>productCsvTemplate()],['products.export_csv','/api/products/export',(a:Actor)=>productCsvExport(new SharedRepository(),a.organizationId)]] as const){
    ops.register(defineStaffRead({id:op,transports:[{method:'GET',path}],description:'Native product CSV download',available:productAdmin,authorize:()=>{},input:empty,read:produce,projectForDispatch:()=>({delivery:'native_download',path})}));
  }
  ops.register(defineStaffProtected({id:'products.import_csv',description:'Import a staged product CSV with its variants and options.',version:'1',effects:['Create all reviewed product groups atomically and consume the staged file'],available:productAdmin,
    choices:async a=>({batches:(await db.execute(sql`select id as "sourceId", expires_at as "expiresAt" from product_csv_sources where organization_id=${a.organizationId} and user_id=${a.userId} and expires_at>now() order by id`)).rows}),
    input:z.object({sourceId:z.string().uuid()}).strict(),authorize:async(a,i,tx)=>{await csvSource(a,i.sourceId,tx);},authorizeReceipt:()=>{},transports:[{method:'POST',path:'/api/products/import'}],preview:async(a,i,tx)=>{const text=await csvSource(a,i.sourceId,tx),details=await csvPlan(text);return {summary:`Create ${details.counts.products} products with ${details.counts.variants} variants and ${details.counts.options} options`,revision:fingerprint(text),details};},execute:async(a,i,tx)=>{const text=await csvSource(a,i.sourceId,tx);await csvPlan(text);const repo=new SharedRepository(tx);const result=await processProductCsv(text,{product:v=>repo.createProduct(a.organizationId,v),variant:v=>repo.createProductVariant(v),option:v=>repo.createProductOption(v)});await tx.execute(sql`delete from product_csv_sources where id=${i.sourceId} and organization_id=${a.organizationId} and user_id=${a.userId}`);return result;}}));
  ops.register(defineStaffRead({...policy,available:()=>true,id:'products.options',description:'Read legacy options for a catalog product.',input:target,transports:[{method:'GET',path:'/api/products/:id/options'}],read:(_a,i)=>new SharedRepository().getProductOptions(i.productId),projectForDispatch:(_a,rows)=>(rows as {id:string;name:string;type:string}[]).map(({id,name,type})=>({id,name,type})),
    mcpRead:mcpPage(target,data=>(data as {id:string}[]).slice().sort((a,b)=>a.id.localeCompare(b.id)))}));
  const options=target.extend({change:optionChange});
  async function optionPlan(a:Actor,{productId,change}:z.infer<typeof options>,tx?:Tx){const repo=new SharedRepository(tx??db);const rows=await repo.getProductOptions(productId);const before=change.kind==='create'?null:rows.find(r=>r.id===change.id);if(before===undefined)throw new StaffOperationError(404,'Product option not found');if(change.kind!=='delete'&&change.form.parentOptionId){let parent:string|null=change.form.parentOptionId;const seen=new Set<string>(before?[before.id]:[]);while(parent){const found=rows.find(r=>r.id===parent);if(!found||seen.has(parent))throw new StaffOperationError(400,'Parent must be a non-cyclic option on this product');seen.add(parent);parent=found.parentOptionId;}}const children=before?rows.filter(r=>r.parentOptionId===before.id).map(r=>r.id).sort():[];return {repo,children,revision:fingerprint(rows.slice().sort((a,b)=>a.id.localeCompare(b.id))),before};}
  ops.register(defineStaffProtected({...policy,id:'products.edit_option',description:'Create, update or delete a legacy product option.',version:'1',effects:['Apply the reviewed option change; detach child options on deletion'],input:options,transports:[{method:'POST',path:'/api/products/:id/options'},{method:'PATCH',path:'/api/products/:productId/options/:id'},{method:'DELETE',path:'/api/products/:productId/options/:id'}],preview:async(a,i,tx)=>{const p=await optionPlan(a,i,tx);return {revision:p.revision,summary:`${i.change.kind} legacy product option`,details:{productId:i.productId,before:p.before,change:i.change,detached:i.change.kind==='delete'?p.children:[]}};},execute:async(a,i,tx)=>{const {repo,children}=await optionPlan(a,i,tx),c=i.change;if(c.kind==='create')return repo.createProductOption({...c.form,productId:i.productId});if(c.kind==='update')return repo.updateProductOption(c.id,c.form);for(const child of children)await repo.updateProductOption(child,{parentOptionId:null});await repo.deleteProductOption(c.id);return {message:'Product option deleted successfully'};}}));
  ops.register(defineStaffRead({...policy,id:'products.override',mcpRead:true,description:'Inspect PBV2 override status.',input:target,transports:[{method:'GET',path:'/api/products/:productId/pbv2/override'}],read:async(a,i,transport)=>{
    if(transport==='mcp') return {data:readPbv2OverrideConfig((await scopedProduct(a,i.productId)).pricingProfileConfig)};
    const {cfg,tree}=await overrideTarget(a,i.productId);return {success:true,data:{...cfg,treeJsonText:tree?JSON.stringify(tree.treeJson,null,2):''}};
  },projectForDispatch:(_a,r)=>{const {enabled,treeVersionId}=(r as {data:ReturnType<typeof readPbv2OverrideConfig>}).data;return {enabled,treeVersionId};}}));
  ops.register(defineStaffRead({...policy,id:'products.validate_override',description:'Validate override against native publish and material rules.',input:target.extend({treeJsonText:z.string()}),transports:[{method:'POST',path:'/api/products/:productId/pbv2/override/validate'}],read:async(a,i)=>{const v=await validateOverride(await scopedProduct(a,i.productId),parseOverride(i.treeJsonText));return {success:v.success,message:v.success?'Override JSON is publish-valid':'Override JSON blocked by validation errors',findings:v.findings};}}));
  const override=target.extend({change:overrideChange});
  async function overridePlan(a:Actor,i:z.infer<typeof override>,tx?:Tx){const {p,cfg,tree}=await overrideTarget(a,i.productId,tx),c=i.change;const enabled=c.kind==='save'?c.enable:c.kind==='toggle'?c.enabled:false;const candidate=c.kind==='save'?parseOverride(c.treeJsonText):tree?.treeJson;if(c.kind==='toggle'&&enabled&&!tree)throw new StaffOperationError(409,'Cannot enable override: no override JSON has been saved yet');const check=c.kind==='save'||enabled?await validateOverride(p,candidate,tx):null;if(check&&!check.success)throw new OverrideError(400,'Override JSON blocked by validation errors',check.findings);return {p,cfg,tree,candidate,enabled,check,revision:fingerprint([p.updatedAt,cfg,tree?.updatedAt,check?.refs,candidate])};}
  ops.register(defineStaffProtected({...policy,id:'products.edit_override',description:'Save, enable or disable the catalog product override.',version:'1',input:override,transports:(['save','toggle','disable'] as const).map(k=>({method:'POST',path:`/api/products/:productId/pbv2/override/${k}`})),effects:['Update override configuration, retaining disabled JSON; save writes an archived override version'],preview:async(a,i,tx)=>{const v=await overridePlan(a,i,tx);return {revision:v.revision,summary:`${i.change.kind} PBV2 override for ${v.p.name}`,details:{productId:i.productId,previous:v.cfg,enabled:v.enabled,configurationFingerprint:fingerprint(v.candidate??null)}};},execute:async(a,i,tx)=>{const v=await overridePlan(a,i,tx);let treeVersionId=v.tree?.id??null;if(i.change.kind==='save'){if(treeVersionId)await tx.update(pbv2TreeVersions).set({treeJson:v.candidate,updatedAt:new Date(),updatedByUserId:a.userId}).where(and(eq(pbv2TreeVersions.id,treeVersionId),eq(pbv2TreeVersions.productId,i.productId),eq(pbv2TreeVersions.organizationId,a.organizationId)));else {const [created]=await tx.insert(pbv2TreeVersions).values({organizationId:a.organizationId,productId:i.productId,status:'ARCHIVED',schemaVersion:1,treeJson:v.candidate,createdByUserId:a.userId,updatedByUserId:a.userId}).returning({id:pbv2TreeVersions.id});treeVersionId=created.id;}}await tx.update(products).set({pricingProfileConfig:writePbv2OverrideConfig(v.p.pricingProfileConfig,{enabled:v.enabled,...(i.change.kind==='save'?{treeVersionId}:{})}),updatedAt:new Date()}).where(and(eq(products.id,i.productId),eq(products.organizationId,a.organizationId)));return {success:true,message:i.change.kind==='save'?(v.enabled?'PBV2 override saved and enabled':'PBV2 override saved'):v.enabled?'PBV2 override enabled':i.change.kind==='disable'?'PBV2 override disabled (JSON kept)':'PBV2 override disabled',data:{enabled:v.enabled,...(i.change.kind==='save'?{treeVersionId}:{})},...(i.change.kind==='save'?{findings:v.check?.findings}:{})};}}));
}
