import { readPrintAgentPresence, resolvePrintAgentHealth, revokePrintAgentPresence, usesVolatilePrintPresence } from '../services/printAgentPresence';
import { afterOperationalCommit } from '../services/operationalDependencyEvents';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import { auditLogs, customers, directPrintJobs as jobs, localBridgeAgents as agents, localFileCopyJobs as copies, localFileDestinations as folders, printerProfiles as profiles } from '@shared/schema';
import { db } from '../db';
import { supportsMultiQueueAgent } from '../lib/directPrintAgentCapabilities';
import { canAgentServeQueue } from '../services/printAgentQueueMapping';
import { defineStaffProtected, defineStaffRead, StaffOperationError, type StaffOperationActor as Actor, type StaffOperationTransaction as Tx } from './index';
import { capturedSettingsInput, privateRevision, settingsCapture, settingsReceiptOwner } from './settingsCapture';
import { defineBrowserHandoff } from './nativeBrowserDelivery';
import { hasCurrentStaffMembership } from './currentStaffMembership';
import type { Request } from 'express';

const policy = { available: (a: Actor) => a.organizationRole === 'owner' || a.organizationRole === 'admin', authorize: () => {} };
const endpoint = (method: 'GET'|'POST'|'DELETE', suffix: string) => [{ method, path: `/api/local-bridge/admin/${suffix}` }];
const empty = z.object({}).strict();
const id = z.string().regex(/^[\w-]{1,200}$/);
const customer = z.object({customerId:id}).strict();
const pair = z.object({sourceId:id,targetAgentId:id}).strict();
const unfinished = (org:string) => and(eq(jobs.organizationId,org),inArray(jobs.status,['queued','claimed','rendering']));
const conflict = (message:string):never => { throw new StaffOperationError(409,message); };
const settings = '/settings/local-bridge';

export const listAgents = defineStaffRead({ ...policy,id:'bridge.agents', description:'Inspect paired workstations, profile assignments and unfinished job counts.',input:empty,transports:endpoint('GET','agents'),
  async read({organizationId:org}) {
    const [rows, assignments, printing, copying] = await Promise.all([
      db.select({id:agents.id,name:agents.name,status:agents.status,tokenHash:agents.tokenHash,connectionHealth:agents.connectionHealth,machineLabel:agents.machineLabel,agentVersion:agents.agentVersion,
        configuredTravelerPrinterName:agents.configuredTravelerPrinterName,knownWindowsQueues:agents.knownWindowsQueues,inventoryReportedAt:agents.inventoryReportedAt,lastSeenAt:agents.lastSeenAt,createdAt:agents.createdAt,revokedAt:agents.revokedAt}).from(agents).where(eq(agents.organizationId,org)).orderBy(desc(agents.updatedAt)),
      db.select({id:profiles.id,printAgentId:profiles.printAgentId,displayName:profiles.displayName,windowsQueueName:profiles.windowsQueueName,isActive:profiles.isActive}).from(profiles).where(eq(profiles.organizationId,org)),
      db.select({agentId:jobs.agentId,count:sql<number>`count(*)::int`}).from(jobs).where(unfinished(org)).groupBy(jobs.agentId),
      db.select({agentId:copies.claimedByAgentId,count:sql<number>`count(*)::int`}).from(copies).where(and(eq(copies.organizationId,org),eq(copies.status,'claimed'))).groupBy(copies.claimedByAgentId),
    ]);
    return rows.map(({tokenHash,...r}) => {
      const presence = r.status === 'active' && usesVolatilePrintPresence(r.connectionHealth) ? readPrintAgentPresence(tokenHash) : null;
      return { ...r, connectionHealth: r.status === 'active' ? resolvePrintAgentHealth({tokenHash, connectionHealth:r.connectionHealth}) : r.connectionHealth,
        lastSeenAt: presence ? new Date(Math.max(Date.parse(presence.reportedAt), r.lastSeenAt?.getTime() ?? 0)) : r.lastSeenAt,
        servesMultipleQueues:supportsMultiQueueAgent(r.agentVersion), profiles:assignments.filter(p=>p.printAgentId===r.id),
        outstandingPrintJobs:printing.find(p=>p.agentId===r.id)?.count??0,outstandingCopyJobs:copying.find(p=>p.agentId===r.id)?.count??0 };
    });
  }, projectForDispatch:(_,rows)=> (rows as any[]).map(({id,status,profiles,outstandingPrintJobs,outstandingCopyJobs})=>({id,status,profileIds:profiles.map((p:{id:string})=>p.id),outstandingPrintJobs,outstandingCopyJobs})),
});

