import { createHash } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { hasAdminOrOwnerOperationalRole } from '@shared/roleAccess';
import { db } from '../db';
import { createProductionStationStep, normalizeProductionStepKey, productionLineItemStatusRulesSchema, setProductionLineItemStatusRulesForOrganization, updateProductionStationStep } from '../routes/production.shared';
import { defineStaffProtected, StaffOperationError, type StaffOperationActor, type StaffOperationRegistry, type StaffOperationTransaction } from './index';
import { boundedStaffDocument } from './boundedStaffDocument';

const key = z.string().trim().min(1).max(160);
const policy = {version:'1',available:(a:StaffOperationActor)=>hasAdminOrOwnerOperationalRole(a.organizationRole ?? ''),authorize:()=>{}};
async function currentConfiguration(org:string,tx?:StaffOperationTransaction) {
  const store=tx ?? db, lock=tx ? sql`for update` : sql``;
  const settings=await store.execute(sql`select settings #> '{preferences,production,lineItemStatuses}' as rules from organizations where id=${org} ${lock}`);
  if(!settings.rows.length) throw new StaffOperationError(404,'Organization not found');
  const stations=await store.execute(sql`select key,active from stations where organization_id=${org} order by key ${lock}`);
  const steps=await store.execute(sql`select station_key,key,label,active,triggers,sort_order from production_station_steps where organization_id=${org} order by station_key,key ${lock}`);
  const before={rules:settings.rows[0].rules,stations:stations.rows,steps:steps.rows};
  return {...before,revision:createHash('sha256').update(JSON.stringify(before)).digest('hex')};
}

export function registerProductionConfigWrites(registry:StaffOperationRegistry) {
  const create=z.object({stationKey:key,key:key.nullish(),label:key}).strict();
  async function checkCreate(a:StaffOperationActor,i:z.infer<typeof create>,tx?:StaffOperationTransaction){
    const state=await currentConfiguration(a.organizationId,tx), step=normalizeProductionStepKey(i.key ?? i.label);
    if(!step || !state.stations.some(s=>s.key===i.stationKey && s.active)) throw new StaffOperationError(400,'Invalid step or inactive station');
    if(state.steps.some(s=>s.key===step && s.station_key===i.stationKey)) throw new StaffOperationError(409,'Step already exists at this station');
    return {revision:state.revision,summary:`Create step ${step} at ${i.stationKey}`,details:{key:step,label:i.label}};
  }
  registry.register(defineStaffProtected({...policy,id:'production.steps.create',input:create,transports:[{method:'POST',path:'/api/production/steps'}],description:'Create an active station step.',effects:['Append a step at the end of the selected station.'],preview:checkCreate,
    execute:async(a,i,tx)=>{const {details}=await checkCreate(a,i,tx); await createProductionStationStep({...i,...details,organizationId:a.organizationId},tx);return details;}}));
  const edit=z.object({stationKey:key,key,label:key.optional(),active:z.boolean().optional(),triggers:z.array(z.object({type:key,config:boundedStaffDocument(z.record(z.unknown())).default({})}).strict()).max(100).optional()}).strict().refine(i=>i.label!==undefined || i.active!==undefined || i.triggers!==undefined,'No step fields to update');
  async function checkEdit(a:StaffOperationActor,i:z.infer<typeof edit>,tx?:StaffOperationTransaction){
    const state=await currentConfiguration(a.organizationId,tx),step=state.steps.find(s=>s.station_key===i.stationKey && s.key===normalizeProductionStepKey(i.key));
    if(!step) throw new StaffOperationError(404,'Step not found');
    return {revision:state.revision,summary:`Edit step ${i.key} at ${i.stationKey}`,details:{before:step,after:i}};
  }
  registry.register(defineStaffProtected({...policy,id:'production.steps.edit',input:edit,transports:[{method:'PATCH',path:'/api/production/steps/:stationKey/:key'}],description:'Edit station step label, activation and managed triggers.',effects:['Change the selected step and any configured completion triggers.'],preview:checkEdit,
    execute:async(a,i,tx)=>{await checkEdit(a,i,tx);await updateProductionStationStep({...i,key:normalizeProductionStepKey(i.key),organizationId:a.organizationId},tx);return {stationKey:i.stationKey,key:i.key};}}));
  const editRules=z.object({rules:productionLineItemStatusRulesSchema}).strict();
  async function checkRules(a:StaffOperationActor,i:z.infer<typeof editRules>,tx?:StaffOperationTransaction){
    const state=await currentConfiguration(a.organizationId,tx),ids=new Set<string>();
    for(const rule of i.rules){const id=(rule.id ?? rule.key ?? '').trim();if(!id || ids.has(id)) throw new StaffOperationError(400,'Invalid or duplicate status ID');ids.add(id);
      if(!rule.sendToProduction) continue;
      const station=rule.stationKey?.trim(),step=(rule.stepKey ?? rule.defaultStepKey)?.trim();
      if(!state.stations.some(s=>s.key===station && s.active)) throw new StaffOperationError(400,`Status '${id}' needs an active station`);
      if(step && !state.steps.some(s=>s.station_key===station && s.key===normalizeProductionStepKey(step) && s.active)) throw new StaffOperationError(400,`Status '${id}' needs an active step`);
    }
    return {revision:state.revision,summary:'Replace production line status routing rules',details:{before:state.rules,after:i.rules}};
  }
  registry.register(defineStaffProtected({...policy,id:'production.line_rules.edit',input:editRules,transports:[{method:'PUT',path:'/api/production/settings/line-item-statuses'}],description:'Replace status rules for production intake.',effects:['Replace this organization’s line-item routing rules, retaining unrelated settings.'],preview:checkRules,
    execute:async(a,i,tx)=>{await checkRules(a,i,tx);await setProductionLineItemStatusRulesForOrganization(a.organizationId,i.rules,tx);return {ruleCount:i.rules.length};}}));
}
