import type {Express} from 'express';
import {createHmac} from 'node:crypto';
import {and,desc,eq,ilike,sql} from 'drizzle-orm';
import {z} from 'zod';
import {pbv2TreeVersions,productOptions,products,productVariants} from '@shared/schema';
import {db} from '../../db';
import {buildDuplicatedProductInsert} from '../../lib/duplicateProductTransform';
import {readPbv2OverrideConfig} from '../../lib/pbv2OverrideConfig';
import {defineStaffProtected,defineStaffRead,StaffOperationError,staffOperationsFor,type StaffOperationActor,type StaffOperationTransaction} from '../../operations';
import {fingerprint} from '../../operations/readEvidence';
import {SharedRepository} from '../../storage/shared.repo';

export const cloneChanges=z.object({newName:z.string().trim().min(1).max(255),description:z.string().trim().min(1).max(20000).optional(),category:z.string().trim().min(1).max(100).nullable().optional(),basePricing:z.object({perSqftCents:z.number().int().nonnegative().optional(),perPieceCents:z.number().int().nonnegative().optional(),minimumChargeCents:z.number().int().nonnegative().optional()}).strict().refine(v=>Object.keys(v).length>0).optional()}).strict();
const input=z.object({productId:z.string().min(1),requestedChanges:cloneChanges.optional(),candidateRevision:z.string().regex(/^[a-f0-9]{64}$/).optional()}).strict();
const available=(a:StaffOperationActor)=>a.organizationRole==='admin'||a.organizationRole==='owner';

// A candidate is a selection, not authority to perform the write. Bind its
// source and intended changes to this actor and conversation before release.
function candidateProof(a:StaffOperationActor,sourceRevision:string,changes:z.infer<typeof cloneChanges>|undefined){
  if(!process.env.SESSION_SECRET)throw new StaffOperationError(503,'Product selection signing is unavailable');
  return createHmac('sha256',process.env.SESSION_SECRET).update(fingerprint(['clone-candidate-v1',a.organizationId,a.userId,a.sourceContext?.conversationId??null,sourceRevision,changes??null])).digest('hex');
}

async function source(a:StaffOperationActor,productId:string,tx?:StaffOperationTransaction){
  const [p]=await (tx??db).select().from(products).where(and(eq(products.organizationId,a.organizationId),eq(products.id,productId)));
  if(!p)throw new StaffOperationError(404,'Product not found');return p;
}

async function snapshot(a:StaffOperationActor,i:z.infer<typeof input>,tx?:StaffOperationTransaction){
  const p=await source(a,i.productId,tx), d=tx??db;
  const treeScope=and(eq(pbv2TreeVersions.organizationId,a.organizationId),eq(pbv2TreeVersions.productId,p.id));
  const [draft]=await d.select().from(pbv2TreeVersions).where(and(treeScope,eq(pbv2TreeVersions.status,'DRAFT'))).orderBy(desc(pbv2TreeVersions.updatedAt),pbv2TreeVersions.id).limit(1);
  const tree=async(id:string,status:'ACTIVE'|'ARCHIVED')=>(await d.select().from(pbv2TreeVersions).where(and(treeScope,eq(pbv2TreeVersions.status,status),eq(pbv2TreeVersions.id,id))))[0];
  const active=p.pbv2ActiveTreeVersionId?await tree(p.pbv2ActiveTreeVersionId,'ACTIVE'):null;
  if(p.pbv2ActiveTreeVersionId&&!active)throw new StaffOperationError(409,'Source active tree not found');
  const override=readPbv2OverrideConfig(p.pricingProfileConfig), archived=override.enabled&&override.treeVersionId?await tree(override.treeVersionId,'ARCHIVED'):null;
  const options=await d.select().from(productOptions).where(eq(productOptions.productId,p.id)).orderBy(productOptions.id);
  const variants=await d.select().from(productVariants).where(eq(productVariants.productId,p.id)).orderBy(productVariants.id);
  const seed=draft??active,changes=i.requestedChanges;
  const sourceRevision=fingerprint([p,draft??null,active??null,archived??null,options,variants],Infinity);
  const base=seed?.treeJson?.meta?.pricingV2?.base;
  if(changes?.basePricing&&(!base||typeof base!=='object'||Array.isArray(base)))throw new StaffOperationError(409,'The source draft has no canonical PBV2 base pricing');
  if(changes && (await d.select({id:products.id}).from(products).where(and(eq(products.organizationId,a.organizationId),sql`lower(regexp_replace(trim(${products.name}), '\\s+', ' ', 'g')) = ${changes.newName.toLowerCase().replace(/\s+/g,' ')}`)).limit(1)).length)throw new StaffOperationError(409,'Choose a distinct clone name');
  return {sourceRevision,revision:sourceRevision,details:{productId:p.id,sourceName:p.name,destinationName:changes?.newName??buildDuplicatedProductInsert(p).name,sourceTreeId:seed?.id??null,sourceTreeStatus:seed?.status??null,options:options.length,variants:variants.length,requestedChanges:changes??null,...(changes?.basePricing?{previousBase:base}:{})}};
}

