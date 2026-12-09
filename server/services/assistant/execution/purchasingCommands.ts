import { z } from "zod";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { hasAdminOrOwnerOperationalRole } from "@shared/roleAccess";
import { organizationRoleValues } from "@shared/organizationRoleAuthority";
import { purchasingReviewSchema, type PurchasingCommandName } from "@shared/purchasingAssistantCommands";
import type { VendorDocumentInput, applyVendorDocument } from "../../purchasing/vendorDocumentService";
import type { AssistantCommandDefinition } from "./commandRegistry";
import { ExecutionPlanError, type ExecutionCommandDefinition } from "./types";

const id = z.string().trim().min(1).max(128);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
export const purchasingPlanArguments = z.object({ conversationId: id, proposalId: id, proposalFingerprint: hash, vendorId: id, purchaseOrderId: id.optional() }).strict();
type Args = z.infer<typeof purchasingPlanArguments>;
type Actor = { organizationId: string; userId: string };
const outcomeSchema = z.object({ outcome: z.enum(["associated", "created", "duplicate"]), purchaseOrderId: id, poNumber: id, documentId: id }).strict();
const previewSchema = z.object({ title: z.string(), summary: z.string().max(2000), sideEffects: z.array(z.string().max(1000)).max(30), affectedRecords: z.array(z.object({entityType:z.enum(["vendor","purchase_order"]),entityId:id,fingerprint:hash}).strict()).length(1), purchasingReview:purchasingReviewSchema }).strict();
type PurchasingInput = VendorDocumentInput & { summary:string; parameters:{label:string; value:string}[] };
type Operations = {
  load(scope: Actor, args: Args): Promise<PurchasingInput>;
  apply(input:PurchasingInput,args:Args):ReturnType<typeof applyVendorDocument>;
};
const operations: Operations = {
  async load(scope, args) {
    const owner = { organizationId:scope.organizationId,userId:scope.userId,conversationId:args.conversationId };
    const { loadVendorPurchasingProposal } = await import("../historicalPurchasingProposal");
    const { readAssistantOriginal } = await import("../../assistantImageAttachments");
    const review = await loadVendorPurchasingProposal(owner,args.proposalId,args.proposalFingerprint);
    const file = await readAssistantOriginal(owner,review.original.attachmentId);
    if (file.fileRecordId !== review.original.fileRecordId || file.fileName !== review.original.fileName || file.mimeType !== review.original.mimeType || createHash("sha256").update(file.buffer).digest("hex") !== review.original.sha256) throw stale();
    const { readVendorDocumentIdentity } = await import("../../purchasing/vendorDocumentService");
    const identity = await readVendorDocumentIdentity({organizationId:owner.organizationId,vendorId:review.vendorId,invoiceRef:review.invoiceRef,attachmentId:review.original.attachmentId,sha256:review.original.sha256});
    if (identity.status !== "new") throw stale();
    return {organizationId:scope.organizationId,userId:scope.userId,...review,original:{...review.original,bytes:file.buffer}};
  },
  async apply(input,args) {
    const {applyVendorDocument} = await import("../../purchasing/vendorDocumentService");
    const {lockVendorPurchasingProposal} = await import("../vendorPurchasingStore");
    const {validateLockedPurchasingOriginal} = await import("./purchasingLockedOriginal");
    const scope = {organizationId:input.organizationId,userId:input.userId,conversationId:args.conversationId};
    return applyVendorDocument(input,async tx => {
      const locked = await lockVendorPurchasingProposal(tx,scope,args.proposalId,args.proposalFingerprint);
      if (!isDeepStrictEqual(locked.target,input.target) || !isDeepStrictEqual(locked.reviewedMaterials,input.reviewedMaterials) || locked.separateDraftConfirmed !== input.separateDraftConfirmed || locked.vendorId !== input.vendorId || locked.invoiceRef !== input.invoiceRef || locked.documentType !== input.documentType || locked.documentDate !== input.documentDate || locked.original.attachmentId !== input.original.attachmentId || locked.original.sha256 !== input.original.sha256) throw stale();
      await validateLockedPurchasingOriginal(tx,scope,locked.original,input.original.bytes);
    });
  },
};
const allowedRoles = organizationRoleValues.filter(role => hasAdminOrOwnerOperationalRole(role));
const stale = () => new ExecutionPlanError("PLAN_STALE", "The purchasing review, matched records, or original document changed. Review the document again.");

