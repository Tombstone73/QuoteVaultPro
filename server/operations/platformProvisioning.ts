import {eq} from 'drizzle-orm';
import {z} from 'zod';
import rateLimit,{ipKeyGenerator,MemoryStore} from 'express-rate-limit';
import {organizations,platformAuditLogs} from '@shared/schema';
import {createOrgWithInvite,slugify} from '../services/orgOnboardingService';
import {configurationCopyRevision,copyOrganizationConfiguration,getConfigurationCopyJob,getConfigurationCopyPreview,retryConfigurationCopyJob} from '../services/organizationConfigurationCopyService';
import {assertProductionMapReady,ensureProductionMapForOrg} from '../services/productionMapService';
import {defineStaffProtected,StaffOperationError,type StaffOperationActor,type StaffOperationTransaction as Tx} from './index';
import {fingerprint} from './readEvidence';
import {copyOutcomeReceipt} from './staffBatchReceipt';
import {sealOwnerInvite} from './ownerInviteDelivery';

type Actor=Pick<StaffOperationActor,'userId'|'email'|'ipAddress'|'userAgent'>;
export const createOrgBodySchema=z.object({name:z.string().min(1).max(255),slug:z.string().max(100).regex(/^[a-z0-9-]*$/).optional(),ownerEmail:z.string().email(),
  seedConfiguration:z.object({enabled:z.boolean().default(false),sourceOrganizationId:z.string().min(1).optional()}).strict().optional()}).strict();
type Creation=z.infer<typeof createOrgBodySchema>;
const store=new MemoryStore(), message='Too many organization creation requests. Try again later.';
const key=(ipKey:string,userId:string)=>`${ipKey}:${userId}`;
export const orgCreateRateLimit=rateLimit({windowMs:3600000,max:5,standardHeaders:true,legacyHeaders:false,store,
  keyGenerator:req=>key(ipKeyGenerator(req.ip??'unknown'),(req.user as any)?.claims?.sub??(req.user as any)?.id??'anon'),message:{success:false,message}});
function normalized(i:Creation){const slug=i.slug?.trim()||slugify(i.name),source=i.seedConfiguration?.enabled?i.seedConfiguration.sourceOrganizationId?.trim():undefined;
  if(!slug)throw new StaffOperationError(400,'Could not derive a valid slug from org name.');
  if(i.seedConfiguration?.enabled&&!source)throw new StaffOperationError(400,'Source organization is required when seeding configuration.');return {slug,source};}
export async function platformAudit(tx:Tx,a:Actor,action:string,orgId:string,metadata:Record<string,unknown>){
  await tx.insert(platformAuditLogs).values({action,orgId,actorUserId:a.userId,actorEmail:a.email??'unknown',ip:a.ipAddress??'unknown',userAgent:(a.userAgent??'').slice(0,512),metadata});}
export async function provisionOrganization(a:Actor,i:Creation,tx:Tx){
  const {slug,source}=normalized(i);if(source)await getConfigurationCopyPreview(source,tx);
  const result=await createOrgWithInvite({name:i.name,slug,ownerEmail:i.ownerEmail,createdByUserId:a.userId},tx);
  const {orgId,ownerEmail}=result;
  await platformAudit(tx,a,'org.create',orgId,{orgId,name:i.name,slug,ownerEmail,inviteCreated:true});
  let configurationCopy=null;
  if(source){configurationCopy=await copyOrganizationConfiguration({sourceOrganizationId:source,destinationOrganizationId:orgId,requestedByUserId:a.userId},tx);
    await platformAudit(tx,a,`org.configuration_copy.${configurationCopy.status==='completed'?'completed':'failed'}`,orgId,{configurationCopy});
  }else{await tx.update(organizations).set({settings:{setupStatus:'READY'},updatedAt:new Date()}).where(eq(organizations.id,orgId));assertProductionMapReady(await ensureProductionMapForOrg(orgId,tx));}
  return {...result,configurationCopy};
}
export async function retryPlatformCopy(a:Actor,jobId:string,tx:Tx){const result=await retryConfigurationCopyJob(jobId,a.userId,tx);
  await platformAudit(tx,a,'org.configuration_copy.retry',result.destinationOrganizationId,{configurationCopy:result});return result;}
async function requireAdmin(a:StaffOperationActor,tx?:Tx){if(!await a.platformSession?.(a,'admin',false,tx))throw new StaffOperationError(404,'Not Found');
  if(!await a.platformSession?.(a,'admin',true,tx))throw new StaffOperationError(401,'STEP_UP_REQUIRED');}
const available=async(a:StaffOperationActor,tx?:Tx)=>(await a.platformSession?.(a,'admin',false,tx))===true;
export const createPlatformOrg=defineStaffProtected({id:'platform.organizations.create',version:'1',input:createOrgBodySchema,available,
  description:'Create a platform organization with an owner invitation. Only the confirming browser receives the invitation.',transports:[{method:'POST',path:'/api/platform/orgs'}],
  effects:['Create an external organization, bootstrap its production map and pills, issue one owner invite, optionally seed configuration, and audit.'],
  authorize:(a,_i,tx)=>requireAdmin(a,tx),async preview(a,i,tx){const {slug,source}=normalized(i);const details={name:i.name,slug,ownerEmail:i.ownerEmail,seed:source?await getConfigurationCopyPreview(source,tx):null};
    const revision=fingerprint([details,source&&await configurationCopyRevision(source,tx)]);await requireAdmin(a,tx);return {details,revision,summary:`Create ${slug} and issue an owner invitation.`};},
  async execute(a,i,tx){await requireAdmin(a,tx);if((await store.increment(key(ipKeyGenerator(a.ipAddress??'unknown'),a.userId))).totalHits>5)throw new StaffOperationError(429,message);
    const result=await provisionOrganization(a,i,tx);await requireAdmin(a,tx);
    return sealOwnerInvite(copyOutcomeReceipt(Object.freeze({}),true,result.configurationCopy?.status==='failed'),result.inviteToken);},
});
export const retryPlatformJob=defineStaffProtected({id:'platform.copy_jobs.retry',version:'1',input:z.object({jobId:z.string().min(1)}).strict(),available,
  description:'Retry one failed organization configuration copy, only against its original source and destination.',transports:[{method:'POST',path:'/api/platform/organization-copy-jobs/:jobId/retry'}],
  effects:['Retry copying the reviewed configuration graph, record job and destination setup state, and audit.'],authorize:(a,_i,tx)=>requireAdmin(a,tx),
  async preview(a,i,tx){const job=await getConfigurationCopyJob(i.jobId,tx);if(!job)throw new StaffOperationError(404,'Copy job not found.');if(job.status!=='failed')throw new StaffOperationError(409,'Only failed jobs can be retried.');
    const details={jobId:job.id,source:await getConfigurationCopyPreview(job.sourceOrganizationId,tx),destination:job.destinationOrganizationId};
    const revision=fingerprint([details,job.updatedAt,await configurationCopyRevision(job.sourceOrganizationId,tx),await configurationCopyRevision(job.destinationOrganizationId,tx,true)]);await requireAdmin(a,tx);return {details,revision,summary:'Retry the failed configuration copy.'};},
  async execute(a,i,tx){await requireAdmin(a,tx);const job=await retryPlatformCopy(a,i.jobId,tx);await requireAdmin(a,tx);return copyOutcomeReceipt({},false,job.status!=='completed');},
});
