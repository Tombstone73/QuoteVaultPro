import { StaffOperationRegistry } from '../../operations';
import { attachmentEvidence } from '../../services/documents/attachmentEvidence';

export function attachmentFixture(deps: Parameters<typeof attachmentEvidence>[0] = {}, vision = false) {
  const registry = new StaffOperationRegistry();
  attachmentEvidence(deps).forEach(op => registry.register(op));
  return async (id: string, args: Record<string, unknown>, context: {scope:{organizationId:string;userId:string};conversationId:string;permissions:string[]}) => registry.read(id, {
    ...context.scope, organizationRole:'employee', permissions:context.permissions, documentVision: vision,
    sourceContext:{conversationId:context.conversationId,activeAttachmentIds:[String(args.attachmentId)]},
  }, args) as Promise<any>;
}
