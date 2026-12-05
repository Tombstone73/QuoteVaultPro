import { z } from 'zod';
import { insertMaterialSchema } from '@shared/schema';
import { boundedStaffDocument } from '../../operations/boundedStaffDocument';
import { defineStaffProtected, StaffOperationError, type StaffOperationRegistry, type StaffOperationTransaction } from '../../operations';
import { fingerprint } from '../../operations/readEvidence';
import { familyVariantReceipt } from '../../operations/staffBatchReceipt';
import { MaterialFamilyAssignmentError } from '../materialFamilyAssignment.service';
import { MaterialMutationError } from '../materialMutation.service';
import { normalizeMaterialPurchaseUnits } from './materialPurchaseUnits';

export const materialCreateDocument = boundedStaffDocument(insertMaterialSchema.innerType().extend({
  purchaseUnit:z.string().max(32).optional().describe('For liquid purchases in liters, converts purchase cost to per-milliliter inventory cost.'),
  costPerPurchaseUnit:z.number().nonnegative().optional(),
}).strict(), normalizeMaterialPurchaseUnits);
const key = z.string().trim().regex(/^[a-z][a-z0-9_]{0,63}$/);
export const familyFields = { name:z.string().trim().min(1).max(255),description:z.string().trim().max(4000).optional().nullable() };
export const dimensionFields = {key, displayName:z.string().trim().min(1).max(100)};
export const familyForm = z.object({...familyFields,dimensions:z.array(z.object(dimensionFields).strict()).max(8).default([])}).strict();
const batch = familyForm.extend({variants:z.array(z.object({material:materialCreateDocument,values:z.array(z.object({dimensionKey:key,value:z.string().trim().min(1).max(255)}).strict()).max(8).default([])}).strict()).min(1).max(25)}).strict();

export function familyBatchOperation(registry:StaffOperationRegistry, previewMaterial:(org:string,material:z.output<typeof materialCreateDocument>,tx:StaffOperationTransaction|undefined,variant:true)=>Promise<unknown>) {
  return defineStaffProtected({id:'materialFamilies.createWithVariants',version:'1',input:batch,
    description:'Create a material family and its initial inventory variants in order. Stop at the first rejected variant and report the completed prefix.',
    transports:[{method:'POST',path:'/api/material-families'}],choices:()=>({choiceReads:['materials.lookup']}),available:a=>a.organizationRole==='owner'||a.organizationRole==='admin',authorize:()=>{},
    effects:['Create one organizational family and its dimensions (no family inventory)', 'Create each concrete material, opening stock, dimension values and eligible product links', 'Keep completed variants on a row rejection; do not attempt later rows'],
    async preview(a,{variants,...family},tx) {
      const familyReview=await registry.preview('materialFamilies.create',a,family,tx);
      const rows=[];
      for(const v of variants) rows.push({material:await previewMaterial(a.organizationId,v.material,tx,true),values:v.values});
      const details={family:familyReview.preview.details,variants:rows};
      return {revision:fingerprint(details),summary:`Create ${family.name} and attempt ${variants.length} inventory variants in the reviewed order.`,details};
    },
    async execute(a,{variants,...family},tx) {
      const createdFamily=await registry.execute('materialFamilies.create',a,family,tx) as {id:string;dimensions:{id:string;key:string}[]};
      const ids=new Map(createdFamily.dimensions.map(d=>[d.key,d.id]));
      const created:{id:string;name:string}[]=[];
      let failure:{row:number;message:string}|null=null;
      for (const [index,v] of Array.from(variants.entries())) {
        try {
          const result=await tx.transaction(async sp=>{
            const values=v.values.map(({dimensionKey,value})=>{const dimensionId=ids.get(dimensionKey);if(!dimensionId)throw new StaffOperationError(400,'Unknown family dimension');return {dimensionId,value};});
            return registry.execute('materialFamilies.createVariant',a,{familyId:createdFamily.id,material:v.material,values},sp);
          }) as {material:{id:string;name:string}};
          created.push({id:result.material.id,name:result.material.name});
        } catch(error) {
          const cause=(error as {cause?:{code?:string}})?.cause ?? error as {code?:string};
          if (!(error instanceof MaterialFamilyAssignmentError || error instanceof MaterialMutationError || error instanceof StaffOperationError && error.status<500 || cause?.code==='23505')) throw error;
          failure={row:index+1,message:error instanceof MaterialFamilyAssignmentError || error instanceof MaterialMutationError || error instanceof StaffOperationError ? error.message : 'Material conflicts with an existing record.'};
          break;
        }
      }
      return familyVariantReceipt({status:failure?'partially_failed':'succeeded',family:createdFamily,created,failure,notAttempted:failure?variants.length-failure.row:0},created.length,variants.length);
    },
  });
}