async function replacement(org:string,input:z.infer<typeof pair>,tx?:Tx) {
  const conn=tx??db;
  const locked=new Map<string,typeof agents.$inferSelect>();
  for(const agentId of [input.sourceId,input.targetAgentId].sort()) {
    const q=conn.select().from(agents).where(and(eq(agents.organizationId,org),eq(agents.id,agentId))).limit(1);
    const [r]=await (tx?q.for('update'):q); if(r) locked.set(agentId,r);
  }
  const source=locked.get(input.sourceId),target=locked.get(input.targetAgentId);
  if(!source||!target||source.id===target.id||target.status!=='active') throw new StaffOperationError(409,'Choose a different active Print Agent in this organization.');
  const q=conn.select({id:profiles.id,displayName:profiles.displayName,windowsQueueName:profiles.windowsQueueName,isActive:profiles.isActive}).from(profiles).where(and(eq(profiles.organizationId,org),eq(profiles.printAgentId,source.id))).orderBy(profiles.id);
  const assigned=await (tx?q.for('update'):q);
  const pending=await conn.select({id:jobs.id}).from(jobs).where(and(unfinished(org),eq(jobs.agentId,source.id)));
  return {sourceId:source.id,targetId:target.id, profiles:assigned.map(p=>({...p,targetHasQueue:canAgentServeQueue(target,p.windowsQueueName)})),outstandingPrintJobs:pending.length,
    warning:pending.length?'Existing unfinished jobs remain assigned to the old agent. Resolve those jobs before retiring it.':null};
}
const safePair=(r:Awaited<ReturnType<typeof replacement>>)=>({...r,profiles:r.profiles.map(({id,targetHasQueue})=>({id,targetHasQueue}))});
export const previewReplacement=defineStaffRead({...policy,id:'bridge.replacement',description:'Check profile compatibility on a specific replacement agent.',transports:endpoint('GET','agents/:id/replacement-preview'),input:pair,
  async read(a,i){const r=await replacement(a.organizationId,i);return {...r,reviewRevision:privateRevision(r)};},projectForDispatch:(_,r)=>safePair(r as Awaited<ReturnType<typeof replacement>>)});
const reassignment = pair.extend({targetAgentId:z.string().uuid(),expectedProfileIds:z.array(z.string().uuid()).max(100),reviewRevision:z.string().regex(/^[a-f0-9]{64}$/).optional()});
async function reviewedPair(a:Actor,i:z.infer<typeof reassignment>,tx?:Tx){
  const r=await replacement(a.organizationId,i,tx);
  if(i.reviewRevision && i.reviewRevision!==privateRevision(r)) conflict('Reviewed queue assignments changed. Refresh the replacement preview.');
  if(r.profiles.length!==i.expectedProfileIds.length||r.profiles.some(p=>!i.expectedProfileIds.includes(p.id))) conflict('Printer assignments changed. Refresh the replacement preview.');
  if(r.profiles.some(p=>!p.targetHasQueue)) conflict('The replacement workstation does not serve every assigned queue.');
  return r;
}
export const reassign=defineStaffProtected({...policy,id:'bridge.reassignProfiles',version:'1',description:'Move the reviewed printer profiles to the selected paired agent for future jobs only.',transports:endpoint('POST','agents/:id/reassign-profiles'),input:reassignment,
  effects:['Change only the reviewed profiles and audit each assignment. Existing jobs and Windows queues are unchanged.'],
  async preview(a,i,tx){const r=await reviewedPair(a,i,tx);return {summary:'Reassign future jobs for the reviewed profiles',details:safePair(r),revision:privateRevision(r)};},
  async execute(a,i,tx){const r=await reviewedPair(a,i,tx);for(const p of r.profiles){
    await tx.update(profiles).set({printAgentId:r.targetId,updatedAt:new Date()}).where(and(eq(profiles.organizationId,a.organizationId),eq(profiles.id,p.id),eq(profiles.printAgentId,r.sourceId)));
    await tx.insert(auditLogs).values({organizationId:a.organizationId,userId:a.userId,actionType:'PRINT_PROFILE_AGENT_REASSIGNED',entityType:'printer_profile',entityId:p.id,entityName:p.displayName,description:'Future print jobs reassigned to a paired workstation.',oldValues:{printAgentId:r.sourceId,windowsQueueName:p.windowsQueueName},newValues:{printAgentId:r.targetId,windowsQueueName:p.windowsQueueName}});
  }return {reassignedProfiles:r.profiles.length,futureJobsOnly:true};}});

