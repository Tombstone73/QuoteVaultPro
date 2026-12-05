import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Express } from 'express';
import { hasAdminOrOwnerOperationalRole } from '@shared/roleAccess';
import { inboundEmailIgnoreRuleCreateSchema, inboundEmailTrustRuleCreateSchema } from '@shared/inboundOrdersApi';
import type { InboundEmailIgnoreRuleType, InboundEmailTrustRuleType } from '@shared/schema';
import { defineStaffProtected, staffOperationsFor, StaffOperationError, type StaffOperationActor, type StaffOperationTransaction } from '../../operations';
import { InboundOrderService, assertSenderDomainTrustAllowed, inboundEmailRuleKindsConflict, normalizeInboundEmailIgnoreRuleValue, normalizeInboundEmailTrustRuleValue } from './InboundOrderService';

type RuleType = InboundEmailIgnoreRuleType | InboundEmailTrustRuleType;
type Edit = {id?:string; ruleType?:RuleType; ruleValue?:string; notes?:string|null; enabled?:boolean; resolveConflict?:'disable_conflicting_rule'};

export function registerInboundRuleOperations(app:Express, service:(tx?:StaffOperationTransaction)=>InboundOrderService) {
  const registry = staffOperationsFor(app);
  const policy = { available:(actor:StaffOperationActor)=>hasAdminOrOwnerOperationalRole(actor.organizationRole), authorize:()=>{} };
  const id = z.string().trim().min(1).max(160);
  for (const kind of ['ignore','trust'] as const) {
    const trust = kind === 'trust';
    const base = `/api/inbound-orders/email/${kind}-rules`;
    const schema = trust ? inboundEmailTrustRuleCreateSchema : inboundEmailIgnoreRuleCreateSchema;
    const mutation = (action:'create'|'update'|'delete')=>({
      ...policy, id:`inbound.${action}_${kind}_rule`, version:'1', description:`${action} a tenant ${kind} rule for matching inbound mail.`,
      effects:[`Change the ${kind} policy for matching future inbound mail and attachment eligibility`, ...(action==='delete'?[]:['Disable a conflicting rule only if explicitly reviewed'])],
      preview:async(actor:StaffOperationActor, input:Edit, tx?:StaffOperationTransaction)=>{
        const svc=service(tx),scope={organizationId:actor.organizationId};
        const [trustRules,ignoreRules]=await Promise.all([svc.listEmailTrustRules(scope),svc.listEmailIgnoreRules(scope)]);
        const own=trust ? trustRules : ignoreRules, opposite=trust ? ignoreRules : trustRules;
        const before=own.find(r=>r.id===input.id);
        if(action!=='create'&&!before)throw new StaffOperationError(404,'Inbound rule not found');
        const type=input.ruleType??before!.ruleType,raw=input.ruleValue??before!.ruleValue;
        const value=trust?normalizeInboundEmailTrustRuleValue(type as InboundEmailTrustRuleType,raw):normalizeInboundEmailIgnoreRuleValue(type as InboundEmailIgnoreRuleType,raw);
        if(action!=='delete'&&trust&&type==='sender_domain')assertSenderDomainTrustAllowed(value);
        if(action!=='delete'&&own.some(r=>r.id!==before?.id&&r.ruleType===type&&r.ruleValue===value))throw new StaffOperationError(409,'This rule already exists');
        const enabled=input.enabled??before?.enabled??true;
        const conflicts=action!=='delete'&&enabled?opposite.filter(r=>r.enabled&&inboundEmailRuleKindsConflict(r.ruleType,r.ruleValue,type,value)):[];
        if(conflicts.length && (!input.resolveConflict || conflicts.length!==1))throw new StaffOperationError(409,'Review the conflicting rule before making this change');
        const details={before:before?{id:before.id,ruleType:before.ruleType,ruleValue:before.ruleValue,enabled:before.enabled,notes:before.notes}:null,
          after:action==='delete'?null:{ruleType:type,ruleValue:value,enabled,notes:input.notes===undefined?before?.notes??null:input.notes},
          disableConflicts:conflicts.map(r=>({id:r.id,ruleType:r.ruleType,ruleValue:r.ruleValue}))};
        return {summary:`${action} ${kind} rule: ${value}`,details,revision:createHash('sha256').update(JSON.stringify([details,before?.updatedAt,conflicts.map(r=>r.updatedAt)])).digest('hex')};
      },
    });
    registry.register(defineStaffProtected({...mutation('create'),transports:[{method:'POST',path:base}],input:schema.strict(),execute:(a,i,tx)=>{
      const scope={organizationId:a.organizationId,actorUserId:a.userId};return trust?service(tx).createEmailTrustRule({...scope,...inboundEmailTrustRuleCreateSchema.parse(i)}):service(tx).createEmailIgnoreRule({...scope,...inboundEmailIgnoreRuleCreateSchema.parse(i)});
    }}));
    const hasChanges=(i:Edit)=>Object.keys(i).some(k=>k!=='id'&&k!=='resolveConflict');
    const editSchema=trust?inboundEmailTrustRuleCreateSchema.partial().extend({id}).strict().refine(hasChanges):inboundEmailIgnoreRuleCreateSchema.partial().extend({id}).strict().refine(hasChanges);
    registry.register(defineStaffProtected({...mutation('update'),transports:[{method:'PATCH',path:base+'/:id'}],input:editSchema,execute:(a,i,tx)=>{
      const scope={organizationId:a.organizationId,id:i.id};return trust?service(tx).updateEmailTrustRule({...scope,...inboundEmailTrustRuleCreateSchema.partial().parse(i)}):service(tx).updateEmailIgnoreRule({...scope,...inboundEmailIgnoreRuleCreateSchema.partial().parse(i)});
    }}));
    registry.register(defineStaffProtected({...mutation('delete'),transports:[{method:'DELETE',path:base+'/:id'}],input:z.object({id}).strict(),execute:(a,i,tx)=>{
      const args={organizationId:a.organizationId,id:i.id};return trust?service(tx).deleteEmailTrustRule(args):service(tx).deleteEmailIgnoreRule(args);
    }}));
  }
}