async function reviewed(name: PurchasingCommandName, ops: Operations, actor: Actor, args: Args) {
  const input = await ops.load(actor, args);
  if (input.organizationId !== actor.organizationId || input.userId !== actor.userId || input.vendorId !== args.vendorId ||
      (input.target.kind === "existing" ? name !== "purchasing.attach_vendor_document" || input.target.purchaseOrderId !== args.purchaseOrderId
        : name !== "purchasing.create_draft_from_vendor_document" || args.purchaseOrderId !== undefined || input.target.data.vendorId !== args.vendorId)) throw stale();
  return input;
}

export function createPurchasingCommandDefinition(name: PurchasingCommandName, ops: Operations = operations): AssistantCommandDefinition {
  return { name, version:"v1", mode:"write", domain:"purchasing", risk:"high", description: name === "purchasing.attach_vendor_document" ? "Associate one reviewed original with its matching purchase order." : "Create one draft purchase order and associate its reviewed original.",
    requiredCapability:`assistant.${name}`, allowedRoles,inputSchema:purchasingPlanArguments,previewSchema,resultSchema:outcomeSchema,
    confirmationRequired:true,confirmationExpiresInMs:5*60_000,reauthenticationRequired:false,maxAffectedRecords:1,bulkAllowed:false,
    idempotencyPolicy:"server_generated_with_request_hash",recordFingerprintStrategy:"stable_field_hash",transactionPolicy:"required",partialFailurePolicy:"forbid",
    auditCategory:"assistant_vendor_purchasing",undoSupport:"none",abandonmentPolicy:"none",testOnly:false,devEnabled:true,mainEnabled:true,
    adapter:{ async execute(raw, actor) {
      const args=purchasingPlanArguments.parse(raw);
      const input = await reviewed(name,ops,{organizationId:actor.organizationId,userId:actor.actorUserId},args);
      return outcomeSchema.parse(await ops.apply(input,args));
    } },
  };
}

export function createPurchasingExecutionCommand(name: PurchasingCommandName, ops: Operations = operations): ExecutionCommandDefinition {
  const cmd = createPurchasingCommandDefinition(name,ops);
  return { name, version:cmd.version,riskLevel:cmd.risk,testOnly:false,requiredPermissions:[cmd.requiredCapability],allowedRoles,maxAffectedRecords:1,confirmationTtlMs:cmd.confirmationExpiresInMs,
    async buildPreview({scope,arguments:raw,context}) {
      const args = purchasingPlanArguments.parse(raw);
      if (context.unsavedChanges) throw new ExecutionPlanError("CONTEXT_CHANGED", "Save or discard page changes before reviewing purchasing.");
      let input: PurchasingInput;
      try { input = await reviewed(name,ops,scope,args); } catch { throw stale(); }
      const existing = input.target.kind === "existing";
      const entity = input.target.kind === "existing" ? { entityType:"purchase_order" as const,entityId:input.target.purchaseOrderId } : {entityType:"vendor" as const,entityId:input.vendorId};
      return {arguments:args,preview:previewSchema.parse({title:existing ? "Attach vendor document to purchase order" : "Create draft purchase order from vendor document",
        summary:input.summary,
        affectedRecords:[{...entity,fingerprint:args.proposalFingerprint}],sideEffects:["Retain the reviewed original document. No PO is issued, no items are received, and inventory stays unchanged."], purchasingReview:input.parameters })};
    },
    async revalidate({scope,plan}) {
      try { const args=purchasingPlanArguments.parse(plan.sanitizedArguments);
        if (args.conversationId !== plan.conversationId || plan.userId !== scope.userId || plan.organizationId !== scope.organizationId) throw stale();
        await reviewed(name,ops,scope,args); return {valid:true};
      } catch { return {valid:false,code:"PLAN_STALE",summary:stale().message}; }
    },
    async execute({scope,plan}) {
      try {
        const result = outcomeSchema.parse(await cmd.adapter.execute(plan.sanitizedArguments,{organizationId:scope.organizationId,actorUserId:scope.userId,planId:plan.id,correlationId:plan.correlationId,idempotencyKey:plan.idempotencyKey,signal:new AbortController().signal}));
        const summary = result.outcome === "duplicate" ? `Document already associated with PO ${result.poNumber}; nothing new was created.` : result.outcome === "created" ? `Draft PO ${result.poNumber} created and original document associated.` : `Original document associated with PO ${result.poNumber}.`;
        return {status:"succeeded",summary,steps:[{commandName:name,status:"succeeded",summary,domainAuditReference:result.documentId}],details:{purchasing:result}};
      } catch { const summary="No purchasing success was verified. Check the PO and its documents before retrying."; return {status:"failed",summary,steps:[{commandName:name,status:"failed",summary}]}; }
    },
  };
}
