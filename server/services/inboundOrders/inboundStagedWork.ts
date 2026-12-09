import type { Express } from 'express';
import { and, eq, sql } from 'drizzle-orm';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { inboundOrderEvents as events,userOrganizations,users,organizations } from '@shared/schema';
import { isQuarantinedArchive } from './inboundArchiveResolution';
import { normalizeOrganizationRole } from '@shared/organizationRoleAuthority';
import { runStaffParse,scanStaffPdf } from './inboundProviderSteps';
import type { InboundOrderService } from './InboundOrderService';
import type { InboundOrderParsingService } from './InboundOrderParsingService';
import { db } from '../../db';
import { InboundOrdersRepository } from '../../storage/inboundOrders.repo';
import { staffOperationsFor,defineStaffProtected,StaffOperationError,type StaffOperationActor,type StaffOperationTransaction } from '../../operations';
import { afterOperationalCommit } from '../operationalDependencyEvents';
import type { InboundEmailIngestionService } from '../inboundEmailIngestionService';
import { inboundArchiveResolutionService } from './InboundArchiveResolutionService';
import { inboundAttachmentTrustActionSchema,inboundRecordTrustActionSchema } from '@shared/inboundOrdersApi';

const id=z.string().trim().min(1).max(160),record=z.object({inboundRecordId:id}).strict();
const archiveInput=record.extend({archiveFileId:z.string().uuid(),expectedEvidenceFingerprint:z.string().min(1).max(100),archiveSha256:z.string().regex(/^[a-f0-9]{64}$/),entries:z.array(z.object({id:z.string().regex(/^[a-f0-9]{64}$/),role:z.enum(['artwork','po','reference','other'])}).strict()).min(1).max(100)});
const hash=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');

