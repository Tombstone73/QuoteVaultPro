import {createHash} from 'node:crypto';
import {and,eq,sql} from 'drizzle-orm';
import {z} from 'zod';
import {auditLogs,bugReports,organizations} from '@shared/schema';
import {db} from '../db';
import {imageExtension} from '../lib/bugReportSharing';
import {defineStaffProtected,defineStaffWorkspace,StaffOperationError,type StaffOperationActor as Actor,type StaffOperationTransaction as Tx} from './index';
import {fingerprint} from './readEvidence';

const uuid=z.string().uuid();
const source=z.object({fileRecordId:uuid,filename:z.string().min(1).max(255),mimeType:z.string(),size:z.number().int().positive().max(10*1024*1024),sha256:z.string().regex(/^[a-f0-9]{64}$/),conversationId:z.string().nullable(),attachmentId:uuid.nullable()}).strict();
type Original=z.infer<typeof source>;
const incoming=new WeakMap<Actor,Original>();
type Page={url:string;screenWidth?:number;screenHeight?:number;metadata?:Record<string,unknown>;name?:string};
const pages=new WeakMap<Actor,Page>();
export function browserReportActor(actor:Actor,page:Page){pages.set(actor,page);return actor;}
const unavailable=()=>new StaffOperationError(409,'Screenshot original expired, changed, or unavailable.');
const hash=(b:Buffer)=>createHash('sha256').update(b).digest('hex');
export function validateScreenshot(bytes:Buffer,mimeType:string){
  const ext=imageExtension(bytes);
  const mime=ext==='.jpg'?'image/jpeg':`image/${ext?.slice(1)}`;
  if(!ext || bytes.length>10*1024*1024 || mime!==(mimeType==='image/jpg'?'image/jpeg':mimeType))throw new StaffOperationError(400,'Invalid screenshot bytes or media type.');
  return hash(bytes);
}
// Installed only inside canonical browser upload's persistLink transaction.
export function browserOriginalActor(actor:Actor,original:Original){const bound={...actor};incoming.set(bound,source.parse(original));return bound;}
async function selected(actor:Actor,id:string,tx?:Tx,allowPendingSelection=false):Promise<Original>{
  const browser=incoming.get(actor);if(browser && browser.fileRecordId===id)return browser;
  if(!actor.sourceContext?.activeAttachmentIds.includes(id))throw unavailable();
  const {readCurrentDocumentOriginal}=await import('../services/purchasing/currentDocumentOriginal');
  const f=await readCurrentDocumentOriginal(actor,id,tx,{allowPendingSelection});
  if(!('fileRecordId' in f)||typeof f.fileRecordId!=='string'||!/^([^/\\:\x00-\x1f]){1,255}$/.test(f.fileName)||validateScreenshot(f.bytes,f.mimeType)!==f.sha256)throw unavailable();
  return {fileRecordId:f.fileRecordId,filename:f.fileName,mimeType:f.mimeType,size:f.bytes.length,sha256:f.sha256,conversationId:actor.sourceContext.conversationId,attachmentId:id};
}
async function verifiedBytes(org:string,f:Original){
  const {readArtworkFileForOrganization}=await import('../services/artwork/ArtworkFileAccessService');
  const raw=await readArtworkFileForOrganization({organizationId:org,fileRecordId:f.fileRecordId,variant:'original'});
  if(!raw || raw.filename!==f.filename||raw.mimeType!==f.mimeType||raw.buffer.length!==f.size||validateScreenshot(raw.buffer,raw.mimeType)!==f.sha256)throw unavailable();
  return raw.buffer;
}
const stageKind='bug_report_screenshot_stage',linkKind='bug_report_original';
const policy={available:()=>true,authorize:()=>{},version:'1'};
export const stageScreenshot=defineStaffWorkspace({available:policy.available,authorize:policy.authorize,id:'bugReports.stageScreenshot',transports:[{method:'POST',path:'/api/bug-reports/screenshot'}],description:'Prepare the selected screenshot as a private source for a staff report without submitting one.',input:z.object({sourceId:uuid}).strict(),
  async execute(a,{sourceId},tx) {
    const f=await selected(a,sourceId,tx,true);
    const key=JSON.stringify([stageKind,a.organizationId,a.userId,sourceId]);
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
    const [existing]=await tx.select({id:auditLogs.id}).from(auditLogs).where(and(
      eq(auditLogs.organizationId,a.organizationId),eq(auditLogs.userId,a.userId),
      eq(auditLogs.entityType,stageKind),eq(auditLogs.entityId,sourceId),
      sql`${auditLogs.createdAt} > now() - interval '1 hour' and ${auditLogs.newValues} = ${JSON.stringify(f)}::jsonb`,
    )).limit(1);
    const saved=existing ?? (await tx.insert(auditLogs).values({organizationId:a.organizationId,userId:a.userId,entityType:stageKind,entityId:sourceId,actionType:'CREATE',description:'Staged support screenshot original',newValues:f}).returning({id:auditLogs.id}))[0];
    return {sourceId:saved.id,filename:f.filename,mimeType:f.mimeType,size:f.size};
  },
});
async function resolve(a:Actor,id:string,tx?:Tx){
  // An active turn selection cannot be substituted with another staged file.
  if(a.sourceContext?.activeAttachmentIds.includes(id))return selected(a,id,tx);
  const q=(tx??db).select({values:auditLogs.newValues}).from(auditLogs).where(and(eq(auditLogs.id,id),eq(auditLogs.organizationId,a.organizationId),eq(auditLogs.userId,a.userId),eq(auditLogs.entityType,stageKind),sql`${auditLogs.createdAt} > now() - interval '1 hour'`)).limit(1);
  const [row]=await(tx?q.for('share'):q);const parsed=source.safeParse(row?.values);
  if(!parsed.success)throw unavailable();
  if(parsed.data.conversationId || a.sourceContext?.activeAttachmentIds.length){
    if(parsed.data.conversationId!==a.sourceContext?.conversationId||!parsed.data.attachmentId)throw unavailable();
    const f=await selected(a,parsed.data.attachmentId,tx);if(fingerprint(f)!==fingerprint(parsed.data))throw unavailable();return f;
  }
  await verifiedBytes(a.organizationId,parsed.data);return parsed.data;
}
export const reportInput=z.object({type:z.enum(['bug','feature']).default('bug'),severity:z.enum(['low','medium','high','critical']),title:z.string().min(3).max(200),description:z.string().min(3).max(5000),sourceIds:z.array(uuid).max(5).default([])}).strict();
async function images(a:Actor,ids:string[],tx?:Tx){
  if(new Set(ids).size!==ids.length)throw new StaffOperationError(400,'Duplicate screenshot');
  const files:Original[]=[];let total=0;for(const id of ids){const f=await resolve(a,id,tx);total+=f.size;if(total>25*1024*1024)throw new StaffOperationError(413,'Screenshot total exceeds 25 MB');files.push(f);}return files;
}
export const createReport=defineStaffProtected({...policy,id:'bugReports.create',description:'Submit an open bug report or feature request with optional selected screenshots.',transports:[{method:'POST',path:'/api/bug-reports'}],input:reportInput,effects:['Create open feedback, link reviewed originals and audit submission'],choices:()=>({type:['bug','feature'],severity:['low','medium','high','critical']}),
  async preview(a,i,tx){const files=await images(a,i.sourceIds,tx);return {summary:`Submit ${i.type}: ${i.title}`,details:{...i,screenshots:files.map(f=>({filename:f.filename,size:f.size,sha256:f.sha256}))},revision:fingerprint([i,files])};},
  async execute(a,i,tx){const files=await images(a,i.sourceIds,tx);const page=pages.get(a),url=page?.url??'Not captured (staff assistant)',userAgent=(a.userAgent??'').slice(0,1024);
    const [org]=await tx.select({id:organizations.id,name:organizations.name,slug:organizations.slug}).from(organizations).where(eq(organizations.id,a.organizationId)).limit(1);
    if(!org)throw unavailable();
    const [report]=await tx.insert(bugReports).values({orgId:a.organizationId,createdByUserId:a.userId,createdByEmail:a.email??'',type:i.type,title:i.title,description:i.description,severity:i.severity,status:'open',url,userAgent,screenWidth:page?.screenWidth??null,screenHeight:page?.screenHeight??null,screenshotUrls:[],screenshotAttachments:[],metadata:{...page?.metadata,autoContextServer:{capturedAt:new Date().toISOString(),currentPageUrl:url,browserUserAgent:userAgent,user:{id:a.userId,email:a.email??null,name:page?.name||a.email||null},organization:org}}}).returning({id:bugReports.id,referenceNumber:bugReports.referenceNumber});
    const attachments=[];for(const [displayOrder,f] of Array.from(files.entries())){const [link]=await tx.insert(auditLogs).values({organizationId:a.organizationId,userId:a.userId,entityType:linkKind,entityId:report.id,actionType:'CREATE',description:'Linked verified support original',newValues:{...f,sourceId:i.sourceIds[displayOrder]}}).returning({id:auditLogs.id});attachments.push({filename:f.filename,mimeType:f.mimeType,size:f.size,displayOrder,storagePath:`report-original:${link.id}`});}
    if(attachments.length)await tx.update(bugReports).set({screenshotAttachments:attachments,screenshotUrls:attachments.map(f=>f.storagePath),screenshotUrl:attachments[0].storagePath}).where(and(eq(bugReports.orgId,a.organizationId),eq(bugReports.id,report.id)));
    await tx.insert(auditLogs).values({organizationId:a.organizationId,userId:a.userId,userName:a.email??'',actionType:'CREATE',entityType:'bug_report',entityId:report.id,entityName:i.title,description:`Feedback submitted: ${report.referenceNumber} [${i.type}] [${i.severity}] ${i.title}`,ipAddress:a.ipAddress,userAgent,newValues:{type:i.type,referenceNumber:report.referenceNumber}});return report;
  }
});
export async function readReportOriginal(org:string,reportId:string,marker:string){
  const id=uuid.safeParse(marker.replace(/^report-original:/,''));if(!id.success)throw unavailable();
  const [row]=await db.select({v:auditLogs.newValues}).from(auditLogs).where(and(eq(auditLogs.id,id.data),eq(auditLogs.organizationId,org),eq(auditLogs.entityType,linkKind),eq(auditLogs.entityId,reportId))).limit(1);
  const f=source.extend({sourceId:uuid}).safeParse(row?.v);if(!f.success)throw unavailable();return verifiedBytes(org,f.data);
}
