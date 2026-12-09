import { promises as fs } from 'node:fs';
import type { InboundOrdersRepository } from '../../storage/inboundOrders.repo';
import type { InboundOrderService } from './InboundOrderService';
import type { InboundOrderParsingService } from './InboundOrderParsingService';
import { InboundParseDeadline,InboundParseFailure } from './inboundParseDeadline';
import { InboundEvidenceConflictError } from './inboundEmailEvidenceFingerprint';
import { inboundPdfSizeAnalysisService } from './InboundPdfSizeAnalysisService';
import { canonicalFileReadResolver } from '../storage/CanonicalFileReadResolver';
import { storageProviderConfigRepository } from '../../storage/storageProviderConfig.repo';
import { storageRegistry } from '../storage/StorageRegistry';

export async function runStaffParse(scope:{organizationId:string;inboundRecordId:string;actorUserId:string},service:InboundOrderService,parser:InboundOrderParsingService,repo:InboundOrdersRepository,signal?:AbortSignal){
  const deadline=new InboundParseDeadline(scope,110_000,signal);
  try{
    const result=await deadline.run('parse_request',()=>parser.parseInboundOrderRecord({...scope,signal:deadline.signal,parseOperationId:deadline.id}));
    const parsed=result.draft;
    if(!parsed)return {status:422,body:{success:false,message:result.latestAttempt.errors.find(e=>typeof e.message==='string')?.message||'Parse completed but did not produce a usable review draft.',data:result}};
    const metadata={parseAttemptId:result.latestAttempt.id,extractedLineItemCount:parsed.lineItems.length,extractedAttachmentCount:parsed.artwork.length,poCandidateCount:(parsed.evidence?.items??[]).filter(i=>i.type==='PDF_ATTACHMENT'&&i.documentType==='purchase_order').length,missingDecisionCount:parsed.missingDecisions.length,warningCount:parsed.globalWarnings.length};
    try{
      const reviewDraft=await deadline.run('draft_reconciliation',()=>result.record.sourceType==='email'?service.getReviewDraft(scope):service.refreshReviewDraftFromLatestParse(scope));
      await deadline.run('parse_audit',()=>repo.createEvent({...scope,actorType:'user',eventType:'parse.review_draft_persisted',fromStatus:result.record.status,toStatus:reviewDraft.status==='ready_to_convert'?'ready':result.record.status,message:result.record.sourceType==='email'&&!reviewDraft.initializedFromParse?'Existing staff review draft retained after parse; adopting new suggestions requires explicit refresh.':'Editable review draft persisted after parse.',metadataJson:{...metadata,reviewDraftId:reviewDraft.id,reviewDraftStatus:reviewDraft.status,reviewDraftPersisted:true}}));
      return {status:200,body:{success:true,data:{...result,reviewDraft}}};
    }catch(error){
      if(error instanceof InboundParseFailure)throw error;
      if(error instanceof InboundEvidenceConflictError)return {status:409,body:{success:false,message:error.message,data:result}};
      const message='Parse completed, but the editable draft could not be prepared. Staff edits are retained; retry loading the latest parse before deliberate reconciliation.';
      await deadline.run('parse_audit',()=>repo.createEvent({...scope,actorType:'system',eventType:'parse.review_draft_persistence_failed',fromStatus:result.record.status,toStatus:result.record.status,message,metadataJson:{...metadata,reviewDraftPersisted:false,errorMessage:message}}));
      return {status:500,body:{success:false,code:'PARSE_REVIEW_DRAFT_UNAVAILABLE',message,data:result}};
    }
  }finally{deadline.dispose();}
}

export async function scanStaffPdf(repo:InboundOrdersRepository,scope:{organizationId:string;inboundRecordId:string;fileId:string;force:boolean}){
  const file=await repo.getFile(scope.organizationId,scope.inboundRecordId,scope.fileId),max=25*1024*1024;
  if(!file)throw Object.assign(Error('Inbound attachment not found'),{statusCode:404});
  if(!file.fileRecordId||file.status==='rejected'||file.metadataJson?.attachmentState==='blocked_file_type')throw Object.assign(Error('This attachment is not available for PDF size detection.'),{statusCode:409,code:'PDF_SIZE_UNAVAILABLE'});
  const tooBig=()=>Object.assign(Error('This PDF is too large to scan for page size.'),{statusCode:413,code:'PDF_SIZE_LIMIT'});
  if((file.sizeBytes??0)>max)throw tooBig();
  const analysis=await inboundPdfSizeAnalysisService.scan({...scope,file,readBytes:async()=>{
    const resolved=await canonicalFileReadResolver.resolveOriginal(file.fileRecordId!);
    if(resolved.status!=='available'||!resolved.providerConfigId)throw Error('unavailable');
    const providerConfig=await storageProviderConfigRepository.getByIdForOrganization(scope.organizationId,resolved.providerConfigId);
    if(!providerConfig)throw Error('unavailable');
    const handle=await storageRegistry.getAdapter(providerConfig.providerType).getDownloadHandle({providerConfig,objectKey:resolved.objectKey,localPathRef:resolved.localPathRef});
    if(handle.kind==='local_path'){if((await fs.stat(handle.value)).size>max)throw tooBig();return new Uint8Array(await fs.readFile(handle.value));}
    const response=await fetch(handle.value);if(!response.ok||!response.body)throw Error('unavailable');const reader=response.body.getReader(),chunks:Uint8Array[]=[];let size=0;
    try{for(;;){const {done,value}=await reader.read();if(done)break;if((size+=value.length)>max)throw tooBig();chunks.push(value);}}finally{await reader.cancel().catch(()=>{});}
    return new Uint8Array(Buffer.concat(chunks,size));
  }});return {analysis,file:await repo.getFile(scope.organizationId,scope.inboundRecordId,scope.fileId)};
}
