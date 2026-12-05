import { and, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { customerContactQuickBooksSourceSnapshots as snapshots, platformAuditLogs } from '@shared/schema';
import { db } from '../db';
import { CustomerContactMigrationService } from '../services/customerContactMigration/service';
import { defineStaffProtected, StaffOperationError, type StaffOperationActor, type StaffOperationTransaction } from './index';
import { fingerprint } from './readEvidence';

const input=z.object({organizationId:z.string().min(1),quickBooksSourceSnapshotId:z.string().min(1),sourceLabel:z.string().max(255).optional(),qbSourceLabel:z.string().max(255).optional()}).strict();
type Batch=Parameters<CustomerContactMigrationService['createBatch']>[0];
export async function createPlatformMigrationBatch(a:Pick<StaffOperationActor,'userId'|'email'|'userAgent'|'ipAddress'>,i:Omit<Batch,'actorUserId'>,tx:StaffOperationTransaction) {
  const result=await new CustomerContactMigrationService(tx).createBatch({...i,actorUserId:a.userId});
  await tx.insert(platformAuditLogs).values({action:'customer_contact_migration.batch_created',actorUserId:a.userId,actorEmail:a.email??'unknown',orgId:i.organizationId,
    ip:a.ipAddress??'unknown',userAgent:(a.userAgent??'').slice(0,512),metadata:{batchId:result.batch.id,summary:result.summary}});
  return result;
}
async function snapshot(i:z.infer<typeof input>,tx?:StaffOperationTransaction) {
  const q=(tx??db).select({id:snapshots.id,organizationId:snapshots.organizationId,updatedAt:snapshots.updatedAt,sourceMode:snapshots.sourceMode,
    count:snapshots.retrievedCount,digest:sql<string>`encode(sha256(convert_to(${snapshots.rawCustomersJson}::text, 'UTF8')), 'hex')`}).from(snapshots).where(and(eq(snapshots.organizationId,i.organizationId),eq(snapshots.id,i.quickBooksSourceSnapshotId),eq(snapshots.status,'ready')));
  const [row]=await (tx?q.for('share'):q); if(!row)throw new StaffOperationError(404,'Ready source snapshot not found in the selected organization.');return row;
}
const allowed=async(a:StaffOperationActor,tx?:StaffOperationTransaction)=>(await a.platformSession?.(a,'operator',false,tx))===true;
async function authorize(a:StaffOperationActor,i:z.infer<typeof input>,tx?:StaffOperationTransaction){
  if(!await allowed(a,tx))throw new StaffOperationError(404,'Not Found');await snapshot(i,tx);
}
export const platformMigrationBatch=defineStaffProtected({id:'platform.migrations.stage_snapshot',version:'1',
  description:'Stage a migration batch from an existing ready QuickBooks source snapshot in the selected organization. Does not finalize or write permanent customer records.',
  transports:[{method:'POST',path:'/api/platform/customer-contact-migrations'}],input,available:allowed,authorize,authorizeReceipt:authorize,
  effects:['Match the selected snapshot against this organization and create staged batch and review records plus the platform audit.'],
  async preview(a,i,tx){const {digest,...source}=await snapshot(i,tx);if(!await allowed(a,tx))throw new StaffOperationError(404,'Not Found');
    const details={source,input:i};return {summary:`Stage ${source.count} source customers for review.`,details,revision:fingerprint([digest,details])};},
  async execute(a,i,tx){await authorize(a,i,tx);const result=await createPlatformMigrationBatch(a,i,tx);if(!await allowed(a,tx))throw new StaffOperationError(404,'Not Found');return {batchId:result.batch.id};},
});
