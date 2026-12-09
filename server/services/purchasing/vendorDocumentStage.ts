import { and, eq, gt, sql } from 'drizzle-orm';
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { procurementOriginalStages as stages } from '@shared/schema';
import { db } from '../../db';
import { StaffOperationError, type StaffOperationActor, type StaffOperationTransaction } from '../../operations';
import type { VendorDocumentInput } from './vendorDocumentService';

// One replaceable slot per authenticated staff member/tenant. A new upload rotates
// the opaque ID, so an approval for a previous original cannot use its replacement.
export async function stageProcurementOriginal(a:StaffOperationActor,original:VendorDocumentInput['original'],tx?:StaffOperationTransaction) {
  const q=tx??db, id=randomUUID();
  if (!original.bytes.length || original.bytes.length>10485760) throw new StaffOperationError(413,'Original must be 1 byte to 10 MB.');
  const values={id,organizationId:a.organizationId,userId:a.userId,filename:z.string().min(1).max(255).parse(original.fileName),mimeType:z.string().min(1).max(128).parse(original.mimeType),
    originalBytes:original.bytes,sha256:createHash('sha256').update(original.bytes).digest('hex'),expiresAt:new Date(Date.now()+3600_000)};
  await q.delete(stages).where(sql`${stages.expiresAt} < now()`);
  await q.insert(stages).values(values).onConflictDoUpdate({target:[stages.organizationId,stages.userId],set:values});
  return {sourceId:id,filename:values.filename,mimeType:values.mimeType,sha256:values.sha256,expiresAt:values.expiresAt};
}

export async function readProcurementOriginal(a:StaffOperationActor,id:string,tx?:StaffOperationTransaction) {
  if(!z.string().uuid().safeParse(id).success) throw new StaffOperationError(404,'Original unavailable.');
  const query=(tx??db).select().from(stages).where(and(eq(stages.id,id),eq(stages.organizationId,a.organizationId),eq(stages.userId,a.userId),gt(stages.expiresAt,new Date())));
  const [row]=await (tx?query.for('share'):query);
  if (!row || createHash('sha256').update(row.originalBytes).digest('hex')!==row.sha256) throw new StaffOperationError(409,'Original expired, replaced or unavailable.');
  return {attachmentId:id,fileName:row.filename,mimeType:row.mimeType,sha256:row.sha256,bytes:row.originalBytes};
}
