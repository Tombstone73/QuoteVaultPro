import type { Express } from 'express';
import { z } from 'zod';
import { db } from '../db';
import { getRequestOrganizationId } from '../tenantContext';
import { boundedStaffDocument } from '../operations/boundedStaffDocument';
import { defineStaffRead, defineStaffProtected, staffOperationsFor, staffActorFromRequest, StaffOperationError, type StaffOperationActor, type StaffOperationTransaction } from '../operations';
import { fingerprint, tenantProjectionEvidence } from '../operations/readEvidence';
import { withOperationalEventScope } from '../services/operationalDependencyEvents';
import { listStatusPills, createStatusPill, updateStatusPill, deleteStatusPill, setDefaultPill, seedDefaultPillsForOrg } from '../services/orderStatusPillService';

const path='/api/orders/status-pills', settingsPath='/api/settings/order-status-pills';
const state=z.enum(['open','production_complete','closed','canceled']);
const fields=z.object({name:z.string(),stateScope:state,color:z.string().optional(),category:z.string().nullable().optional(),
  lifecycleMapping:z.string().nullable().optional(),customerVisible:z.boolean().optional(),notificationTriggerEligible:z.boolean().optional(),
  isActive:z.boolean().optional(),isDefault:z.boolean().optional(),sortOrder:z.number().int().optional()}).strict();
const target=z.object({pillId:z.string().min(1)}).strict();
const admin=(a:StaffOperationActor)=>['admin','owner'].includes(a.organizationRole??'');
const authorize=()=>{};
const catalog=defineStaffRead({id:'orders.status_pills.catalog', mcpRead: true,description:'List active order status labels available to staff.',input:z.object({stateScope:state.optional()}).strict(),available:()=>true,authorize,
  evidence:tenantProjectionEvidence(),
  transports:[{method:'GET',path:'/api/order-status-pills'},{method:'GET',path}],choices:()=>({stateScope:state.options}),
  read:async(a,{stateScope})=>(await listStatusPills(a.organizationId,stateScope,true)).map(({notificationRules,...pill})=>pill)});
const settings=defineStaffRead({id:'orders.status_pills.settings', mcpRead: true,description:'Inspect all status pills, including inactive pills and notification configuration.',available:admin,authorize,input:z.object({}).strict(),transports:[{method:'GET',path:settingsPath}],
  read:a=>listStatusPills(a.organizationId,undefined,false)});
const common={available:admin,authorize,version:'1',choices:async(a:StaffOperationActor)=>({stateScope:state.options,pills:(await listStatusPills(a.organizationId,undefined,false)).map(({id,name,stateScope,isActive,isDefault})=>({id,name,stateScope,isActive,isDefault}))})};
async function review(a:StaffOperationActor,verb:string,input:{pillId?:string;fields?:object},tx?:StaffOperationTransaction){
  const pills=await listStatusPills(a.organizationId,undefined,false,tx);
  const before=input.pillId?pills.find(p=>p.id===input.pillId):undefined;
  if(input.pillId&&!before)throw new StaffOperationError(404,'Status pill not found');
  if(verb==='Deactivate'&&before?.isDefault)throw new StaffOperationError(400,'Cannot delete the default status pill. Promote another pill to default first.');
  const details={...input,before:before??null};
  return {summary:`${verb} status pill${before?`: ${before.name}`:''}`,details,revision:fingerprint([pills,input])};
}
const create=defineStaffProtected({...common,id:'orders.status_pills.create',description:'Create an organization status pill.',transports:[{method:'POST',path}],
  input:z.object({fields:fields.extend({key:z.string().optional(),notificationRules:boundedStaffDocument(z.record(z.unknown())).optional()})}).strict(),effects:['Create status pill; replace prior scope default if selected'],
  preview:(a,i,tx)=>review(a,'Create',i,tx),execute:(a,i,tx)=>createStatusPill(a.organizationId,i.fields as Parameters<typeof createStatusPill>[1],tx)});
const edit=defineStaffProtected({...common,id:'orders.status_pills.update',description:'Update a pill; renaming it also updates the display label on assigned orders.',transports:[{method:'PATCH',path:path+'/:pillId'}],
  input:target.extend({fields:fields.partial()}),effects:['Update status pill, assigned order labels on rename, and scope default if selected'],preview:(a,i,tx)=>review(a,'Update',i,tx),execute:(a,i,tx)=>updateStatusPill(a.organizationId,i.pillId,i.fields as Parameters<typeof updateStatusPill>[2],tx)});
const remove=defineStaffProtected({...common,id:'orders.status_pills.deactivate',description:'Deactivate an unused non-default status pill.',transports:[{method:'DELETE',path:path+'/:pillId'}],input:target,effects:['Deactivate status pill'],preview:(a,i,tx)=>review(a,'Deactivate',i,tx),execute:async(a,i,tx)=>{await deleteStatusPill(a.organizationId,i.pillId,tx);return {success:true};}});
const promote=defineStaffProtected({...common,id:'orders.status_pills.make_default',description:'Replace the default status pill in its lifecycle scope.',transports:[{method:'POST',path:path+'/:pillId/make-default'}],input:target,effects:['Replace scope default'],preview:(a,i,tx)=>review(a,'Make default',i,tx),execute:(a,i,tx)=>setDefaultPill(a.organizationId,i.pillId,tx)});

export function registerOrderStatusPillCatalogRoutes(app:Express,{isAuthenticated,tenantContext,isAdminOrOwner}:{isAuthenticated:any;tenantContext:any;isAdminOrOwner:any}) {
  const registry=staffOperationsFor(app);
  for(const op of [catalog,settings,create,edit,remove,promote]){
    registry.register(op);
    const transport=op.transports[0];
    app[transport.method.toLowerCase() as 'get'|'post'|'patch'|'delete'](op===catalog?[path,'/api/order-status-pills']:transport.path,isAuthenticated,tenantContext,...(op===catalog?[]:[isAdminOrOwner]),async(req:any,res:any)=>{
      try {
        const org=getRequestOrganizationId(req), actor=staffActorFromRequest(req);
        if(op.kind==='read'){
          const stateScope=req.query.stateScope??req.query.state;
          if(op===catalog&&stateScope&&!state.safeParse(stateScope).success)return res.status(400).json({success:false,message:'Invalid state parameter'});
          // Native onboarding bootstrap; PH discovery, help and dispatch are side-effect free.
          await seedDefaultPillsForOrg(org);
          const pills=await registry.read(op.id,actor,op===catalog?{stateScope:stateScope||undefined}:{});
          return res.json({success:true,data:pills,pills});
        }
        const input=op===create?{fields:req.body}:op===edit?{pillId:req.params.pillId,fields:req.body}:{pillId:req.params.pillId};
        const result=await withOperationalEventScope(()=>db.transaction(tx=>registry.execute(op.id,actor,input,tx)),{origin:'staff'});
        return res.json(op===promote||op===remove?{success:true}:{success:true,data:result});
      } catch(e:any){
        const status=e instanceof StaffOperationError?e.status:op.kind==='read'?500:400;
        return res.status(status).json(op.kind==='read' && status===500?op===catalog?{success:false,message:'Failed to fetch status pills',error:e?.message}:{success:false,message:'Failed to fetch status-pill settings'}:{success:false,message:e.message});
      }
    });
  }
}