export function mountInboundStagedWork(app:Express,ingestion:InboundEmailIngestionService,service:InboundOrderService,parser:InboundOrderParsingService,repo:InboundOrdersRepository){
  const resumable=new Map<string,(a:StaffOperationActor,input:unknown,id:string,revision:string)=>Promise<void>>();
  function operation<S extends z.AnyZodObject,R>(name:string,path:string,input:S,summary:string,run:(args:z.output<S>&{organizationId:string;actorUserId:string},signal?:AbortSignal)=>Promise<R>){
    const invoke=(a:StaffOperationActor,i:z.output<S>,signal?:AbortSignal)=>run({...i,organizationId:a.organizationId,actorUserId:a.userId},signal);
    const inspect=async(a:StaffOperationActor,i:z.output<S>,tx?:StaffOperationTransaction)=>{
      const repo=new InboundOrdersRepository(tx as unknown as typeof db|undefined);
      const s=await repo.readEvidenceState(a.organizationId,i.inboundRecordId);
      const fileId=i.fileId??i.archiveFileId;if(fileId&&!s.files.some(f=>f.id===fileId))throw new StaffOperationError(404,'Attachment not found on this submission');
      if(i.expectedEvidenceFingerprint&&i.expectedEvidenceFingerprint!==s.fingerprint)throw new StaffOperationError(409,'Reviewed evidence has changed');
      const selected=s.files.find(f=>f.id===fileId),converted=Boolean(s.record.createdOrderId||s.record.createdQuoteId);
      if(name==='reprocess_email'&&(converted||s.record.sourceType!=='email'))throw new StaffOperationError(409,'Only unconverted email submissions may be reprocessed');
      if(name==='parse'&&converted)throw new StaffOperationError(409,'Converted records cannot be parsed');
      if(name==='import_archive'&&(converted||!selected?.fileRecordId||!isQuarantinedArchive(selected)))throw new StaffOperationError(409,'Review the stored quarantined archive first');
      if(name==='scan_pdf'&&(!selected?.fileRecordId||selected.status==='rejected'||selected.metadataJson?.attachmentState==='blocked_file_type'||(selected.sizeBytes??0)>25*1024*1024))throw new StaffOperationError(409,'File is not eligible for page size analysis');
      const changesTrust=(name==='trust_email'||name==='trust_file')&&String(i.action).startsWith('trust_');
      const rules=changesTrust?await Promise.all([repo.listEmailTrustRules(a.organizationId),repo.listEmailIgnoreRules(a.organizationId)]):null;
      const details={recordId:s.record.id,fingerprint:s.fingerprint,files:s.files.map(f=>({id:f.id,filename:f.sourceFilename,status:f.status})),request:i};
      return {summary,details,revision:hash([details,s.record.updatedAt,s.record.sourceMessageId,rules?.map(rs=>rs.map(r=>[r.id,r.ruleType,r.ruleValue,r.enabled]).sort((a,b)=>String(a[0]).localeCompare(String(b[0]))))])};
    };
    const eventType='staff_submission.'+name;
    const finish=async(a:StaffOperationActor,i:z.output<S>,submissionId:string,reviewedRevision:string)=>{
      const scope=and(eq(events.organizationId,a.organizationId),eq(events.id,submissionId),eq(events.eventType,eventType));
      const set=(state:string)=>db.update(events).set({metadataJson:sql`${events.metadataJson} || jsonb_build_object('state',${state}::text)`}).where(scope);
      const claim=await db.update(events).set({metadataJson:sql`${events.metadataJson} || '{"state":"claimed"}'::jsonb`}).where(and(scope,sql`${events.metadataJson}->>'state'='queued'`)).returning({id:events.id});
      if(!claim.length)return;
      try{
        const [member]=await db.select({role:userOrganizations.role,accountType:users.accountType}).from(userOrganizations).innerJoin(users,eq(users.id,userOrganizations.userId)).innerJoin(organizations,eq(organizations.id,userOrganizations.organizationId)).where(and(eq(userOrganizations.organizationId,a.organizationId),eq(userOrganizations.userId,a.userId),eq(organizations.deleteState,'active'),eq(organizations.isArchived,false)));
        if(!member||member.accountType!=='INTERNAL_USER'||!normalizeOrganizationRole(member.role)){await set('stale');return;}
        try{if((await inspect(a,i)).revision!==reviewedRevision){await set('stale');return;}}catch{await set('stale');return;}
        const outcome=await invoke(a,i);await set(outcome&&typeof outcome==='object'&&'status' in outcome&&typeof outcome.status==='number'&&outcome.status>=400?'failed':'succeeded');
      }catch{await set('uncertain');}
    };
    resumable.set(eventType,(a,request,id,revision)=>finish(a,input.parse(request),id,revision));
    staffOperationsFor(app).register(defineStaffProtected({id:'inbound.'+name,version:'1',description:summary,input,transports:[{method:'POST',path:'/api/inbound-orders'+path}],available:()=>true,authorize:()=>{},effects:[summary,'Commit a staff request before accessing provider or storage. Ambiguous external outcomes are not retried automatically.'],preview:inspect,
      execute:async(a,i,tx)=>{
        const reviewed=await inspect(a,i,tx);
        const [row]=await tx.insert(events).values({organizationId:a.organizationId,inboundRecordId:i.inboundRecordId,actorUserId:a.userId,actorType:'user',eventType,message:summary,metadataJson:{state:'queued',revision:reviewed.revision,input:i}}).returning({id:events.id});
        afterOperationalCommit(()=>finish(a,i,row.id,reviewed.revision));return {submissionId:row.id,status:'queued'};
      }}));
    return (a:StaffOperationActor,i:unknown,signal?:AbortSignal)=>invoke(a,input.parse(i),signal);
  }
  const retryInput=z.object({inboundRecordId:id,submissionId:id}).strict();
  const pending=async(a:StaffOperationActor,i:z.infer<typeof retryInput>,tx?:StaffOperationTransaction)=>{
    const [event]=await (tx??db).select().from(events).where(and(eq(events.organizationId,a.organizationId),eq(events.inboundRecordId,i.inboundRecordId),eq(events.id,i.submissionId),eq(events.actorUserId,a.userId)));
    if(!event||!resumable.has(event.eventType))throw new StaffOperationError(404,'Staff submission not found');
    if(event.metadataJson?.state!=='queued')throw new StaffOperationError(409,'Only a never-claimed submission can be resumed');return event;
  };
  staffOperationsFor(app).register(defineStaffProtected({id:'inbound.resume_submission',version:'1',description:'Resume a committed staff request that was never claimed. Claimed and uncertain requests cannot be retried.',input:retryInput,transports:[{method:'POST',path:'/api/inbound-orders/:id/submissions/:submissionId/resume'}],available:()=>true,authorize:()=>{},effects:['Recheck original staff membership and frozen evidence before claiming the original request once'],
    preview:async(a,i,tx)=>{const event=await pending(a,i,tx);const details={submission:i.submissionId,operation:event.eventType,request:event.metadataJson?.input};return {summary:'Resume unclaimed inbound work',details,revision:hash([details,event.metadataJson?.revision])};},
    execute:async(a,i,tx)=>{const event=await pending(a,i,tx);afterOperationalCommit(()=>resumable.get(event.eventType)!(a,event.metadataJson!.input,event.id,String(event.metadataJson!.revision)));return {submissionId:event.id,status:'queued'};}}));
  return {
    parse:operation('parse','/:id/parse',record,'Parse the current source evidence and prepare an editable review; preserve existing staff edits.',(i,signal)=>runStaffParse(i,service,parser,repo,signal)),
    scan:operation('scan_pdf','/:id/files/:fileId/pdf-size-scan',record.extend({fileId:id,force:z.boolean().default(false)}),'Read the stored PDF and persist its page dimensions.',i=>scanStaffPdf(repo,i)),
    reprocess:operation('reprocess_email','/:id/email-reprocess',record.extend({action:z.enum(['reprocess_email','backfill_attachments','rerun_trust_attachment_download'])}),'Reprocess this inbound email using its selected retrieval action.',i=>ingestion.manuallyReprocessInboundEmailRecord(i)),
    trust:operation('trust_email','/:id/trust-action',record.merge(inboundRecordTrustActionSchema).strict(),'Apply the selected sender or domain trust rule and retrieve attachments if requested.',i=>ingestion.approveRecordTrustAction({...i,note:i.note??null})),
    fileTrust:operation('trust_file','/:id/files/:fileId/trust-action',record.extend({fileId:id}).merge(inboundAttachmentTrustActionSchema).strict(),'Apply the selected attachment trust and retrieval decision.',i=>ingestion.approveAttachmentTrustAction({...i,note:i.note??null})),
    archive:operation('import_archive','/:id/archives/:archiveFileId/import',archiveInput,'Import only the selected entries of the reviewed ZIP, preserving quarantine and provenance.',i=>inboundArchiveResolutionService.importArchiveEntries(i)),
  };
}
