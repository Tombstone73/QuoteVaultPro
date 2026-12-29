import { createHash } from 'node:crypto';
import type { Express } from 'express';
import { and, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { inboundEmailImportJobs as jobs, inboundOrderRecords as records, inboundOrderFiles as files, inboundEmailMailboxes } from '@shared/schema';
import { inboundEmailMailboxSettingsSchema, inboundEmailMailboxViewSchema } from '@shared/inboundEmailMailboxes';
import { hasAdminOrOwnerOperationalRole } from '@shared/roleAccess';
import { db } from '../../db';
import { defineStaffRead, defineStaffProtected, staffOperationsFor, StaffOperationError, type StaffOperationActor, type StaffOperationTransaction } from '../../operations';
import { InboundEmailImportRepository } from '../../storage/inboundEmailImport.repo';
import { isInboundImportRecoveryEnabled } from '../../storage/inboundEmailImport.repo';
import type { inboundOrderService, InboundOrderDetail } from './InboundOrderService';
import type { inboundOrderParsingService } from './InboundOrderParsingService';
import type { inboundEmailIntakeSettingsService } from '../inboundEmailIntakeSettingsService';
import type { inboundEmailMailboxSettingsService } from '../inboundEmailMailboxSettingsService';
import { fingerprintInboundEmailEvidence } from './inboundEmailEvidenceFingerprint';
import { inboundOrderListQuerySchema, manualInboundOrderCreateSchema, inboundOrderStatusUpdateSchema, normalizeInboundOrderStatusForStorage, inboundOrderManualDraftSchema } from '@shared/inboundOrdersApi';
import { inboundIsPending } from '@shared/inboundAccountability';
import { InboundOrderService, isUnsafeForArtworkClassification, getIgnoreRuleRequestsForAction, inboundEmailRuleKindsConflict, normalizeInboundEmailIgnoreRuleValue } from './InboundOrderService';
import { inboundAttachmentClassificationValues } from '@shared/inboundAttachmentClassification';
import { InboundEmailProcessingRepository } from '../../storage/inboundEmailProcessing.repo';
import { InboundOrdersRepository } from '../../storage/inboundOrders.repo';
import { gmailAcknowledgementRollout, isGmailAcknowledgementEnabled } from './inboundGmailAcknowledgementPolicy';
import { InboundGmailAcknowledgementRepository } from '../../storage/inboundGmailAcknowledgement.repo';
import { OrdersRepository } from '../../storage/orders.repo';
import { registerInboundRuleOperations } from './inboundRuleStaffOperations';
import { inboundArchiveResolutionService } from './InboundArchiveResolutionService';
import { resolveInboundDownload } from './inboundDownload';
import type { InboundEmailIngestionService } from '../inboundEmailIngestionService';
import { stageStaffMailboxDiscovery,inboundGmailDiscoveryOptions,InboundEmailIngestionError } from '../inboundEmailIngestionService';
import { afterOperationalCommit } from '../operationalDependencyEvents';
import { archiveEvidenceIdentity, isQuarantinedArchive } from './inboundArchiveResolution';
import { readCurrentDocumentOriginal } from '../purchasing/currentDocumentOriginal';
import { inboundGmailAcknowledgements as ackJobs, type InboundOrderParseAttempt, inboundOrderWarnings, inboundOrderDecisionFlags } from '@shared/schema';
import { eligibleForAutomaticInboundDraft } from '@shared/inboundEmailProcessing';
import { InboundEmailMailboxSettingsService } from '../inboundEmailMailboxSettingsService';
import { boundedStaffDocument } from '../../operations/boundedStaffDocument';
import { inboundOrderReviewedLineItemSchema, inboundOrderIgnoreActionSchema } from '@shared/inboundOrdersApi';
import { inboundAttachmentClassificationRuleMatchTypeSchema } from '@shared/schema';
import { staffBatchReceipt } from '../../operations/staffBatchReceipt';

const prefix = '/api/inbound-orders';
// The HTTP adapter returns the writer's full detail. The serialized GO receipt must not contain it.
const ignoreDetails = new WeakMap<object, Awaited<ReturnType<InboundOrderService['applyIgnoreAction']>>>();
export function takeInboundIgnoreDetail(receipt: unknown) {
  const detail = receipt && typeof receipt === 'object' ? ignoreDetails.get(receipt) : undefined;
  if (!detail) throw new Error('Missing inbound ignore result');
  ignoreDetails.delete(receipt as object);
  return detail;
}
const empty = z.object({}).strict();
const record = z.object({inboundRecordId:z.string().trim().min(1).max(160)}).strict();
const onTransaction=(tx:StaffOperationTransaction)=>new InboundOrderService(new InboundOrdersRepository(tx as unknown as typeof db), new OrdersRepository(tx));
const revision=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
async function recordedEvidence(org:string,id:string,tx?:StaffOperationTransaction){
  if(tx)await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`inbound-evidence:${org}`}))`);
  const query=(tx??db).select().from(records).where(and(eq(records.organizationId,org),eq(records.id,id))).limit(1);
  const [row]=tx?await query.for('update'):await query;
  if(!row)throw new StaffOperationError(404,'Inbound record not found');
  const attachments=await (tx??db).select().from(files).where(and(eq(files.organizationId,org),eq(files.inboundRecordId,id))).orderBy(files.id);
  return {row,attachments,fingerprint:fingerprintInboundEmailEvidence(row,attachments)};
}
export const inboundStaffSearch = z.object({search:z.string().trim().max(255).optional(), limit:z.coerce.number().int().min(1).max(50).default(20)}).strict();
export const inboundContactSearch = inboundStaffSearch.extend({customerId:z.string().trim().min(1).optional()});
const optionalText=(length:number)=>z.string().trim().max(length).nullable().optional();
function publicDiagnostics(value:unknown):unknown {
  if(Array.isArray(value))return value.map(publicDiagnostics);
  if(!value||typeof value!=='object')return value;
  return Object.fromEntries(Object.entries(value).filter(([key])=>!/(auth|token|secret|credential|password)/i.test(key)).map(([k,v])=>[k,publicDiagnostics(v)]));
}
export const inboundCustomerCreateFields=z.object({companyName:z.string().trim().min(1).max(255),customerEmail:z.string().trim().email().nullable().optional(),customerPhone:optionalText(80),contactFirstName:optionalText(120),contactLastName:optionalText(120),contactEmail:z.string().trim().email().nullable().optional(),contactPhone:optionalText(80),staffNote:optionalText(2000)});

async function importReview(org: string, id: string, tx?: StaffOperationTransaction) {
  // Take locks in the importer's order; prevent a claim or evidence change between re-preview and write.
  if (tx) await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`inbound-evidence:${org}`}))`);
  const query = (tx ?? db).select().from(jobs).where(and(eq(jobs.organizationId, org), eq(jobs.id,id))).limit(1);
  const [job] = tx ? await query.for('update') : await query;
  if (!job) throw new StaffOperationError(404, 'Import job not found');
  if (!['failed','needs_attention'].includes(job.status)) throw new StaffOperationError(409,'Import is not actionable');
  let fingerprint: string | null = null;
  if (job.inboundRecordId) {
    const [row] = await (tx ?? db).select().from(records).where(and(eq(records.organizationId,org),eq(records.id,job.inboundRecordId)));
    if (!row || ['ignored','terminal'].includes(row.status)) throw new StaffOperationError(409,'Review the linked record before retrying');
    fingerprint = fingerprintInboundEmailEvidence(row, await (tx ?? db).select().from(files).where(and(eq(files.organizationId,org),eq(files.inboundRecordId,row.id))));
  }
  const details = {jobId:id, workKind:job.workKind, status:job.status, mailboxId:job.mailboxId, account:job.providerAccount,
    messageId:job.providerMessageId, inboundRecordId:job.inboundRecordId, attempts:job.attempts, errorCode:job.errorCode, evidenceFingerprint:fingerprint};
  return {summary:'Queue one bounded import retry', details, revision:createHash('sha256').update(JSON.stringify([details,job.updatedAt,job.discoveryJson])).digest('hex')};
}