async function retirable(org:string,agentId:string,tx?:Tx){const conn=tx??db;
  const q=conn.select({id:agents.id,createdAt:agents.createdAt}).from(agents).where(and(eq(agents.organizationId,org),eq(agents.id,agentId),eq(agents.status,'active'))).limit(1);
  const [r]=await(tx?q.for('update'):q);if(!r)throw new StaffOperationError(404,'Active Print Agent not found.');
  const [print,copy,profile]=await Promise.all([conn.select({id:jobs.id}).from(jobs).where(and(unfinished(org),eq(jobs.agentId,agentId))).limit(1),
    conn.select({id:copies.id}).from(copies).where(and(eq(copies.organizationId,org),eq(copies.claimedByAgentId,agentId),eq(copies.status,'claimed'))).limit(1),
    conn.select({id:profiles.id}).from(profiles).where(and(eq(profiles.organizationId,org),eq(profiles.printAgentId,agentId))).limit(1)]);
  if(print.length||copy.length||profile.length)conflict('Resolve unfinished jobs and profile assignments before retiring this identity.');return r;
}
export const revoke=defineStaffProtected({...policy,id:'bridge.revoke',version:'1',description:'Retire one active paired identity after checking unfinished assignments.',transports:endpoint('POST','agents/:id/revoke'),input:z.object({agentId:id}).strict(),effects:['Revoke the selected agent credential; keep the identity and job history.'],
  async preview(a,i,tx){return {summary:'Revoke one paired agent',details:i,revision:privateRevision(await retirable(a.organizationId,i.agentId,tx))};},
  async execute(a,i,tx){await retirable(a.organizationId,i.agentId,tx);const [revoked]=await tx.update(agents).set({status:'revoked',revokedAt:new Date(),updatedAt:new Date()}).where(and(eq(agents.organizationId,a.organizationId),eq(agents.id,i.agentId),eq(agents.status,'active'))).returning({tokenHash:agents.tokenHash});if(revoked)afterOperationalCommit(async()=>revokePrintAgentPresence(revoked.tokenHash));return {};}});

const folderFilter=(org:string,c:string)=>and(eq(folders.organizationId,org),eq(folders.customerId,c),eq(folders.destinationType,'customer_art_folder'));
async function destinations(org:string,c:string,tx?:Tx){const conn=tx??db;
  const customerQuery=conn.select({id:customers.id}).from(customers).where(and(eq(customers.organizationId,org),eq(customers.id,c))).limit(1);
  if(!(await(tx?customerQuery.for('update'):customerQuery))[0])throw new StaffOperationError(404,'Customer not found');
  const q=conn.select().from(folders).where(folderFilter(org,c)).orderBy(desc(folders.updatedAt),folders.id);return tx?q.for('update'):q;
}
const safeFolder=(r:typeof folders.$inferSelect|null)=>r&&({id:r.id,customerId:r.customerId,enabled:r.enabled});
export const readDestination=defineStaffRead({...policy,id:'bridge.destination',description:'Inspect the configured customer folder without disclosing the local path.',transports:endpoint('GET','destinations'),input:customer,
  read:async(a,i)=>(await destinations(a.organizationId,i.customerId))[0]??null,projectForDispatch:(_,r)=>safeFolder(r as typeof folders.$inferSelect|null)});
