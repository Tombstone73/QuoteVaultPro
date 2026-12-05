import {and,eq} from 'drizzle-orm';
import {z} from 'zod';
import {lineItemFiles,localFileCopyJobs,orderAuditLog,orderLineItems,orders,productionJobs} from '@shared/schema';
import {hasAdminOrOwnerOperationalRole,normalizeRole} from '@shared/roleAccess';
import {db} from '../db';
import {afterOperationalCommit} from '../services/operationalDependencyEvents';
import {queueLineItemFilePreviewRepair} from '../prepressFileService';
import {defineStaffProtected,StaffOperationError,type StaffOperationActor,type StaffOperationTransaction} from './index';

const fileInput=z.object({fileId:z.string().min(1)}).strict();
const removalInput=fileInput.extend({reason:z.string().trim().max(1000).default('')});
const fail=(status:number,message:string,code:string):never=>{throw Object.assign(new StaffOperationError(status,message),{statusCode:status,code});};
async function fileTarget(org:string,fileId:string,tx?:StaffOperationTransaction){
  const q=(tx??db).select({id:lineItemFiles.id,orderId:orders.id,lineItemId:orderLineItems.id,workflowState:orderLineItems.workflowState,fileRecordId:lineItemFiles.fileRecordId,originalFilename:lineItemFiles.originalFilename,status:lineItemFiles.status,role:lineItemFiles.role}).from(lineItemFiles)
    .innerJoin(orders,and(eq(orders.id,lineItemFiles.orderId),eq(orders.organizationId,org))).innerJoin(orderLineItems,and(eq(orderLineItems.id,lineItemFiles.lineItemId),eq(orderLineItems.orderId,orders.id)))
    .where(and(eq(lineItemFiles.organizationId,org),eq(lineItemFiles.id,fileId))).limit(1);
  const [file]=await(tx?q.for('update',{of:lineItemFiles}):q);if(!file) return fail(404,'Production file not found','PRODUCTION_FILE_NOT_FOUND');return file;
}
async function removalTarget(a:StaffOperationActor,i:z.infer<typeof removalInput>,tx?:StaffOperationTransaction){
  const file=await fileTarget(a.organizationId,i.fileId,tx),runner=tx??db;
  if(file.role!=='final') return fail(404,'Production file not found','PRODUCTION_FILE_NOT_FOUND');
  const role=normalizeRole(a.organizationRole),admin=hasAdminOrOwnerOperationalRole(role);
  if(!admin && role!=='manager') return fail(403,'You do not have permission to remove production files','PRODUCTION_FILE_DELETE_FORBIDDEN');
  const jq=runner.select({id:productionJobs.id,status:productionJobs.status}).from(productionJobs).where(and(eq(productionJobs.organizationId,a.organizationId),eq(productionJobs.lineItemId,file.lineItemId))).orderBy(productionJobs.id);
  const jobs=await(tx?jq.for('share'):jq),completed=file.workflowState==='completed'||jobs.some(j=>j.status==='done');
  if(completed&&!admin) return fail(403,'Administrator permission is required to remove a completed production file','COMPLETED_FILE_DELETE_PERMISSION_REQUIRED');
  if(file.status==='retired') return {file,completed:false,pendingIds:[] as string[],replacementRequired:false,jobs};
  if(file.status!=='active') return fail(409,'Production file is no longer active','PRODUCTION_FILE_ALREADY_REMOVED');
  if(completed&&!i.reason) return fail(400,'A reason is required when removing a completed production file','DELETION_REASON_REQUIRED');
  const cq=runner.select({id:localFileCopyJobs.id,status:localFileCopyJobs.status}).from(localFileCopyJobs).where(and(eq(localFileCopyJobs.organizationId,a.organizationId),eq(localFileCopyJobs.sourceFileId,file.id))).orderBy(localFileCopyJobs.id);
  const copies=await(tx?cq.for('update'):cq);
  if(copies.some(j=>j.status==='claimed')) return fail(409,'A Local Bridge copy is in progress for this production file','LOCAL_BRIDGE_COPY_IN_PROGRESS');
  if(jobs.some(j=>['in_progress','printing','finishing'].includes(j.status))) return fail(409,'This production file is in active use by production','PRODUCTION_FILE_IN_ACTIVE_USE');
  const finals=await runner.select({id:lineItemFiles.id}).from(lineItemFiles).where(and(eq(lineItemFiles.organizationId,a.organizationId),eq(lineItemFiles.lineItemId,file.lineItemId),eq(lineItemFiles.role,'final'),eq(lineItemFiles.status,'active')));
  return {file,completed,jobs,pendingIds:copies.filter(j=>j.status==='pending').map(j=>j.id),replacementRequired:finals.length===1};
}
export async function retireFinal(tx:StaffOperationTransaction,a:StaffOperationActor,i:z.infer<typeof removalInput>,name=a.email){
  const {file,completed,pendingIds,replacementRequired}=await removalTarget(a,i,tx),alreadyRemoved=file.status==='retired';
  if(!alreadyRemoved){
    if(pendingIds.length) await tx.update(localFileCopyJobs).set({status:'canceled',lastError:'Canceled because the final production file was retired.',updatedAt:new Date()}).where(and(eq(localFileCopyJobs.organizationId,a.organizationId),eq(localFileCopyJobs.sourceFileId,file.id),eq(localFileCopyJobs.status,'pending')));
    await tx.update(lineItemFiles).set({status:'retired'}).where(and(eq(lineItemFiles.id,file.id),eq(lineItemFiles.organizationId,a.organizationId),eq(lineItemFiles.status,'active')));
    await tx.insert(orderAuditLog).values({orderId:file.orderId,orderLineItemId:file.lineItemId,userId:a.userId,userName:name,actionType:'production_file_retired',fromStatus:'active',toStatus:'retired',note:`Removed ${file.originalFilename} from Final Production Files${i.reason?`: ${i.reason}`:''}.`,metadata:{productionFileId:file.id,filename:file.originalFilename,reason:i.reason||null,completed,pendingBridgeJobsCanceled:pendingIds.length,replacementRequired,storageCleanup:'not_attempted_shared_object_preserved'}});
  }
  return {productionFileId:file.id,alreadyRemoved,completed,replacementRequired,pendingBridgeJobsCanceled:pendingIds.length};
}
export const removeFinal=defineStaffProtected({id:'prepress.removeFinal',version:'1',input:removalInput,description:'Retire a selected production file without deleting shared bytes.',transports:[{method:'POST',path:'/api/prepress/files/:fileId/remove'}],effects:['Retire this final link, cancel its pending bridge copies and audit the removal.'],available:a=>['owner','admin','manager'].includes(a.organizationRole??''),authorize:async(a,i,tx)=>{await removalTarget(a,i,tx);},
  async preview(a,i,tx){const target=await removalTarget(a,i,tx);if(target.file.status!=='active')throw new StaffOperationError(409,'File already removed');const details={...target,reason:i.reason};return {details,revision:JSON.stringify(details),summary:`Retire ${target.file.originalFilename}; cancel ${target.pendingIds.length} pending copies${target.replacementRequired?'; replacement required':''}`};},execute:(a,i,tx)=>retireFinal(tx,a,i)});