export function registerProductCloneOperations(app:Express){
  const registry=staffOperationsFor(app);
  registry.register(defineStaffRead({id:'products.clone_candidates',description:'Find candidate sources for an inactive duplicate. Supply intended changes; carry the selected productId, candidateRevision and identical changes into products.duplicate.',transports:[{method:'POST',path:'/api/products/clone-candidates'}],available,authorize:()=>{},retainProjection:true,evidence:{version:1,requireReceipt:true,capture(data){const rows=z.object({candidates:z.array(z.object({productId:z.string().uuid(),sourceRevision:z.string()}))}).parse(data).candidates;return {view:0,rows:rows.map(r=>({ref:r.productId,fingerprint:r.sourceRevision}))};},async reauthorize(a,receipt){for(const r of receipt.rows)if((await snapshot(a,{productId:r.ref})).sourceRevision!==r.fingerprint)return false;return receipt.view===0;}},input:z.object({query:z.string().trim().min(1).max(160),requestedChanges:cloneChanges.optional()}).strict(),read:async(a,i)=>{
    const matches=await db.select({id:products.id,name:products.name}).from(products).where(and(eq(products.organizationId,a.organizationId),ilike(products.name,`%${i.query.replace(/[\\%_]/g,'\\$&')}%`))).orderBy(products.name,products.id).limit(21);
    const candidates=await Promise.all(matches.slice(0,20).map(async p=>{const s=await snapshot(a,{productId:p.id});return {productId:p.id,name:p.name,sourceRevision:s.sourceRevision,candidateRevision:candidateProof(a,s.sourceRevision,i.requestedChanges),sourceTreeId:s.details.sourceTreeId};}));
    return {candidates,more:matches.length>20,requestedChanges:i.requestedChanges??null};
  }}));
  async function plan(a:StaffOperationActor,i:z.infer<typeof input>,tx?:StaffOperationTransaction){
    const s=await snapshot(a,i,tx);if((a.sourceContext||i.candidateRevision)&&i.candidateRevision!==candidateProof(a,s.sourceRevision,i.requestedChanges))throw new StaffOperationError(409,'Select a current clone candidate for these changes');return s;
  }
  registry.register(defineStaffProtected({id:'products.duplicate',version:'1',description:'Duplicate a selected product as inactive using its latest native draft, or its active tree if no draft exists. Select from products.clone_candidates first.',effects:['Create one independent inactive product with native variants, options and copied configuration. Leave source unchanged.'],transports:[{method:'POST',path:'/api/products/:id/clone'},{method:'POST',path:'/api/products/:productId/duplicate'}],available,input,authorize:async(a,i,tx)=>{await source(a,i.productId,tx);},preview:async(a,i,tx)=>{const {revision,details}=await plan(a,i,tx);return {revision,details,summary:`Duplicate ${details.sourceName} as inactive ${details.destinationName}`};},execute:async(a,i,tx)=>{
    await plan(a,i,tx);const copy=await new SharedRepository(tx).duplicateProduct(a.organizationId,i.productId,a.userId), c=i.requestedChanges;
    if(!c)return copy;
    if(c.basePricing){const scope=and(eq(pbv2TreeVersions.organizationId,a.organizationId),eq(pbv2TreeVersions.productId,copy.id),eq(pbv2TreeVersions.status,'DRAFT'));const [draft]=await tx.select().from(pbv2TreeVersions).where(scope);if(!draft)throw new StaffOperationError(409,'Missing copied draft');const tree=structuredClone(draft.treeJson);Object.assign(tree.meta.pricingV2.base,c.basePricing);await tx.update(pbv2TreeVersions).set({treeJson:tree,updatedAt:new Date()}).where(scope);}
    const [updated]=await tx.update(products).set({name:c.newName,description:c.description,category:c.category,updatedAt:new Date()}).where(and(eq(products.organizationId,a.organizationId),eq(products.id,copy.id))).returning();return updated;
  }}));
}