export const folderInput=customer.extend({localPath:z.string().trim().min(1).max(32767),enabled:z.boolean().default(true)});
export const folderCapture=settingsCapture<z.infer<typeof folderInput>>();
export const saveDestination=defineStaffProtected({...policy,id:'bridge.saveDestination',version:'1',description:'Apply a customer folder entered in the authenticated browser using its private capture handle.',transports:endpoint('POST','destinations'),input:capturedSettingsInput,effects:['Create or update the selected customer art folder; do not copy files.'],authorizeReceipt:settingsReceiptOwner,
  async preview(a,i,tx){const value=folderCapture.resolve(a,i.handle),before=await destinations(a.organizationId,value.customerId,tx);return {summary:'Save the browser-selected customer art folder',details:{ownerId:a.userId,organizationId:a.organizationId,customerId:value.customerId,enabled:value.enabled,destinationId:before[0]?.id??null},revision:privateRevision([value,before])};},
  async execute(a,i,tx){const {customerId,localPath,enabled}=folderCapture.resolve(a,i.handle),[before]=await destinations(a.organizationId,customerId,tx);
    const [r]=before?await tx.update(folders).set({localPath,enabled,updatedAt:new Date()}).where(and(folderFilter(a.organizationId,customerId),eq(folders.id,before.id))).returning():await tx.insert(folders).values({organizationId:a.organizationId,customerId,localPath,enabled,destinationType:'customer_art_folder'}).returning();return safeFolder(r);}});
export const disableDestination=defineStaffProtected({...policy,id:'bridge.disableDestination',version:'1',description:'Disable the selected customer art destinations, without deleting them.',transports:endpoint('DELETE','destinations'),input:customer,effects:['Disable all art folder entries for this customer; do not change existing copy jobs.'],
  async preview(a,i,tx){const rows=await destinations(a.organizationId,i.customerId,tx);return {summary:'Disable customer art folders',details:{customerId:i.customerId,destinations:rows.map(safeFolder)},revision:privateRevision(rows)};},
  async execute(a,i,tx){await destinations(a.organizationId,i.customerId,tx);const [r]=await tx.update(folders).set({enabled:false,updatedAt:new Date()}).where(folderFilter(a.organizationId,i.customerId)).returning();return safeFolder(r??null);}});
export const copyJobs=defineStaffRead({...policy,id:'bridge.copyJobs',description:'Inspect up to 50 organization local-copy jobs without claiming or running them.',transports:endpoint('GET','jobs'),input:empty,
  read:a=>db.select().from(copies).where(eq(copies.organizationId,a.organizationId)).limit(50),projectForDispatch:(_,rows)=>(rows as (typeof copies.$inferSelect)[]).map(({id,status,destinationId,claimedByAgentId,attempts})=>({id,status,destinationId,claimedByAgentId,attempts}))});

export const pairing=defineStaffRead({...policy,id:'bridge.pairingHandoff',description:'Open attended pairing in the authenticated browser. No credential is issued in chat.',transports:endpoint('GET','pairing-handoff'),input:empty,read:()=>({href:settings})});
// This non-hex marker cannot equal a SHA-256 bearer hash. Existing credentials cannot be reissued.
const unissued=(agentId:string)=>`unissued:${agentId}`;
export const registerAgent=defineStaffProtected({...policy,id:'bridge.registerAgent',version:'1',description:'Register a new unpaired identity. Only the authenticated browser can issue its credential.',input:z.object({name:z.string().trim().min(1).max(255)}).strict(),transports:endpoint('POST','agents'),effects:['Create one pending identity for this organization. No credential, device action or job is produced.'],
  preview:async(a,i)=>({summary:'Register an unpaired agent',details:{name:i.name},revision:privateRevision([a.organizationId,i.name])}),
  async execute(a,i,tx){const id=randomUUID();await tx.insert(agents).values({id,organizationId:a.organizationId,name:i.name,status:'pending',tokenHash:unissued(id)});return {id,status:'pending',href:settings};}});