export const previewRepair=defineStaffProtected({id:'prepress.repairPreview',version:'1',input:fileInput,description:'Repair private preview derivatives of the selected file after commit.',transports:[{method:'POST',path:'/api/prepress/files/:fileId/ensure-preview'}],available:()=>true,authorize:async(a,i,tx)=>{await fileTarget(a.organizationId,i.fileId,tx);},effects:['Run the native preview repair for this file after commit; the original file is preserved.'],
  async preview(a,i,tx){const file=await fileTarget(a.organizationId,i.fileId,tx);if(file.status!=='active')throw new StaffOperationError(409,'Select an active file');const effect=file.fileRecordId?'Repair derivatives for the existing canonical file.':'Canonicalize the legacy storage reference before repairing derivatives.';const details={...file,effect};return {summary:`Prepare preview and thumbnail for ${file.originalFilename}`,details,revision:JSON.stringify(details)};},
  async execute(a,i){afterOperationalCommit(async()=>{await repairFile(a.organizationId,a.userId,i.fileId);});return {fileId:i.fileId};}});
export async function repairFile(organizationId:string,actorUserId:string,fileId:string){
  const file = await fileTarget(organizationId,fileId);
  if(file.status!=='active')throw new StaffOperationError(409,'Select an active file');
  return queueLineItemFilePreviewRepair({organizationId,actorUserId,fileId}).completion;
}
