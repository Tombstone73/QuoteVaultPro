import path from 'node:path';
import { createHash } from 'node:crypto';
import type { Express, RequestHandler } from 'express';
import { z } from 'zod';
import { and, eq } from 'drizzle-orm';
import { aiConversations, userOrganizations } from '@shared/schema';
import { db } from '../db';
import { defineStaffRead, defineStaffProtected, staffActorFromRequest, staffOperationsFor, StaffOperationError, type StaffOperationActor, type StaffOperationTransaction } from '../operations';
import { DrizzleAssistantKnowledgeRepository } from '../storage/assistantKnowledge.repo';
import { discoverKnowledgeDocuments } from '../services/assistant/knowledgeCorpus';

const status = z.enum(['draft','active','deprecated','inactive']);
const scope = z.enum(['all','global','organization']);
const category = z.string().max(80).optional();
const feedbackType = z.enum(['helpful','not_helpful','outdated','incorrect']);
const feedback = z.object({ documentIds:z.array(z.string().min(1)).max(10).default([]), feedbackType, questionCategory:z.string().max(80).nullish(), comment:z.string().max(2000).nullish(), conversationId:z.string().min(1).nullish() }).strict();
const base = '/api/ai/knowledge';
const transport = (method:'GET'|'POST', suffix='') => [{method,path:base+suffix}];

async function manager(actor:StaffOperationActor, tx?:StaffOperationTransaction) {
  if (!['owner','admin'].includes(actor.organizationRole ?? '')) return false;
  const [row] = await (tx ?? db).select({role:userOrganizations.role}).from(userOrganizations).where(and(eq(userOrganizations.organizationId,actor.organizationId),eq(userOrganizations.userId,actor.userId))).limit(1);
  return !!row && ['owner','admin'].includes(row.role);
}

export function registerAiKnowledgeRoutes(app:Express, dependencies:{ isAuthenticated:RequestHandler; tenantContext:RequestHandler; requireOrgOwnerAdmin:RequestHandler }) {
  const operations = staffOperationsFor(app);
  const repo = new DrizzleAssistantKnowledgeRepository();
  const policy = {available:manager, authorize:()=>{}};
  const list = defineStaffRead({...policy,id:'knowledge.list',description:'List visible curated and organization documents and index status.',transports:transport('GET'), input:z.object({category,status:status.optional(),scope:scope.optional()}).strict(),choices:()=>({status:status.options,scope:scope.options}),
    async read({organizationId},query) { const [data,status]=await Promise.all([repo.listDocuments({organizationId,...query}),repo.status(organizationId)]); return {data,status}; }
  });
  const search = defineStaffRead({...policy,id:'knowledge.search',description:'Search active knowledge in the current organization or global corpus.',transports:transport('GET','/search'),input:z.object({q:z.string().min(2).max(1000),category,route:z.string().max(240).optional(),entityType:z.string().max(120).optional(),limit:z.coerce.number().int().min(1).max(12).default(6)}).strict(),
    read:({organizationId},{q,...filters})=>repo.search({organizationId,query:q,...filters})
  });
  const root=path.resolve(process.cwd(),'docs','knowledge');
  const sync = defineStaffProtected({...policy,id:'knowledge.sync',description:'Synchronize checked-in documentation with the global curated index.',transports:transport('POST','/sync'),input:z.object({dryRun:z.boolean().default(false)}).strict(),version:'1',effects:['Simulate or synchronize global curated documents and search chunks'],
    async preview(actor,{dryRun},tx) { const documents=await discoverKnowledgeDocuments(root); const changes=await new DrizzleAssistantKnowledgeRepository(tx).syncCuratedCorpus(root,{dryRun:true}); return {summary:dryRun?'Simulate global knowledge synchronization':'Synchronize global knowledge',details:{changes,dryRun},revision:createHash('sha256').update(JSON.stringify([documents.map(d=>[d.sourcePath,d.contentHash]),changes])).digest('hex')}; },
    execute:(actor,{dryRun},tx)=>new DrizzleAssistantKnowledgeRepository(tx).syncCuratedCorpus(root,{dryRun,actorUserId:actor.userId})
  });
  const submit = defineStaffProtected({id:'knowledge.feedback',description:'Record feedback on visible knowledge documents.',transports:transport('POST','/feedback'),input:feedback,available:()=>true,choices:()=>({feedbackType:feedbackType.options}),version:'1',effects:['Append knowledge feedback'],
    async authorize(actor,input,tx) { const repository=new DrizzleAssistantKnowledgeRepository(tx); for (const id of Array.from(new Set(input.documentIds))) if (!await repository.getDocument(actor.organizationId,id)) throw new StaffOperationError(404,'Document unavailable');
      if(input.conversationId){const [row]=await (tx??db).select({id:aiConversations.id}).from(aiConversations).where(and(eq(aiConversations.id,input.conversationId),eq(aiConversations.orgId,actor.organizationId),eq(aiConversations.userId,actor.userId))).limit(1); if(!row) throw new StaffOperationError(404,'Conversation unavailable');}
    },
    preview:(_actor,input)=>({summary:'Record knowledge feedback',details:input,revision:'append'}),
    async execute(actor,input,tx){await new DrizzleAssistantKnowledgeRepository(tx).recordFeedback({organizationId:actor.organizationId,userId:actor.userId,...input});return {success:true};}
  });
  for(const operation of [list,search,sync,submit]) operations.register(operation);
  const auth=[dependencies.isAuthenticated,dependencies.tenantContext];
  const handle=(id:string,method:'read'|'execute',wrap:boolean):RequestHandler=>async(req,res)=>{
    try { const actor=staffActorFromRequest(req); const data=method==='read'?await operations.read(id,actor,req.query):await db.transaction(tx=>operations.execute(id,actor,req.body??{},tx));return res.json(wrap?{data}:data); }
    catch(error){return res.status(error instanceof StaffOperationError?error.status:400).json({message:error instanceof Error?error.message:'Knowledge operation failed'});}
  };
  app.get(base,...auth,dependencies.requireOrgOwnerAdmin,handle(list.id,'read',false));
  app.get(base+'/search',...auth,dependencies.requireOrgOwnerAdmin,handle(search.id,'read',true));
  app.post(base+'/sync',...auth,dependencies.requireOrgOwnerAdmin,handle(sync.id,'execute',true));
  app.post(base+'/feedback',...auth,handle(submit.id,'execute',false));
}
