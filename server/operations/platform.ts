import { z } from 'zod';
import { defineStaffRead, StaffOperationError, type StaffOperationActor } from './index';
import { fingerprint, type ReadEvidencePolicy } from './readEvidence';
import type { PlatformRole } from '../services/platformSessionAuthority';
import { getEditableOrganizations } from '../services/organizationEditorService';
import { getConfigurationCopyPreview, getConfigurationCopyJob, listRecentConfigurationCopyJobs } from '../services/organizationConfigurationCopyService';
import { customerContactMigrationService as migration } from '../services/customerContactMigration/service';

const id = z.string().min(1);
const limit = z.number().int().optional();
function fields(row: unknown, keys: readonly string[]) {
  return Object.fromEntries(keys.map(k => [k, (row as Record<string, unknown>)[k]]));
}
const jobFields = ['id','sourceOrganizationId','destinationOrganizationId','status','entityCounts','startedAt','completedAt','failedAt'];
const batchFields = ['id','organizationId','status','createdAt','updatedAt','finalizedAt'];
const reportKinds = ['completed-mappings','exceptions','rejected-records','conflicts','failed-records'] as const;

function platformRead<S extends z.ZodRawShape,R>(name: string, path: string, role: PlatformRole, description: string,
  shape: S, nativeRead: (args: z.output<z.ZodObject<S>>) => Promise<R>, project = (data: R): unknown => data) {
  const input = z.object(shape).strict();
  const available = async (a: StaffOperationActor) => (await a.platformSession?.(a, role)) === true;
  const authorize = async (a: StaffOperationActor) => { if (!await available(a)) throw new StaffOperationError(404, 'Not Found'); };
  async function read(a: StaffOperationActor, args: z.output<typeof input>) {
    await authorize(a);
    const result = await nativeRead(args);
    await authorize(a); // A long-running projection can outlast the login or grant.
    return result;
  }
  const keys = Object.keys(shape).sort(), contract = fingerprint([name,keys]);
  const evidence: ReadEvidencePolicy = { version: 1, requireReceipt: true,
    capture(display, raw) {
      const args = input.parse(raw);
      const selectors = keys.map(k => args[k] == null ? null : k === 'limit' ? z.number().int().min(1).max(100).parse(args[k]) : k === 'kind' ? reportKinds.indexOf(z.enum(reportKinds).parse(args[k])) : z.string().uuid().parse(args[k]));
      return {view:3,rows:[],exact:{selectors,contract,display:fingerprint(display)}};
    }, async reauthorize(a, receipt) {
      const exact = receipt.exact;
      if (receipt.view !== 3 || !exact || exact.contract !== contract || exact.selectors.length !== keys.length) return false;
      const args = input.parse(Object.fromEntries(keys.flatMap((k,i) => exact.selectors[i] === null ? [] : [[k,k==='kind'?reportKinds[Number(exact.selectors[i])]:exact.selectors[i]]])));
      return fingerprint(project(await read(a,args))) === exact.display;
    } };
  return { nativeRead, operation: defineStaffRead({id:`platform.${name}`, description, transports:[{method:'GET',path:`/api/platform${path}`}],
    input, available, authorize, read, projectForDispatch: (_a,data) => project(data as R), evidence}) };
}

export const platformReads = {
  organizations: platformRead('organizations.list','/orgs','operator','List organizations in the platform editor.', {}, () => getEditableOrganizations()),
  preview: platformRead('configuration.preview','/orgs/:organizationId/configuration-copy-preview','admin','Preview configuration seeding for an explicit source organization.',{organizationId:id}, a => getConfigurationCopyPreview(a.organizationId)),
  jobs: platformRead('copy_jobs.list','/organization-copy-jobs','admin','List recent configuration copy jobs.',{limit}, a => listRecentConfigurationCopyJobs(a.limit), data => (data as unknown[]).map(r => fields(r,jobFields))),
  job: platformRead('copy_jobs.get','/organization-copy-jobs/:jobId','admin','Read one configuration copy job.',{jobId:id}, async a => {
    const job = await getConfigurationCopyJob(a.jobId); if (!job) throw new StaffOperationError(404,'Copy job not found.'); return job;
  }, data => fields(data,jobFields)),
  status: platformRead('migrations.source_status','/customer-contact-migrations/qb-source/status','operator','Check the target organization’s QuickBooks migration source and open its attended retrieval or upload workflow. No external fetch or file is submitted by this read.',{organizationId:id}, async a => ({organizationId:a.organizationId,status:await migration.getQuickBooksSourceStatus(a.organizationId)}), ({organizationId,status}) => ({...fields(status,['connected','state','authState','healthState','requiresUserAction','connectedCompanyName','lastSuccessfulSyncAt']),
    browserActions:['retrieve','upload'].map(sourceAction=>({sourceAction,organizationId,href:`/admin/developer/customer-contact-migration?organizationId=${encodeURIComponent(organizationId)}&sourceAction=${sourceAction}`}))})),
  batches: platformRead('migrations.list','/customer-contact-migrations','operator','List migration batches in the target organization.',{organizationId:id,limit}, a => migration.listBatches(a.organizationId,a.limit), data => (data as unknown[]).map(r => fields(r,batchFields))),
  batch: platformRead('migrations.get','/customer-contact-migrations/:batchId','operator','Read migration batch status and finalization preview within the target organization.',{organizationId:id,batchId:id}, async a => {
    const batch = await migration.getBatch(a.organizationId,a.batchId); if (!batch) throw new StaffOperationError(404,'Migration batch not found.'); return batch;
  }, data => ({batch:fields((data as {batch:unknown}).batch,batchFields),finalizePreview:(data as {finalizePreview:unknown}).finalizePreview})),
  report: platformRead('migrations.report','/customer-contact-migrations/:batchId/report/:kind','operator','Open the authenticated CSV report for a migration batch.',{organizationId:id,batchId:id,kind:z.enum(reportKinds)}, async a => {
    const batch = await migration.getBatch(a.organizationId,a.batchId);
    if (!batch) throw new StaffOperationError(404,'Migration batch not found.');
    const report = migration.buildReportCsv(a.kind,a.batchId,batch);
    if (!report) throw new StaffOperationError(400,'Unknown report kind.');
    const authenticatedUrl=`/api/platform/customer-contact-migrations/${encodeURIComponent(a.batchId)}/report/${a.kind}?organizationId=${encodeURIComponent(a.organizationId)}`;
    return {...report,authenticatedUrl};
  }, ({rowCount,authenticatedUrl})=>({rowCount,authenticatedUrl})),
};
