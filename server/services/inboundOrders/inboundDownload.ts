import { StaffOperationError } from '../../operations';
import type { InboundOrderService } from './InboundOrderService';
import { canonicalFileReadResolver } from '../storage/CanonicalFileReadResolver';
import { storageProviderConfigRepository } from '../../storage/storageProviderConfig.repo';

// Both the gateway link and the actual byte request must re-resolve the tenant's current file.
// Do not return the resolver output, storage credentials, or temporary URLs to the gateway.
export async function resolveInboundDownload(service:InboundOrderService, organizationId:string, inboundRecordId:string, fileId:string) {
  const detail=await service.getInboundOrder({organizationId,inboundRecordId});
  const file=detail?.files.find(f=>f.id===fileId);
  if(!file?.fileRecordId) throw new StaffOperationError(404,'Stored inbound attachment not found');
  if(file.status==='rejected'||file.metadataJson?.attachmentState==='blocked_file_type') throw new StaffOperationError(409,'Inbound attachment is not available for download');
  const original=await canonicalFileReadResolver.resolveOriginal(file.fileRecordId);
  if(original.status!=='available'||!original.providerConfigId) throw new StaffOperationError(404,'Inbound attachment file is unavailable');
  const providerConfig=await storageProviderConfigRepository.getByIdForOrganization(organizationId,original.providerConfigId);
  if(!providerConfig) throw new StaffOperationError(404,'Inbound attachment storage provider not found');
  const filename=(file.sourceFilename||'attachment').replace(/[\r\n\t\0]/g,' ').replace(/"/g,"'").slice(0,240);
  return {original,providerConfig,file,filename,link:{filename,mimeType:file.mimeType,status:file.status,href:`/api/inbound-orders/${encodeURIComponent(inboundRecordId)}/files/${encodeURIComponent(fileId)}/download`}};
}
