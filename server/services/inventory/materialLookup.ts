import { z } from 'zod';
import { defineStaffRead } from '../../operations';
import { fingerprint } from '../../operations/readEvidence';
import { materialMutationService } from '../materialMutation.service';
import { materialFamilyCreationService } from '../materialFamilyCreation.service';

const name = z.string().trim().min(1).max(255).optional();
const input = z.object({materialName:name, familyName:name}).strict().refine(i => i.materialName || i.familyName);
const materialDto = (m: {id:string;name:string;materialFamilyId:string|null}) => ({id:m.id, name:m.name, materialFamilyId:m.materialFamilyId});
async function familyDto(org:string, id:string) {
  const ctx = await materialFamilyCreationService.getFamilyContext(org,id);
  return ctx && {id:ctx.family.id,name:ctx.family.name,isActive:ctx.family.isActive,
    dimensions:ctx.dimensions.map(({id,key,displayName})=>({id,key,displayName})),variants:ctx.variants.map(({id,name})=>({id,name}))};
}
async function resolve(org:string, i:z.output<typeof input>) {
  const [material,family] = await Promise.all([i.materialName && materialMutationService.findByExactName(org,i.materialName),i.familyName && materialFamilyCreationService.findFamilyByExactName(org,i.familyName)]);
  return {material:material ? materialDto(material) : null, family:family ? await familyDto(org,family.id) : null};
}
export const materialLookup = defineStaffRead({id:'materials.lookup', mcpRead: true, description:'Resolve exact material and family names to current dimensions and concrete variants.',
  input,transports:[{method:'GET',path:'/api/materials'}],available:()=>true,authorize:()=>{},read:(actor,i)=>resolve(actor.organizationId,i),
  evidence:{version:1,capture(data){const {material,family}=data as Awaited<ReturnType<typeof resolve>>;
    return {view:(material?1:0)+(family?2:0),rows:[material,family].flatMap(row=>row?[{ref:row.id,fingerprint:fingerprint(row)}]:[])};
  },async reauthorize(actor,{view,rows}) {
    if(view>3 || rows.length!==Number(!!(view&1))+Number(!!(view&2))) return false;
    if(view&1){const {storage}=await import('../../storage');const m=await storage.getMaterialById(actor.organizationId,rows[0].ref);
      if(!m || fingerprint(materialDto(m))!==rows[0].fingerprint)return false;}
    if(view&2){const last=rows[rows.length-1];return fingerprint(await familyDto(actor.organizationId,last.ref))===last.fingerprint;}
    return true;
  }},
});