export function registerInboundStaffOperations(app:Express, deps:{service:typeof inboundOrderService; parsing:typeof inboundOrderParsingService;
  imports:InboundEmailImportRepository; ingestion:InboundEmailIngestionService; acknowledgements:InboundGmailAcknowledgementRepository; repository:InboundOrdersRepository; processing:InboundEmailProcessingRepository;settings:typeof inboundEmailIntakeSettingsService; mailboxes:typeof inboundEmailMailboxSettingsService}) {
  const registry=staffOperationsFor(app);
  const pullInput=z.object({limit:z.coerce.number().int().min(1).max(100).default(50)}).strict();
  const pullMailboxes=async(org:string,tx?:StaffOperationTransaction)=>{
    const guard=await deps.settings.getPullGuard(org);if(!guard.allowed)throw new StaffOperationError(409,guard.message);
    if(tx)await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`inbound-evidence:${org}`}))`);
    const query=(tx??db).select().from(inboundEmailMailboxes).where(and(eq(inboundEmailMailboxes.organizationId,org),eq(inboundEmailMailboxes.enabled,true))).orderBy(inboundEmailMailboxes.id);
    const rows=tx?await query.for('update'):await query;if(!rows.length)throw new InboundEmailIngestionError('INBOUND_EMAIL_MAILBOX_NOT_CONFIGURED','No enabled inbound mailbox is configured for this organization.',409);return rows;
  };
  registry.register(defineStaffProtected({id:'inbound.pull_latest',version:'2',available:()=>true,authorize:()=>{},description:'Submit bounded mailbox pulls with durable discovery, message imports and mailbox status.',transports:[{method:'POST',path:prefix+'/email/pull-latest'}],input:pullInput,effects:['Process the reviewed mailboxes after commit and publish mailbox pull results once'],
    preview:async(a,i,tx)=>{const mailboxes=(await pullMailboxes(a.organizationId,tx)).map(m=>({id:m.id,address:m.emailAddress,options:inboundGmailDiscoveryOptions(m,Math.max(1,Math.min(100,Number(m.settingsJson?.maxMessages??i.limit))))}));const details={mailboxes};return {summary:'Pull latest inbound mail',details,revision:revision(details)};},
    execute:async(a,i,tx)=>{const repo=new InboundEmailImportRepository(tx as unknown as typeof db),mailboxes=await pullMailboxes(a.organizationId,tx),submissionIds:string[]=[];
      for(const m of mailboxes){const id=await stageStaffMailboxDiscovery(repo,m,a.userId,i.limit);if(!id)throw new StaffOperationError(409,'Discovery could not be submitted');submissionIds.push(id);}
      afterOperationalCommit(async()=>{for(const id of submissionIds)await deps.ingestion.processStaffPull(a.organizationId,id);});return {submissionIds};}}));
  registerInboundRuleOperations(app,tx=>tx?onTransaction(tx):deps.service);
  // The inbox routes require internal tenant membership, not mailbox-administration or AI grants.
  const policy={available:()=>true, authorize:()=>{},authorizeReceipt:async(a:StaffOperationActor,i:Record<string,unknown>,tx?:StaffOperationTransaction)=>{
    if(typeof i.inboundRecordId==='string'){
      const [row]=await (tx??db).select({id:records.id}).from(records).where(and(eq(records.organizationId,a.organizationId),eq(records.id,i.inboundRecordId)));
      if(!row)throw new StaffOperationError(404,'Receipt unavailable');
    } else if(typeof i.mailboxId==='string'){
      const [row]=await (tx??db).select({id:inboundEmailMailboxes.id}).from(inboundEmailMailboxes).where(and(eq(inboundEmailMailboxes.organizationId,a.organizationId),eq(inboundEmailMailboxes.id,i.mailboxId)));
      if(!row)throw new StaffOperationError(404,'Receipt unavailable');
    }
  }};
  function read<S extends z.AnyZodObject>(id:string, path:string, description:string, input:S, run:(org:string,input:z.output<S>,transport?:'mcp')=>Promise<unknown>, mcpRead?:true | {project(data:unknown):unknown}) {
    registry.register(defineStaffRead({...policy,id:`inbound.${id}`,description,input,mcpRead,transports:[{method:'GET',path:prefix+path}],read:(a,i,transport)=>run(a.organizationId,i,transport)}));
  }
  read('imports','/email-imports','List recorded import jobs without reconciling or fetching mail.',z.object({history:z.boolean().default(false)}).strict(),async (org, i) => {
    const rows = await deps.imports.listRecorded(org, i.history);
    // The detailed read is capped. Only pay for an aggregate when the open page fills.
    const full = rows.filter(row => !['complete', 'skipped'].includes(row.status)).length >= 100;
    return { enabled: isInboundImportRecoveryEnabled(org), jobs: rows, ...(full ? { counts: await deps.imports.countOpen(org) } : {}) };
  });
  read('download','/:id/files/:fileId/download','Get the authenticated browser download link for an existing inbound file. The server checks current access again before serving bytes.',record.extend({fileId:z.string().trim().min(1).max(160)}),async(org,i)=>(await resolveInboundDownload(deps.service,org,i.inboundRecordId,i.fileId)).link);
  read('email_settings','/email-settings','Read tenant inbound intake preferences.',empty,org=>deps.settings.getSettings(org));
  read('mailboxes','/email/mailboxes','List redacted mailbox preferences and pull status.',empty,async org=>({mailboxes:(await deps.mailboxes.listMailboxes(org)).map(m=>inboundEmailMailboxViewSchema.parse(m))}));
  read('ignore_rules','/email/ignore-rules','List sender ignore rules.',empty,org=>deps.service.listEmailIgnoreRules({organizationId:org}));
  read('trust_rules','/email/trust-rules','List sender trust rules.',empty,org=>deps.service.listEmailTrustRules({organizationId:org}));
  read('customer_search','/customer-search','Find customers for an inbound record.',inboundStaffSearch,(organizationId,i)=>deps.service.searchCustomers({organizationId,...i}),true);
  read('contact_search','/contact-search','Find contacts for an inbound record.',inboundContactSearch,(organizationId,i)=>deps.service.searchCustomerContacts({organizationId,...i,customerId:i.customerId??null,search:i.search??null}));
  read('product_search','/product-search','Find active products for inbound matching.',inboundStaffSearch,(organizationId,i)=>deps.service.searchProducts({organizationId,...i}),true);
  const attempt=(p:InboundOrderParseAttempt)=>({id:p.id,status:p.status,confidence:p.confidence,createdAt:p.createdAt,warningCount:p.warnings.length,errorCount:p.errors.length});
  read('parse_attempts','/:id/parse-attempts','List stored parsing attempts without starting a parse.',record,async(organizationId,i)=>(await deps.parsing.listParseAttempts({organizationId,...i})).map(attempt),true);
  read('draft_preview','/:id/draft-preview','Read the stored parsed draft without processing evidence.',record,async(organizationId,i)=>{const p=await deps.parsing.getDraftPreview({organizationId,...i});return {draft:p.draft,latestAttempt:p.latestAttempt?attempt(p.latestAttempt):null};});
  const toggle=z.boolean().optional();
  const filters=inboundOrderListQuerySchema.extend({hasWarnings:toggle,hasDecisionFlags:toggle,converted:toggle}).strict();
  const summary=(r:Awaited<ReturnType<typeof deps.service.listRecords>>['records'][number])=>({id:r.id,status:r.status,sourceType:r.sourceType,receivedAt:r.receivedAt,externalReference:r.externalReference,reviewOutcome:r.reviewOutcome,reviewRequiredReason:r.reviewRequiredReason,senderTrustStatus:r.senderTrustStatus,attachmentDownloadPolicy:r.attachmentDownloadPolicy});
  read('list','','List recorded inbox state, without initializing evidence or starting processing.',filters,async(organizationId,filters)=>{
    const result=await deps.service.listInboundOrders({organizationId,filters});
    return {records:result.records.map(summary),summary:result.summary,limit:filters.limit,offset:filters.offset};
  },true);
  read('inspect','/:id','Inspect recorded review state and attachment metadata; never fetch protected file contents.',record,async(organizationId,i)=>{
    const d=await deps.service.getInboundOrder({organizationId,...i});
    if(!d) throw new StaffOperationError(404,'Inbound order not found');
    return {record:summary(d.record),evidenceFingerprint:d.record.sourceType==='email'?fingerprintInboundEmailEvidence(d.record,d.files):null,linkedOrder:d.linkedOrder,linkedQuote:d.linkedQuote,quoteActivity:d.quoteActivity,
      files:d.files.map(f=>({id:f.id,filename:f.sourceFilename,mimeType:f.mimeType,sizeBytes:f.sizeBytes,role:f.role,status:f.status,stored:Boolean(f.fileRecordId)})),
      warnings:d.warnings.map(w=>({id:w.id,severity:w.severity,status:w.status,message:w.message})),decisionFlags:d.decisionFlags.map(f=>({id:f.id,status:f.status}))};
  }, { project(data) {
    const detail = data as {
      record: ReturnType<typeof summary>;
      linkedOrder: InboundOrderDetail['linkedOrder'];
      linkedQuote: InboundOrderDetail['linkedQuote'];
      quoteActivity: InboundOrderDetail['quoteActivity'];
      files: unknown[];
      warnings: { id: string; severity: string; status: string }[];
      decisionFlags: unknown[];
    };
    const { id, status, sourceType, receivedAt, externalReference, reviewOutcome, senderTrustStatus, attachmentDownloadPolicy } = detail.record;
    const order = detail.linkedOrder;
    const quote = detail.linkedQuote;
    return {
      record: { id, status, sourceType, receivedAt, externalReference, reviewOutcome, senderTrustStatus, attachmentDownloadPolicy },
      linkedOrder: order ? { id: order.id, orderNumber: order.orderNumber, prepressLineItemId: order.prepressLineItemId } : null,
      linkedQuote: quote ? { id: quote.id, quoteNumber: quote.quoteNumber, status: quote.status } : null,
      quoteSyncStatus: detail.quoteActivity.syncStatus,
      fileCount: detail.files.length,
      files: detail.files.slice(0, 40),
      warningCount: detail.warnings.length,
      warnings: detail.warnings.slice(0, 40).map(({ id, severity, status }) => ({ id, severity, status })),
      decisionFlagCount: detail.decisionFlags.length,
      decisionFlags: detail.decisionFlags.slice(0, 40),
    };
  } });
  read('order_search','/order-search','Find active orders for an inbound attachment.',z.object({search:z.string().max(255).optional()}).strict(),
    (organizationId,i,transport)=>deps.service.searchActiveOrdersForInboundAttachment({organizationId,search:i.search??null,limit:20,businessFieldsOnly:transport==='mcp'}),
    { project(data) {
      const rows = data as Awaited<ReturnType<OrdersRepository['searchActiveOrdersForInboundAttachment']>>;
      return rows.map(({ id, orderNumber, label, poNumber, status }) => ({ id, orderNumber, label, poNumber, status }));
    } });
  const savedLine=record.extend({snapshotId:z.string().min(1).max(160),lineIndex:z.number().int().min(0).max(249)});
  const loadLine=async(org:string,i:z.infer<typeof savedLine>)=>{
    const draft=await deps.service.getRecordedReviewDraft(org,i.inboundRecordId);
    if(!draft||draft.snapshotId!==i.snapshotId)throw new StaffOperationError(409,'Select the current saved draft');
    const line=draft.reviewedLineItemsJson[i.lineIndex];if(!line)throw new StaffOperationError(404,'Line not found');return line;
  };
  const linePricing=savedLine.partial().extend({lineItem:boundedStaffDocument(inboundOrderReviewedLineItemSchema.strict()).optional()}).refine(i=>i.lineItem?Object.keys(i).length===1:savedLine.safeParse(i).success,'Supply edited lineItem or an exact saved line, not both');
  registry.register(defineStaffRead({...policy,id:'inbound.line_pricing',description:'Price the supplied unsaved line edits or a selected saved draft line. Does not save a price or revision.',transports:[{method:'POST',path:prefix+'/review-line-pricing'}],input:linePricing,read:async(a,i)=>deps.service.priceReviewLine({organizationId:a.organizationId,lineItem:i.lineItem??await loadLine(a.organizationId,savedLine.parse(i))})}));
  registry.register(defineStaffRead({...policy,id:'inbound.product_options',description:'Inspect native options for a product, optionally using the selected saved line for suggestions.',transports:[{method:'POST',path:prefix+'/product-options/:productId'}],input:z.object({productId:z.string().min(1).max(160),line:savedLine.optional()}).strict(),read:async(a,i)=>deps.service.getProductOptionsForReview({organizationId:a.organizationId,productId:i.productId,lineItem:i.line?await loadLine(a.organizationId,i.line):null})}));
  registry.register(defineStaffProtected({...policy,id:'inbound.create_customer',version:'1',description:'Create and match an inbound customer, including its optional primary contact.',transports:[{method:'POST',path:prefix+'/:id/create-customer'}],input:inboundCustomerCreateFields.extend(record.shape).strict(),effects:['Create the customer and optional primary contact, match the submission and write staff history'],
    preview:async(a,i,tx)=>{const {row,fingerprint}=await recordedEvidence(a.organizationId,i.inboundRecordId,tx);if(row.createdQuoteId||row.createdOrderId)throw new StaffOperationError(409,'Converted inbound record');
      const matches=await (tx?onTransaction(tx):deps.service).searchCustomers({organizationId:a.organizationId,search:i.companyName,limit:10});if(matches.some(c=>c.companyName.trim().toLowerCase()===i.companyName.toLowerCase()))throw new StaffOperationError(409,'Match the existing customer instead');
      const details={...i,oldCustomerId:row.matchedCustomerId,oldContactId:row.matchedContactId};return {summary:`Create and match ${i.companyName}`,details,revision:revision([details,row.updatedAt,fingerprint])};},
    execute:async(a,i,tx)=>{const d=await onTransaction(tx).createCustomerForInbound({...i,organizationId:a.organizationId,actorUserId:a.userId});return {id:d.record.id,customerId:d.record.matchedCustomerId};}}));
  registry.register(defineStaffProtected({...policy,id:'inbound.match_customer',version:'1',description:'Match a tenant customer, contact, or both to an inbound submission.',transports:[{method:'POST',path:prefix+'/:id/match-customer'}],input:record.extend({customerId:z.string().min(1).max(160).optional(),contactId:z.string().min(1).max(160).optional(),staffNote:optionalText(2000)}).refine(i=>!!(i.customerId||i.contactId)),effects:['Update inbound customer/contact matches and staff history'],
    preview:async(a,i,tx)=>{const {row,fingerprint}=await recordedEvidence(a.organizationId,i.inboundRecordId,tx);if(row.createdQuoteId||row.createdOrderId)throw new StaffOperationError(409,'Converted inbound record');
      const repo=new InboundOrdersRepository(tx as unknown as typeof db|undefined),customer=i.customerId?await repo.getCustomer(a.organizationId,i.customerId):null;
      const contact=i.contactId?(i.customerId?await repo.getContactForCustomer(a.organizationId,i.customerId,i.contactId):await repo.getContact(a.organizationId,i.contactId)):null;
      if(i.customerId&&!customer||i.contactId&&!contact)throw new StaffOperationError(404,'Customer or contact not found in the selected scope');
      const details={...i,oldCustomerId:row.matchedCustomerId,oldContactId:row.matchedContactId,company:customer?.companyName??null,contact:contact?`${contact.firstName} ${contact.lastName}`:null,email:contact?.email??null};return {summary:'Update inbound customer match',details,revision:revision([details,row.updatedAt,fingerprint])};},
    execute:async(a,i,tx)=>{const d=await onTransaction(tx).matchCustomer({...i,organizationId:a.organizationId,actorUserId:a.userId});return {id:d.record.id,customerId:d.record.matchedCustomerId,contactId:d.record.matchedContactId};}}));
  read('quote_draft_preview','/:id/quote-draft-preview','Preview the stored review for quote conversion without initializing evidence.',record,(organizationId,i)=>deps.service.getQuoteDraftPreview({organizationId,...i},false));
  read('review_draft','/:id/review-draft','Inspect the saved staff revision without creating or repairing a draft.',record,async(org,i)=>{
    const draft=await deps.service.getRecordedReviewDraft(org,i.inboundRecordId);
    return draft;
  });
  read('processing','/:id/processing','Inspect the processing job for this exact evidence without enqueueing a worker.',record,async(org,i)=>{const {fingerprint}=await deps.repository.readEvidenceState(org,i.inboundRecordId);return deps.processing.view(org,i.inboundRecordId,fingerprint);});
  registry.register(defineStaffRead({...policy,id:'inbound.inspect_archive',description:'Inspect the bounded manifest of a stored quarantined ZIP at its reviewed evidence fingerprint. Does not extract, persist or trust files.',transports:[{method:'POST',path:prefix+'/:id/archives/:archiveFileId/inspect'}],input:z.object({inboundRecordId:z.string().uuid(),archiveFileId:z.string().uuid(),expectedEvidenceFingerprint:z.string().min(1).max(100)}).strict(),read:(a,i)=>inboundArchiveResolutionService.inspectArchive({...i,organizationId:a.organizationId})}));
  registry.register(defineStaffProtected({...policy,id:'inbound.resolve_archive',version:'1',description:'Record reviewed evidence from the current quarantined archive. Does not approve artwork or create an Order.',transports:[{method:'POST',path:prefix+'/:id/archives/:archiveFileId/resolve'}],
    input:z.object({inboundRecordId:z.string().uuid(),archiveFileId:z.string().uuid(),expectedEvidenceFingerprint:z.string().min(1).max(100),fileIds:z.array(z.string().uuid()).min(1).max(100).refine(ids=>new Set(ids).size===ids.length),contentsReviewed:z.literal(true)}).strict(),
    effects:['Record the reviewed archive membership and staff event','Complete eligible import attention only when all missing evidence is accounted for; keep the source ZIP quarantined'],
    preview:async(a,i,tx)=>{
      const {row,attachments,fingerprint}=await recordedEvidence(a.organizationId,i.inboundRecordId,tx),archive=attachments.find(f=>f.id===i.archiveFileId);
      if(!archive?.fileRecordId||!isQuarantinedArchive(archive)||row.createdOrderId||row.createdQuoteId||fingerprint!==i.expectedEvidenceFingerprint)throw new StaffOperationError(409,'Review the current stored archive before conversion');
      const identity=archiveEvidenceIdentity(archive),selected=i.fileIds.map(id=>attachments.find(f=>f.id===id));
      if(selected.some(f=>!f?.fileRecordId||f.status!=='available'||f.metadataJson?.extractedFromArchiveFileId!==archive.id||f.metadataJson?.extractedFromArchiveIdentity!==identity))throw new StaffOperationError(409,'Files must be available and belong to the reviewed archive');
      const details={recordId:row.id,archiveId:archive.id,archive:archive.sourceFilename,identity,fingerprint,files:selected.map(f=>({id:f!.id,filename:f!.sourceFilename,identity:archiveEvidenceIdentity(f!)}))};return {summary:'Account for the reviewed ZIP contents',details,revision:revision([details,attachments.map(f=>[f.id,f.updatedAt]),row.updatedAt])};
    },execute:async(a,i,tx)=>{const r=await inboundArchiveResolutionService.resolveArchive({...i,organizationId:a.organizationId,actorUserId:a.userId},tx);return {archiveFileId:r.archive.id,evidenceFingerprint:r.evidenceFingerprint,remainingUnresolvedFileIds:r.remainingUnresolvedFileIds};}}));
  registry.register(defineStaffProtected({...policy,id:'inbound.retry_processing',version:'1',description:'Queue a bounded preparation retry for a failed job; do not replace an existing draft.',input:record,transports:[{method:'POST',path:prefix+'/:id/processing/retry'}],effects:['Reset the failed processing job for its current evidence and log a retry','The worker may subsequently prepare a draft; no Order is approved'],
    preview:async(a,i,tx)=>{const {row,fingerprint}=await recordedEvidence(a.organizationId,i.inboundRecordId,tx),svc=tx?onTransaction(tx):deps.service;
      const {job}=await new InboundEmailProcessingRepository(tx as unknown as typeof db|undefined).view(a.organizationId,row.id,fingerprint);
      if(!job?.canRetry||!eligibleForAutomaticInboundDraft(row)||await svc.getRecordedReviewDraft(a.organizationId,row.id))throw new StaffOperationError(409,'No failed job eligible for a non-destructive retry');
      const details={jobId:job.id,recordId:row.id,fingerprint,attempts:job.attempts,error:job.errorCode};return {summary:'Queue failed draft preparation',details,revision:revision([details,job.nextAttemptAt,row.updatedAt])};
    },execute:async(a,i,tx)=>{await new InboundOrdersRepository(tx as unknown as typeof db).retryEmailProcessing(a.organizationId,i.inboundRecordId,a.userId);return {queued:true};}}));
  registry.register(defineStaffProtected({...policy,id:'inbound.reopen_draft',version:'1',description:'Reopen the current saved review draft, preserving line edits and artwork assignments.',input:record.extend({expectedSnapshotId:z.string().min(1).max(160)}),transports:[{method:'POST',path:prefix+'/:id/review-draft/reopen'}],effects:['Create a new editable revision from the reviewed snapshot and log the change'],
    preview:async(a,i,tx)=>{const {row,fingerprint}=await recordedEvidence(a.organizationId,i.inboundRecordId,tx),draft=await (tx?onTransaction(tx):deps.service).getRecordedReviewDraft(a.organizationId,row.id);
      if(!draft||draft.snapshotId!==i.expectedSnapshotId||row.createdOrderId||row.createdQuoteId)throw new StaffOperationError(409,'The draft has moved or is already linked');
      const details={recordId:row.id,snapshotId:draft.snapshotId,from:draft.status,to:'draft',version:draft.snapshotVersion,fingerprint};return {summary:'Reopen the saved inbound review revision',details,revision:revision([details,row.updatedAt,draft.latestParseAttemptId])};
    },execute:async(a,i,tx)=>{const d=await onTransaction(tx).reopenReviewDraft({...i,organizationId:a.organizationId,actorUserId:a.userId});return {id:d.snapshotId,status:d.status};}}));
  registry.register(defineStaffProtected({...policy,id:'inbound.resolve_warning',version:'1',description:'Resolve or ignore a specific warning on the reviewed inbound record.',input:record.extend({warningId:z.string().min(1).max(160),status:z.enum(['resolved','ignored']),resolutionNote:z.string().trim().max(2000).optional()}),transports:[{method:'POST',path:prefix+'/:id/warnings/:warningId/resolve'}],effects:['Record the warning disposition, staff note and audit event'],
    preview:async(a,i,tx)=>{const {row,fingerprint}=await recordedEvidence(a.organizationId,i.inboundRecordId,tx);
      const [w]=await (tx??db).select().from(inboundOrderWarnings).where(and(eq(inboundOrderWarnings.organizationId,a.organizationId),eq(inboundOrderWarnings.inboundRecordId,row.id),eq(inboundOrderWarnings.id,i.warningId)));
      if(!w)throw new StaffOperationError(404,'Warning not found');const details={recordId:row.id,warningId:w.id,message:w.message,severity:w.severity,from:w.status,to:i.status,note:i.resolutionNote??null};return {summary:'Resolve inbound warning',details,revision:revision([details,w,fingerprint])};},
    execute:async(a,i,tx)=>{await onTransaction(tx).resolveWarning({...i,organizationId:a.organizationId,actorUserId:a.userId});return {id:i.warningId,status:i.status};}}));
  registry.register(defineStaffProtected({...policy,id:'inbound.resolve_flag',version:'1',description:'Resolve a specific decision flag with a staff note; custom structured decision values are not supported.',input:record.extend({flagId:z.string().min(1).max(160),status:z.enum(['accepted','overridden','dismissed']),decisionNote:z.string().trim().max(2000).optional()}),transports:[{method:'POST',path:prefix+'/:id/decision-flags/:flagId/resolve'}],effects:['Record the decision status and note with an empty structured value, and log the staff event'],
    preview:async(a,i,tx)=>{const {row,fingerprint}=await recordedEvidence(a.organizationId,i.inboundRecordId,tx);
      const [f]=await (tx??db).select().from(inboundOrderDecisionFlags).where(and(eq(inboundOrderDecisionFlags.organizationId,a.organizationId),eq(inboundOrderDecisionFlags.inboundRecordId,row.id),eq(inboundOrderDecisionFlags.id,i.flagId)));
      if(!f)throw new StaffOperationError(404,'Decision flag not found');if(Object.keys(f.decisionValueJson??{}).length)throw new StaffOperationError(409,'Use the native editor for structured decision values');
      const details={recordId:row.id,flagId:f.id,from:f.status,to:i.status,note:i.decisionNote??null};return {summary:'Resolve inbound decision flag',details,revision:revision([details,f,fingerprint])};},
    execute:async(a,i,tx)=>{await onTransaction(tx).resolveDecisionFlag({...i,organizationId:a.organizationId,actorUserId:a.userId});return {id:i.flagId,status:i.status};}}));
  read('acknowledgement_overview','/gmail-acknowledgements/overview','Inspect local Gmail acknowledgement rollout and mailbox counts.',empty,async org=>({rollout:gmailAcknowledgementRollout(org),mailboxes:await deps.acknowledgements.mailboxSummaries(org)}));
  read('acknowledgements','/gmail-acknowledgements','Inspect recorded acknowledgement jobs without connecting to Gmail.',z.object({history:z.boolean().default(false)}).strict(),async(org,i)=>{
    const summaries=await deps.acknowledgements.mailboxSummaries(org);
    const counts=summaries.reduce((total,item)=>({pending:total.pending+item.pendingCount,failed:total.failed+item.failedCount}),{pending:0,failed:0});
    return {enabled:isGmailAcknowledgementEnabled(org),rollout:gmailAcknowledgementRollout(org),counts,jobs:i.history?await deps.acknowledgements.list(org,true):await deps.acknowledgements.list(org)};
  });
  registry.register(defineStaffProtected({...policy,id:'inbound.retry_acknowledgement',version:'1',description:'Queue a failed Gmail acknowledgement for the previously linked Order.',
    transports:[{method:'POST',path:prefix+'/gmail-acknowledgements/:jobId/retry'}],input:z.object({jobId:z.string().min(1).max(160)}).strict(),effects:['Restart the local acknowledgement job and record its staff event','The worker may later update the frozen Gmail messages; the committed Order is unchanged'],
    preview:async(a,i,tx)=>{
      const query=(tx??db).select().from(ackJobs).where(and(eq(ackJobs.organizationId,a.organizationId),eq(ackJobs.id,i.jobId))).limit(1);
      const [job]=tx?await query.for('update'):await query;
      if(!job)throw new StaffOperationError(404,'Acknowledgement not found');
      if(!['failed','reconnect_required','needs_attention'].includes(job.status)||['LEGACY_SOURCE_MANIFEST_UNTRACKED','AMBIGUOUS_SOURCE_ACCOUNT'].includes(job.errorCode??''))throw new StaffOperationError(409,'This acknowledgement cannot be retried');
      const details={jobId:job.id,orderId:job.orderId,inboundRecordId:job.inboundRecordId,mailboxId:job.mailboxId,account:job.providerAccount,status:job.status,evidenceFingerprint:job.evidenceFingerprint,messageIds:job.messageIds,attempts:job.attempts,errorCode:job.errorCode};
      return {summary:`Queue Gmail acknowledgement for ${job.providerAccount}`,details,revision:revision([details,job.updatedAt])};
    },authorizeReceipt:async(a,i,tx)=>{const [row]=await (tx??db).select({id:ackJobs.id}).from(ackJobs).where(and(eq(ackJobs.organizationId,a.organizationId),eq(ackJobs.id,i.jobId)));if(!row)throw new StaffOperationError(404,'Receipt unavailable');},execute:async(a,i,tx)=>{await new InboundGmailAcknowledgementRepository(tx as unknown as typeof db).retry(a.organizationId,i.jobId,a.userId);return {queued:true};}}));
  registry.register(defineStaffProtected({...policy,id:'inbound.create_manual',description:'Create a manual internal intake for staff review, not an Order.',version:'1',effects:['Create a needs-review inbound record and its staff event'],
    transports:[{method:'POST',path:prefix+'/manual'}],input:manualInboundOrderCreateSchema.strict(),preview:async(_a,input)=>({summary:'Create manual inbound intake',revision:'manual-intake-v1',details:{...input,status:'needs_review'}}),
    execute:async(a,input,tx)=>{const result=await onTransaction(tx).createManualInboundOrder({organizationId:a.organizationId,actorUserId:a.userId,...input});return {recordId:result.record.id,eventId:result.event.id};}}));
  for (const action of ['mark-reviewed','needs-clarification','reject','reopen'] as const) {
    registry.register(defineStaffProtected({...policy,id:`inbound.${action.replace(/-/g,'_')}`,version:'1',description:`Apply the ${action} inbox disposition to the reviewed evidence.`,
      input:record.extend({note:z.string().trim().min(1).max(2000).optional(),expectedEvidenceFingerprint:z.string().trim().min(1).max(100).optional()}),
      transports:[{method:'POST',path:`${prefix}/:id/${action}`}],effects:['Change review disposition and record staff event; preserve source files and existing links','Synchronize linked evidence and import disposition as applicable'],
      preview:async(a,i,tx)=>{
        const state=await recordedEvidence(a.organizationId,i.inboundRecordId,tx),{row:r,attachments}=state;
        const fingerprint=r.sourceType==='email'?state.fingerprint:null;
        if(fingerprint && (fingerprint!==r.normalizedPayloadJson?.evidenceFingerprint || i.expectedEvidenceFingerprint!==fingerprint))throw new StaffOperationError(409,'Review the current evidence fingerprint first');
        const patch=deps.service.getReviewActionPatch(r,action,i.note??null,a.userId);
        const details={recordId:r.id,reference:r.externalReference,from:r.status,to:patch.status,outcome:patch.reviewOutcome,note:i.note??null,fingerprint,
          attachments:attachments.map(f=>({id:f.id,filename:f.sourceFilename,available:Boolean(f.fileRecordId)}))};
        return {summary:`${action}: ${r.externalReference??r.id}`,details,revision:revision([details,r.updatedAt,r.normalizedPayloadJson,r.createdQuoteId,r.createdOrderId])};
      },execute:async(a,i,tx)=>{const d=await onTransaction(tx).applyReviewAction({organizationId:a.organizationId,actorUserId:a.userId,action,...i});return {id:d.record.id,status:d.record.status};}}));
  }
  const classifications=z.enum(inboundAttachmentClassificationValues);
  registry.register(defineStaffProtected({...policy,id:'inbound.prepare_manual_draft',description:'Start a manual draft or confirm the exact current source evidence without replacing existing edits.',version:'1',transports:[{method:'POST',path:prefix+'/:id/review-draft/manual'}],input:inboundOrderManualDraftSchema.extend(record.shape).strict(),effects:['Create a staff review revision when needed; do not start parsing or convert to an Order'],
    preview:async(a,i,tx)=>{const {row,attachments,fingerprint}=await recordedEvidence(a.organizationId,i.inboundRecordId,tx),draft=await (tx?onTransaction(tx):deps.service).getRecordedReviewDraft(a.organizationId,row.id);
      if(row.createdQuoteId||row.createdOrderId||row.sourceType==='email'&&i.expectedEvidenceFingerprint!==fingerprint||(draft?.snapshotId??null)!==i.expectedSnapshotId||i.action!=='initialize'&&!draft)throw new StaffOperationError(409,'Review the current editable draft and evidence first');
      const details={recordId:row.id,action:i.action,snapshot:i.expectedSnapshotId,fingerprint,files:attachments.map(f=>({id:f.id,filename:f.sourceFilename,status:f.status}))};return {summary:'Prepare the manual inbound review draft',details,revision:revision([details,row.updatedAt])};},
    execute:(a,{inboundRecordId,...input},tx)=>onTransaction(tx).prepareManualReviewDraft({organizationId:a.organizationId,inboundRecordId,actorUserId:a.userId,input})}));
  const disposition=record.extend({expectedEvidenceFingerprint:z.string().trim().min(1).max(100).optional(),note:z.string().trim().max(2000).optional()});
  for(const action of [...inboundOrderIgnoreActionSchema.shape.action.options,'remove_from_queue'] as const){
    const remove=action==='remove_from_queue', persistent=!remove && action!=='ignore_once';
    registry.register(defineStaffProtected({...policy,id:`inbound.${action}`,version:'1',description:remove?'Remove this submission from the queue without deleting the email or evidence.':persistent?`Ignore the submission and apply ${action.slice(7).replaceAll('_',' and ')} rules to future inbound mail.`:'Ignore this submission only, without adding a sender rule.',
      transports:remove?[{method:'DELETE',path:prefix+'/:id'}]:[{method:'POST',path:prefix+'/:id/ignore'}],input:remove?disposition:inboundOrderIgnoreActionSchema.omit({action:true}).extend(record.shape).strict(),
      effects:['Change the queue disposition, preserve source files and staff history, and reconcile eligible import jobs',...(persistent?['Apply the reviewed rules to future mail and disable a conflicting trust rule only when explicitly selected']:[])],preview:async(a,i,tx)=>{
        const {row,attachments,fingerprint}=await recordedEvidence(a.organizationId,i.inboundRecordId,tx);
        if(!inboundIsPending(row)&&(row.createdQuoteId||row.createdOrderId||row.status==='submitted'))throw new StaffOperationError(409,'Converted record cannot be dismissed');
        if(row.sourceType==='email'&&(fingerprint!==i.expectedEvidenceFingerprint||row.normalizedPayloadJson?.evidenceFingerprint!==fingerprint))throw new StaffOperationError(409,'Refresh and review the current evidence');
        const rules=[];
        if(persistent){
          const svc=tx?onTransaction(tx):deps.service, scope={organizationId:a.organizationId};
          const [ignore,trust]=await Promise.all([svc.listEmailIgnoreRules(scope),svc.listEmailTrustRules(scope)]);
          for(const {ruleType,ruleValue:raw} of getIgnoreRuleRequestsForAction(row,action)){
            const ruleValue=normalizeInboundEmailIgnoreRuleValue(ruleType,raw);
            const existing=ignore.find(r=>r.ruleType===ruleType && r.ruleValue===ruleValue);
            if(existing && !existing.enabled)throw new StaffOperationError(409,'Edit the existing disabled ignore rule first');
            const conflict=existing?undefined:trust.find(r=>r.enabled && inboundEmailRuleKindsConflict(ruleType,ruleValue,r.ruleType,r.ruleValue));
            if(conflict && !('resolveConflict' in i && i.resolveConflict==='disable_conflicting_rule'))throw new StaffOperationError(409,'Review the conflicting trust rule before ignoring');
            rules.push({ruleType,ruleValue,reuse:existing?.id??null,disableTrustRule:conflict?{id:conflict.id,ruleType:conflict.ruleType,ruleValue:conflict.ruleValue}:null});
          }
          if(!rules.length)throw new StaffOperationError(400,'No value was available for this ignore rule');
        }
        const details={recordId:row.id,from:row.status,reference:row.externalReference,action,note:i.note??null,...(persistent?{rules}:{}),attachments:attachments.map(f=>({id:f.id,filename:f.sourceFilename})),fingerprint};
        return {summary:`${remove?'Remove from queue':'Ignore'}: ${row.externalReference??row.id}${rules.length?' and apply '+rules.map(r=>`${r.ruleType}: ${r.ruleValue}`).join('; '):''}`,details,revision:revision([details,row.updatedAt,row.normalizedPayloadJson])};
      },execute:async(a,i,tx)=>{
        const svc=onTransaction(tx),args={...i,organizationId:a.organizationId,actorUserId:a.userId};
        const detail=remove?await svc.deleteQueueRecord(args):await svc.applyIgnoreAction({...args,action});
        const receipt={id:detail.record.id,status:detail.record.status};
        if(!remove && !a.confirmedReview)ignoreDetails.set(receipt,detail);
        return receipt;
      }}));
  }
  registry.register(defineStaffProtected({...policy,id:'inbound.set_status',version:'1',description:'Change native Phase 1 review status; do not convert an Order or Quote.',transports:[{method:'PATCH',path:prefix+'/:id/status'}],input:inboundOrderStatusUpdateSchema.extend(record.shape).strict(),effects:['Update review status and staff event, and reconcile current evidence'],
    preview:async(a,i,tx)=>{const {row,fingerprint}=await recordedEvidence(a.organizationId,i.inboundRecordId,tx),to=normalizeInboundOrderStatusForStorage(i.status);
      if(row.createdQuoteId||row.createdOrderId)throw new StaffOperationError(409,'Converted record cannot be moved');
      if(row.sourceType==='email'&&(fingerprint!==i.expectedEvidenceFingerprint||row.normalizedPayloadJson?.evidenceFingerprint!==fingerprint))throw new StaffOperationError(409,'Review the current email fingerprint');
      const details={recordId:row.id,reference:row.externalReference,from:row.status,to,fingerprint};return {summary:`Set review status to ${to}`,details,revision:revision([details,row.updatedAt,row.normalizedPayloadJson])};},
    execute:async(a,i,tx)=>{const d=await onTransaction(tx).updateInboundOrderStatus({...i,organizationId:a.organizationId,actorUserId:a.userId,status:normalizeInboundOrderStatusForStorage(i.status)});return {id:d.record.id,status:d.record.status};}}));
  const fileProjection=(f:typeof files.$inferSelect)=>({id:f.id,filename:f.sourceFilename,status:f.status,role:f.role,stored:Boolean(f.fileRecordId),updatedAt:f.updatedAt});
  const classificationPreview=async(org:string,id:string,ids:string[],classification:string,tx?:StaffOperationTransaction)=>{
    const state=await recordedEvidence(org,id,tx),selected=ids.map(id=>state.attachments.find(f=>f.id===id));
    if(!selected.every(f=>f!==undefined))throw new StaffOperationError(404,'File not found on this inbound record');
    if(classification==='ARTWORK'&&selected.some(isUnsafeForArtworkClassification))throw new StaffOperationError(409,'Unsafe attachments cannot be classified as artwork');
    const details={inboundRecordId:id,files:selected.map(fileProjection),classification,evidenceFingerprint:state.fingerprint};
    return {summary:`Classify ${selected.length} inbound attachment(s) as ${classification}`,details,revision:revision([details,selected.map(f=>[f.metadataJson,f.fileRecordId])])};
  };
  const rule=z.object({customerId:z.string().trim().min(1).nullish(),senderDomain:z.string().trim().min(1).max(255).nullish(),matchType:inboundAttachmentClassificationRuleMatchTypeSchema,matchValue:z.string().trim().min(1).max(500)}).strict();
  registry.register(defineStaffProtected({...policy,id:'inbound.classify_file',description:'Classify one attachment and optionally remember the reviewed matcher for a tenant customer.',version:'2',transports:[{method:'POST',path:prefix+'/:id/files/:fileId/classification'}],input:record.extend({fileId:z.string().min(1).max(160),classification:classifications,rememberForCustomer:z.boolean().default(false),rule:rule.nullish()}),effects:['Update the file classification and staff event','If requested, learn the reviewed customer matcher for future attachments; a learning failure leaves the classification and a warning'],
    preview:async(a,i,tx)=>{const base=await classificationPreview(a.organizationId,i.inboundRecordId,[i.fileId],i.classification,tx),repo=new InboundOrdersRepository(tx as unknown as typeof db|undefined);
      const customerId=i.rememberForCustomer?(i.rule?.customerId||(await repo.getRecord(a.organizationId,i.inboundRecordId))?.matchedCustomerId):null;
      const customer=customerId?await repo.getCustomer(a.organizationId,customerId):null;
      const learning=i.rememberForCustomer?{requested:true,willCreate:Boolean(customer&&i.rule),customerId:customer?.id??null,customerName:customer?.companyName??null,matcher:i.rule?{type:i.rule.matchType,value:i.rule.matchValue,senderDomain:i.rule.senderDomain??null}:null}:{requested:false,willCreate:false};
      return {summary:base.summary,details:{...base.details,learning},revision:revision([base.revision,learning])};},execute:async(a,i,tx)=>{const r=await onTransaction(tx).updateAttachmentClassification({...i,organizationId:a.organizationId,actorUserId:a.userId,rule:i.rule??null});return staffBatchReceipt({file:fileProjection(r.file),rule:r.rule?{id:r.rule.id,customerId:r.rule.customerId,senderDomain:r.rule.senderDomain,matchType:r.rule.matchType,matchValue:r.rule.matchValue,classification:r.rule.classification}:null,warning:r.warning},[r.warning?'updated with warning':'updated'],!i.rememberForCustomer?'not requested':r.rule?'saved':'not saved');}}));
  registry.register(defineStaffProtected({...policy,id:'inbound.classify_files',description:'Classify selected files independently. Review and return every success, warning and failure. Never learn customer rules in bulk.',version:'2',transports:[{method:'POST',path:prefix+'/:id/files/classification/bulk'}],input:record.extend({fileIds:z.array(z.string().trim().min(1).max(160)).min(1).max(100),classification:z.union([classifications,z.literal('reset_to_ai')])}),effects:['Commit classifications and events for successful files only; failed files are unchanged','Keep metadata-only warnings and per-file errors in the receipt'],
    preview:async(a,i,tx)=>{const state=await recordedEvidence(a.organizationId,i.inboundRecordId,tx),selected=[...new Set(i.fileIds)].map(id=>state.attachments.find(f=>f.id===id));
      const details={classification:i.classification,files:[...new Set(i.fileIds)].map((id,n)=>{const f=selected[n];return {id,filename:f?.sourceFilename??null,outcome:!f?'not_found':i.classification==='ARTWORK'&&isUnsafeForArtworkClassification(f)?'unsafe':'classify',stored:Boolean(f?.fileRecordId)};})};return {summary:'Apply per-file classifications',details,revision:revision([details,state.fingerprint,selected.map(f=>[f?.metadataJson,f?.updatedAt])])};},
    execute:async(a,i,tx)=>{const r=await onTransaction(tx).bulkUpdateAttachmentClassification({...i,organizationId:a.organizationId,actorUserId:a.userId});return staffBatchReceipt({files:r.files.map(fileProjection),errors:r.errors,warnings:r.warnings},[...new Set(i.fileIds)].map(id=>r.errors.some(e=>e.fileId===id)?'failed':r.warnings.some(e=>e.fileId===id)?'updated with warning':'updated'),'not requested');}}));
  const mailboxId=z.string().min(1).max(160);
  const admin={...policy,available:(a:{organizationRole:string|null})=>hasAdminOrOwnerOperationalRole(a.organizationRole)};
  const uploadInput=z.object({inboundRecordId:z.string().uuid(),archiveFileId:z.string().uuid(),attachmentId:z.string().min(1).max(160),role:z.enum(['artwork','po','reference','other']),expectedEvidenceFingerprint:z.string().min(1).max(100)}).strict();
  const selectedUpload=async(a:StaffOperationActor,i:z.infer<typeof uploadInput>,tx?:StaffOperationTransaction)=>{
    if(!a.sourceContext?.activeAttachmentIds.includes(i.attachmentId))throw new StaffOperationError(409,'Select the current original attachment first');
    const source=await readCurrentDocumentOriginal(a,i.attachmentId,tx);
    if(!('fileRecordId' in source)||typeof source.fileRecordId!=='string')throw new StaffOperationError(409,'A canonical current attachment is required');
    const input={...i,organizationId:a.organizationId,actorUserId:a.userId,filename:source.fileName,mimeType:source.mimeType,buffer:source.bytes};
    return {input,original:{id:source.fileRecordId,checksum:source.sha256,mimeType:source.mimeType,sizeBytes:source.bytes.length},archiveIdentity:await inboundArchiveResolutionService.inspectUpload(input,tx)};
  };
  registry.register(defineStaffProtected({...policy,id:'inbound.upload_extracted_file',description:'Attach the exact selected current original to the quarantined archive for review. Does not approve production artwork.',version:'1',transports:[{method:'POST',path:prefix+'/:id/archives/:archiveFileId/extracted-files'}],input:uploadInput,effects:['Link one stored original to the current archive, classify it and record a staff event','Invalidate previous archive resolution and update evidence fingerprint'],
    preview:async(a,i,tx)=>{const {input,original,archiveIdentity}=await selectedUpload(a,i,tx);const details={...i,filename:input.filename,mimeType:original.mimeType,sizeBytes:original.sizeBytes,sha256:original.checksum,archiveIdentity};return {summary:`Attach ${input.filename} for archive review`,details,revision:revision([details,original.id])};},
    execute:async(a,i,tx)=>{const {input,original,archiveIdentity}=await selectedUpload(a,i,tx);const r=await inboundArchiveResolutionService.linkExtractedFile(input,archiveIdentity,original,tx);return {id:r.file.id,filename:r.file.sourceFilename,role:r.file.role,evidenceFingerprint:r.evidenceFingerprint};}}));
  registry.register(defineStaffRead({...admin,id:'inbound.pull_diagnostics',description:'Inspect redacted inbound Gmail diagnostics. Subject search reads up to three provider messages; never imports them.',transports:[{method:'GET',path:prefix+'/email/pull-diagnostics'}],input:z.object({subject:z.string().trim().max(500).optional()}).strict(),read:async(a,i)=>{
    const diagnostics=await deps.service.getEmailPullDiagnostics({organizationId:a.organizationId,subject:i.subject??null});
    if(i.subject&&typeof deps.ingestion.getGmailPayloadDiagnosticsForSubject==='function')return publicDiagnostics({...diagnostics,subjectSearch:{...diagnostics.subjectSearch,gmailPayloadDiagnostics:await deps.ingestion.getGmailPayloadDiagnosticsForSubject({organizationId:a.organizationId,subject:i.subject,limit:3})}});
    return publicDiagnostics(diagnostics);
  }}));
  const mailboxState=async(org:string,id:string,tx?:StaffOperationTransaction)=>{
    const query=(tx??db).select({id:inboundEmailMailboxes.id,name:inboundEmailMailboxes.name,email:inboundEmailMailboxes.emailAddress,
      enabled:inboundEmailMailboxes.enabled,isDefault:inboundEmailMailboxes.isDefault,settings:inboundEmailMailboxes.settingsJson,updatedAt:inboundEmailMailboxes.updatedAt}).from(inboundEmailMailboxes)
      .where(eq(inboundEmailMailboxes.organizationId,org)).orderBy(inboundEmailMailboxes.id);
    const rows=tx?await query.for('update'):await query;
    const target=rows.find(r=>r.id===id);if(!target)throw new StaffOperationError(404,'Mailbox not found');
    return {target,previousDefault:rows.filter(r=>r.isDefault).map(r=>r.id)};
  };
  registry.register(defineStaffProtected({...admin,id:'inbound.delete_mailbox',version:'1',description:'Remove a tenant mailbox connection and its explicitly reviewed import history; do not remove linked Orders or source email.',
    input:z.object({mailboxId}).strict(),transports:[{method:'DELETE',path:prefix+'/email/mailboxes/:id'}],effects:['Delete local connection credentials and cascaded import jobs','Cannot delete a mailbox referenced by order acknowledgement history'],
    preview:async(a,i,tx)=>{
      const {target}=await mailboxState(a.organizationId,i.mailboxId,tx),scope=and(eq(jobs.organizationId,a.organizationId),eq(jobs.mailboxId,i.mailboxId));
      const [ack]=await (tx??db).select({id:ackJobs.id}).from(ackJobs).where(and(eq(ackJobs.organizationId,a.organizationId),eq(ackJobs.mailboxId,i.mailboxId))).limit(1);
      if(ack)throw new StaffOperationError(409,'Mailbox is referenced by committed Order acknowledgement history');
      const query=(tx??db).select({id:jobs.id,status:jobs.status,messageId:jobs.providerMessageId,updatedAt:jobs.updatedAt}).from(jobs).where(scope).orderBy(jobs.id).limit(101);
      const history=tx?await query.for('update'):await query;if(history.length>100)throw new StaffOperationError(409,'Mailbox import history exceeds the review limit');
      const details={organizationId:a.organizationId,mailboxId:target.id,address:target.email,enabled:target.enabled,isDefault:target.isDefault,importHistory:history};return {summary:`Remove mailbox ${target.email}`,details,revision:revision([details,target.updatedAt])};},
    authorizeReceipt:(a,i,_tx,d)=>{if(d.organizationId!==a.organizationId||d.mailboxId!==i.mailboxId)throw new StaffOperationError(404,'Receipt unavailable');},
    execute:(a,i,tx)=>new InboundEmailMailboxSettingsService(tx as unknown as typeof db).deleteMailbox(a.organizationId,i.mailboxId)}));
  registry.register(defineStaffProtected({...admin,id:'inbound.configure_mailbox',version:'1',description:'Change local inbound mailbox preferences.',transports:[{method:'PATCH',path:prefix+'/email/mailboxes/:id'}],
    input:z.object({mailboxId,enabled:z.boolean().optional(),settings:inboundEmailMailboxSettingsSchema.partial().strict().optional()}).strict().refine(i=>i.enabled!==undefined||!!i.settings&&Object.keys(i.settings).length>0),
    effects:['Update mailbox eligibility or worker preferences; future worker pulls and Gmail acknowledgements may change'],preview:async(a,i,tx)=>{
      const {target}=await mailboxState(a.organizationId,i.mailboxId,tx);const details={mailbox:target.email,enabled:target.enabled,settings:inboundEmailMailboxSettingsSchema.parse(target.settings??{}),changes:i};return {summary:`Configure ${target.email}`,details,revision:revision([details,target.updatedAt])};
    },execute:async(a,i,tx)=>{const svc=new InboundEmailMailboxSettingsService(tx as unknown as typeof db);let mailbox=i.enabled!==undefined?await svc.updateMailboxEnabled(a.organizationId,i.mailboxId,i.enabled):null;if(i.settings)mailbox=await svc.updateMailboxSettings(a.organizationId,i.mailboxId,i.settings);return inboundEmailMailboxViewSchema.parse(mailbox);}}));
  registry.register(defineStaffProtected({...admin,id:'inbound.set_default_mailbox',version:'1',description:'Select the default inbound mailbox for this organization.',transports:[{method:'POST',path:prefix+'/email/mailboxes/:id/default'}],input:z.object({mailboxId}).strict(),effects:['Replace the organization default inbound mailbox'],
    preview:async(a,i,tx)=>{const {target,previousDefault}=await mailboxState(a.organizationId,i.mailboxId,tx);const details={mailboxId:target.id,address:target.email,previousDefault};return {summary:`Make ${target.email} default`,details,revision:revision(details)};},
    execute:(a,i,tx)=>new InboundEmailMailboxSettingsService(tx as unknown as typeof db).setDefaultMailbox(a.organizationId,i.mailboxId)}));
  registry.register(defineStaffProtected({...policy,id:'inbound.retry_import',description:'Queue an actionable import for its existing provider identity.',version:'1',
    transports:[{method:'POST',path:prefix+'/email-imports/:jobId/retry'}],input:z.object({jobId:z.string().min(1).max(160)}).strict(),
    effects:['Reset attempts and queue the existing job; its worker may later fetch mail and store attachments','Record the retry against linked evidence'],
    authorizeReceipt:async(a,i,tx)=>{const [row]=await (tx??db).select({id:jobs.id}).from(jobs).where(and(eq(jobs.organizationId,a.organizationId),eq(jobs.id,i.jobId)));if(!row)throw new StaffOperationError(404,'Receipt unavailable');},
    preview:(a,i,tx)=>importReview(a.organizationId,i.jobId,tx),execute:async(a,i,tx)=>{
      if (!await deps.imports.retryInTransaction(tx,a.organizationId,i.jobId,a.userId)) throw new StaffOperationError(409,'Import is no longer actionable');
      return {jobId:i.jobId,queued:true};
    }}));
}