const activationId='bridge.activateAgent';
export const credentialDeliveryPath='/api/local-bridge/admin/receive-credential';
const delivery=defineBrowserHandoff(activationId,'/settings/local-bridge?reviewed=1',credentialDeliveryPath);
const pendingFilter=(a:Actor,agentId:string)=>and(eq(agents.id,agentId),eq(agents.organizationId,a.organizationId),eq(agents.status,'pending'),eq(agents.tokenHash,unissued(agentId)));
const credentialHash=(token:string)=>createHash('sha256').update(token).digest('hex');
const agentFields={id:agents.id,name:agents.name,status:agents.status};
async function currentAdmin(a:Actor,tx?:Tx){
  if(!policy.available(a)||!await hasCurrentStaffMembership(a,tx))throw new StaffOperationError(403,'Current organization administrator required.');
}
export const activateAgent=defineStaffProtected({...policy,id:activationId,version:'1',
  description:'Activate one pending registration. The credential is delivered only in the confirming browser.',
  effects:['Activate the selected pending identity. Its credential can be received once; lost delivery requires revoking the identity and registering another.'],
  transports:endpoint('POST','agents/:id/issue-credential'),input:z.object({agentId:z.string().uuid()}).strict(),
  authorize:async(a,_i,tx)=>currentAdmin(a,tx),
  async preview(a,{agentId},tx){
    const query=(tx??db).select({id:agents.id,createdAt:agents.createdAt,updatedAt:agents.updatedAt}).from(agents).where(pendingFilter(a,agentId));
    const [row]=await(tx?query.for('update'):query);if(!row)throw new StaffOperationError(409,'No unissued credential is available for this identity.');
    return {summary:'Activate the reviewed pending agent',details:{agentId,before:'pending',after:'active',delivery:'attended browser only'},revision:privateRevision([a.organizationId,a.organizationRole,row])};
  },
  async execute(a,{agentId},tx){
    const activate=async(token:string)=>{
      const [agent]=await tx.update(agents).set({tokenHash:credentialHash(token),status:'active',updatedAt:new Date()}).where(pendingFilter(a,agentId)).returning(agentFields);
      if(!agent)throw new StaffOperationError(409,'No unissued credential is available for this identity.');return {agent,token};
    };
    return a.confirmedReview ? delivery.issueCredential(a,tx,agentId,activate) : activate(randomBytes(32).toString('base64url'));
  },
});
export async function receiveBrowserCredential(a:Actor,tx:Tx,req:Request){
  await currentAdmin(a,tx);
  const {target,credential}=await delivery.receiveCredential(tx,a,req);
  const [agent]=await tx.select(agentFields).from(agents).where(and(eq(agents.id,target),eq(agents.organizationId,a.organizationId),eq(agents.status,'active'),eq(agents.tokenHash,credentialHash(credential)))).for('share');
  if(!agent)throw new StaffOperationError(409,'The reviewed agent credential is no longer active.');return {agent,token:credential};
}
const packageHandoff=(kind:'agent-package'|'traveler-print-agent-package')=>defineStaffRead({...policy,id:kind==='agent-package'?'bridge.legacyPackage':'bridge.travelerPackage',description:`Open the authenticated ${kind} download in Local Bridge settings; does not download or install on behalf of staff.`,transports:endpoint('GET',kind),input:empty,read:()=>({href:settings,package:kind})});
export const legacyPackage=packageHandoff('agent-package'), travelerPackage=packageHandoff('traveler-print-agent-package');
