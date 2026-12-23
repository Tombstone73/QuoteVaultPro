import { buildPbv2DefaultSelections, getRenderablePbv2QuestionNodeIds } from "@shared/pbv2OrderEntryRuntime";
import type { OptionTreeV2 } from "@shared/optionTreeV2";
import { createHash } from 'node:crypto';
import { readInboundParseOperation } from '@shared/inboundParseLifecycle';
import { and, asc, desc, eq, getTableColumns, inArray, isNull, or, sql } from "drizzle-orm";
import type { PgUpdateSetSource } from "drizzle-orm/pg-core";
import { getManualInboundEvidence, inboundOrderReviewDraftPayloadSchema, type InboundPurchaseOrderReview } from "@shared/inboundOrdersApi";
import { inboundIsPending, inboundLinkedOrderId } from "@shared/inboundAccountability";
import { inboundPendingQueueSql, inboundQueueBucketSql, inboundQueueHasIssueSql, inboundQueueProjection } from "../services/inboundOrders/inboundQueuePolicy";
import { assertInboundImportClaim, assertInboundImportComplete, bindInboundImportRecord, unresolvedInboundAttachments } from "../services/inboundOrders/inboundEmailImportContext";
import { scheduleGmailAcknowledgement, acknowledgementSourceSnapshot } from './inboundGmailAcknowledgement.repo';
import { reconcileDismissedImportJobs } from '../services/inboundOrders/inboundEmailImportDisposition';
import { hasOperationalEventScope, withOperationalEventScope, type OperationalEventOrigin } from '../services/operationalDependencyEvents';
import { stageInboundQueueTransition } from '../services/inboundQueueOperationalDependencies';

import { db } from "../db";
import { loadOrderIdentifierPolicy } from "../services/orders/orderIntakePolicy";
import {
  customerContactLinks,
  customerContacts,
  customers,
  auditLogs,
  inboundEmailMailboxes,
  inboundEmailIgnoreRules,
  inboundEmailTrustRules,
  inboundAttachmentClassificationRules,
  inboundOrderDecisionFlags,
  inboundOrderEvents,
  inboundOrderFiles,
  inboundOrderLineItems,
  inboundOrderParseAttempts,
  inboundOrderRecords,
  inboundOrderReviewSnapshots,
  inboundOrderSources,
  inboundOrderWarnings,
  materials,
  orderLineItems,
  orders,
  pbv2TreeVersions,
  productVariants,
  products,
  quoteLineItems,
  quoteAttachments,
  quoteListNotes,
  quotes,
  type InboundOrderDecisionFlag,
  type InboundOrderEvent,
  type InboundOrderFile,
  type InboundOrderLineItem,
  type InboundOrderParseAttempt,
  type InboundOrderRecord,
  type InboundOrderRecordStatus,
  type InboundOrderReviewSnapshot,
  type InboundOrderSource,
  type InboundOrderSourceType,
  type InboundOrderWarning,
  type InboundEmailIgnoreRule,
  type InboundEmailIgnoreRuleType,
  type InboundEmailTrustRule,
  type InboundEmailTrustRuleType,
  type InboundAttachmentClassificationRule,
  type InboundAttachmentClassificationRuleClassification,
  type InboundAttachmentClassificationRuleMatchType,
  type Customer,
  type CustomerContact,
  type Product,
  type ProductVariant,
  type Pbv2TreeVersion,
  type Quote,
  type QuoteLineItem,
} from "@shared/schema";
import { isPublicFreeEmailDomain } from "@shared/inboundEmailTrustDomains";
import { fingerprintInboundEmailEvidence, fingerprintWithoutInboundDocuments, evidenceFingerprintFromSnapshot, evidenceFingerprintFromAttempt, InboundEvidenceConflictError, INBOUND_EVIDENCE_REVIEW_REQUIRED } from "../services/inboundOrders/inboundEmailEvidenceFingerprint";
import { assertInboundEmailProcessingClaim, synchronizeInboundEmailProcessing } from "./inboundEmailProcessing.repo";
import { inboundEmailProcessingJobs } from "@shared/schema";
import { eligibleForAutomaticInboundDraft, type InboundEmailProcessingClaim } from "@shared/inboundEmailProcessing";
import { defaultNewProductionArtworkAllocation } from "@shared/artworkAllocation";
import { senderConflict } from "@shared/inboundSenderException";
import type { SenderConflict } from "@shared/inboundEmailImport";
import { buildInboundQuoteCreatedAuditLogValues } from "../services/inboundOrders/inboundQuoteProvenance";
import { canonicalQuoteOperations } from '../services/quotes/canonicalQuoteOperations';
import {
  allocateJobNumber,
  isDocumentNumberUniqueViolation,
  toDocumentNumberConflictError,
} from "../services/documentNumberingService";
import {
  buildProductKnowledgeSearchTerms,
  resolveAiParsingDescription,
  scoreProductKnowledgeCandidates,
} from "./inboundProductKnowledgeMatcher";

type InboundQueueRecord = InboundOrderRecord & import("@shared/inboundAccountability").InboundAccountabilityRecord & { linkedOrderNumber?: string | null };

export type InboundOrderListFilters = {
  status?: InboundOrderRecordStatus;
  statusGroup?: "active" | "needs_review" | "waiting" | "ready" | "converted" | "rejected" | "ignored";
  trustFilter?: "all" | "trusted" | "untrusted" | "unknown" | "pending_attachment_trust";
  reviewOutcome?: string;
  sourceType?: InboundOrderSourceType;
  sourceId?: string;
  assignedToUserId?: string;
  hasWarnings?: boolean;
  hasDecisionFlags?: boolean;
  converted?: boolean;
  linkedQuoteStatus?: string;
  search?: string;
  sort?: "received_desc" | "received_asc" | "customer_asc" | "customer_desc" | "subject_asc" | "subject_desc" | "due_date_asc" | "due_date_desc";
  limit: number;
  offset: number;
};

export type InboundOrderQueueSummary = {
  needsReview: number;
  waitingOnCustomer: number;
  readyReviewed: number;
  convertedSubmitted: number;
  rejectedTerminal: number;
  ignored: number;
  withWarnings: number;
};

export type CreateInboundEmailIgnoreRuleValues = {
  organizationId: string;
  ruleType: InboundEmailIgnoreRuleType;
  ruleValue: string;
  notes?: string | null;
  createdByUserId?: string | null;
  enabled?: boolean;
};

export type CreateInboundEmailTrustRuleValues = {
  organizationId: string;
  ruleType: InboundEmailTrustRuleType;
  ruleValue: string;
  notes?: string | null;
  createdByUserId?: string | null;
  enabled?: boolean;
};

export type CreateInboundAttachmentClassificationRuleValues = {
  organizationId: string;
  customerId?: string | null;
  senderDomain?: string | null;
  matchType: InboundAttachmentClassificationRuleMatchType;
  matchValue: string;
  classification: InboundAttachmentClassificationRuleClassification;
  createdByUserId?: string | null;
  enabled?: boolean;
};

export type CreateInboundOrderRecordValues = Omit<
  typeof inboundOrderRecords.$inferInsert,
  "id" | "createdAt" | "updatedAt"
>;

export type CreateInboundOrderEventValues = Omit<
  typeof inboundOrderEvents.$inferInsert,
  "id" | "createdAt"
>;

export type CreateInboundOrderFileValues = Omit<
  typeof inboundOrderFiles.$inferInsert,
  "id" | "createdAt" | "updatedAt"
>;

export type CreateInboundOrderReviewSnapshotValues = Omit<
  typeof inboundOrderReviewSnapshots.$inferInsert,
  "id" | "createdAt"
>;

export type CreateInboundOrderParseAttemptValues = Omit<
  typeof inboundOrderParseAttempts.$inferInsert,
  "id" | "createdAt"
> & { id?: string };

export type UpdateInboundOrderRecordValues = Partial<
  Omit<typeof inboundOrderRecords.$inferInsert, "id" | "organizationId" | "createdAt">
>;

export type InboundQuoteDraftLineInput = {
  sourceLineItemId: string | null;
  productId: string;
  variantId?: string | null;
  productName: string;
  description?: string | null;
  productType?: string | null;
  width: number;
  height: number;
  quantity: number;
  notes?: string | null;
  artworkFileIds?: string[];
  artworkAllocations?: Array<{ fileId: string; productionQuantity: number | null; productionGroupId: string | null }>;
  snapshotJson: Record<string, unknown>;
  pricing: {
    lineTotalCents: number;
    calculatedLineTotalCents: number;
    pbv2TreeVersionId: string | null;
    pbv2SnapshotJson: Record<string, unknown>;
    optionSelectionsJson: Record<string, unknown>;
    selectedOptions: NonNullable<(typeof quoteLineItems.$inferInsert)["selectedOptions"]>;
    breakdown: {
      baseCents: number;
      optionsCents: number;
      totalCents: number;
      pricingMethod: string;
      nestingDetails?: unknown;
    };
    priceOverrideMode: "override_unit_after_margin" | "override_total_after_margin" | null;
    priceOverrideValueCents: number | null;
    priceOverrideSource: "staff" | "po" | null;
  };
};

export type InboundQuoteDraftInput = {
  header?: Pick<Quote, 'deadlineJson' | 'requestedDueDate' | 'shippingMethod'>;
  inboundRecordId: string;
  actorUserId: string;
  customerId?: string | null;
  contactId?: string | null;
  customerName?: string | null;
  contactName?: string | null;
  contactEmail?: string | null;
  contactPhone?: string | null;
  label: string;
  listLabel: string;
  snapshotId: string;
  snapshotVersion: number;
  lineItems: InboundQuoteDraftLineInput[];
  skippedLineItems: Array<Record<string, unknown>>;
  conversionMetadata: Record<string, unknown>;
};

export type InboundQuoteDraftResult = {
  quote: Quote;
  lineItems: QuoteLineItem[];
  skippedLineItems: Array<Record<string, unknown>>;
};

export type InboundCustomerSearchResult = {
  id: string;
  companyName: string;
  email: string | null;
  phone: string | null;
  status: string | null;
};

export type InboundContactSearchResult = {
  id: string;
  customerId: string | null;
  name: string;
  firstName: string;
  lastName: string;
  email: string | null;
  phone: string | null;
  mobile: string | null;
  isPrimary: boolean;
};

export type InboundProductSearchResult = {
  id: string;
  name: string;
  description: string | null;
  category: string | null;
  pricingMode: string | null;
  pbv2ActiveTreeVersionId: string | null;
  isActive: boolean;
};

export type InboundCustomerHistoricalContextRow = {
  sourceType: "order" | "quote";
  sourceId: string;
  reference: string | null;
  createdAt: Date | string | null;
  productId: string | null;
  productName: string | null;
  description: string | null;
  width: string | number | null;
  height: string | number | null;
  quantity: number | null;
  specsJson: Record<string, any> | null;
  optionSelectionsJson: any;
  selectedOptions: Array<Record<string, any>> | null;
  materialUsages: Array<Record<string, any>> | null;
  materialUsageJson: Array<Record<string, any>> | null;
};

export type InboundCandidateResult = {
  id: string;
  label: string;
  confidence: number;
  reason: string | null;
  metadata: Record<string, unknown>;
};

export type InboundEmailPullDiagnosticsRaw = {
  mailboxes: Array<{
    id: string;
    provider: string;
    name: string;
    emailAddress: string;
    enabled: boolean;
    isDefault: boolean;
    lastPulledAt: Date | null;
    lastPullStatus: string | null;
    lastPullError: string | null;
    settingsJson: Record<string, unknown>;
  }>;
  ignoreRules: InboundEmailIgnoreRule[];
  recentCreatedRecords: Array<Record<string, unknown>>;
  recentFiles: Array<Record<string, unknown>>;
  recentFailedDiagnostics: Array<Record<string, unknown>>;
  recentPullDiagnostics: Array<Record<string, unknown>>;
  recentIgnoredDiagnostics: Array<Record<string, unknown>>;
  subjectRecords: Array<Record<string, unknown>>;
  subjectFiles: Array<Record<string, unknown>>;
  subjectPullDiagnostics: Array<Record<string, unknown>>;
};

export type MatchInboundCustomerInput = {
  organizationId: string;
  inboundRecordId: string;
  actorUserId: string;
  customerId?: string | null;
  contactId?: string | null;
  staffNote?: string | null;
};

export type MatchInboundLineItemInput = {
  organizationId: string;
  inboundRecordId: string;
  lineItemId: string;
  actorUserId: string;
  productId: string;
  variantId?: string | null;
  optionSelectionsJson?: Record<string, unknown> | null;
  staffNote?: string | null;
};

export type ResolveInboundWarningInput = {
  organizationId: string;
  inboundRecordId: string;
  warningId: string;
  actorUserId: string;
  status: "resolved" | "ignored";
  resolutionNote?: string | null;
};

export type ResolveInboundDecisionFlagInput = {
  organizationId: string;
  inboundRecordId: string;
  flagId: string;
  actorUserId: string;
  status: "accepted" | "overridden" | "dismissed";
  decisionValueJson?: Record<string, unknown> | null;
  decisionNote?: string | null;
};

export class InboundOrdersRepository {
  constructor(private readonly dbInstance = db) {}

  getOrderIdentifierPolicy(organizationId: string) {
    return loadOrderIdentifierPolicy(organizationId, this.dbInstance);
  }

  classificationTransaction<T>(run:(repo:InboundOrdersRepository)=>Promise<T>):Promise<T> {
    return this.badgeTransaction(tx => run(new InboundOrdersRepository(tx as unknown as typeof db)));
  }

  private badgeTransaction<T>(work: (tx: Parameters<Parameters<typeof db.transaction>[0]>[0]) => Promise<T>, origin: OperationalEventOrigin = 'staff'): Promise<T> {
    const run = () => (this.dbInstance.transaction as any)(work) as Promise<T>;
    // A borrowed executor is owned by its caller; never publish before that caller commits.
    return this.dbInstance === db || hasOperationalEventScope() ? withOperationalEventScope(run, { origin }) : run();
  }

  // Use the existing transaction-scoped advisory-lock convention. The tenant
  // scope also serializes combined-record membership/file changes without a
  // parent/child lock-order race. Never call external providers inside this lock.
  private async lockEvidence(organizationId: string, inboundRecordId: string, tx: any): Promise<InboundOrderRecord | null> {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`inbound-evidence:${organizationId}`}))`);
    await assertInboundImportClaim(tx, organizationId);
    const [record] = await tx.select().from(inboundOrderRecords).where(and(
      eq(inboundOrderRecords.organizationId, organizationId), eq(inboundOrderRecords.id, inboundRecordId),
    )).for("update").limit(1);
    return record ? bindInboundImportRecord(tx, record) : null;
  }

  private async synchronizeEvidence(organizationId: string, inboundRecordId: string, tx: any): Promise<{ record: InboundQueueRecord; files: InboundOrderFile[]; fingerprint: string }> {
    const repository = new InboundOrdersRepository(tx);
    const record = await repository.getRecord(organizationId, inboundRecordId);
    if (!record) throw new InboundEvidenceConflictError("Inbound record not found for this organization.");
    const files = await repository.listFiles(organizationId, inboundRecordId);
    const fingerprint = fingerprintInboundEmailEvidence(record, files);
    if (record.sourceType !== "email") return { record, files, fingerprint };
    const snapshots = await repository.listReviewSnapshots(organizationId, inboundRecordId);
    const draft = snapshots.find((snapshot) => (snapshot.payloadJson as any)?.metadata?.snapshotKind === "editable_review_draft") ?? null;
    const stale = Boolean(draft && evidenceFingerprintFromSnapshot(draft) !== fingerprint);
    const metadata = record.normalizedPayloadJson ?? {};
    const previousFingerprint = metadata.evidenceFingerprint;
    const resolution = metadata.evidenceResolution as { fingerprint?: string; kind?: string } | undefined;
    const changed = Boolean(previousFingerprint && previousFingerprint !== fingerprint);
    const unresolved = changed || Boolean(metadata.unresolvedEvidenceFingerprint)
      || Boolean(resolution?.fingerprint && resolution.fingerprint !== fingerprint);
    const [updated] = await tx.update(inboundOrderRecords).set({
      normalizedPayloadJson: { ...metadata, evidenceFingerprint: fingerprint,
        ...(unresolved ? { unresolvedEvidenceFingerprint: fingerprint } : {}) },
      ...(unresolved || (stale && !inboundLinkedOrderId(record) && !record.createdQuoteId && !["ignored", "terminal"].includes(record.status)) ? {
        status: "needs_review" as const, requiresHumanDecision: true, approvedAt: null,
        reviewRequiredReason: INBOUND_EVIDENCE_REVIEW_REQUIRED,
        ...(unresolved ? { archivedAt: null, reviewOutcome: "new_evidence_requires_review" } : {}),
      } : {}),
    }).where(and(eq(inboundOrderRecords.organizationId, organizationId), eq(inboundOrderRecords.id, inboundRecordId))).returning();
    stageInboundQueueTransition({ organizationId, recordId: inboundRecordId,
      previousStatus: record.status, nextStatus: updated?.status, origin: 'worker', reviewChanged: changed });
    if (changed) await tx.insert(inboundOrderEvents).values({ organizationId, inboundRecordId,
      actorType: "system", eventType: "evidence.reopened", fromStatus: record.status, toStatus: "needs_review",
      message: "New evidence requires staff review. Existing links, prior decisions and draft edits are preserved.",
      metadataJson: { previousFingerprint: previousFingerprint ?? null, evidenceFingerprint: fingerprint,
        previousStatus: record.status, previousReviewOutcome: record.reviewOutcome ?? null, previousResolution: metadata.evidenceResolution ?? null } });
    const projected = await repository.getRecord(organizationId, inboundRecordId) ?? record;
    if (!record.purchaseOrderEmailId) await synchronizeInboundEmailProcessing(tx, { record: projected, fingerprint, draft });
    if (resolution?.kind === 'dismissed') await reconcileDismissedImportJobs(tx, organizationId, inboundRecordId);
    return { record: projected, files, fingerprint };
  }

  async completeEmailImport(organizationId: string, inboundRecordId: string, actorUserId: string): Promise<void> {
    await this.badgeTransaction(async tx => {
      if (!await this.lockEvidence(organizationId, inboundRecordId, tx)) throw new InboundEvidenceConflictError("Imported record was not found for this organization.");
      const state = await this.synchronizeEvidence(organizationId, inboundRecordId, tx);
      const snapshots = await new InboundOrdersRepository(tx as unknown as typeof db).listReviewSnapshots(organizationId, inboundRecordId);
      await synchronizeInboundEmailProcessing(tx, { ...state,
        draft: snapshots.find(snapshot => (snapshot.payloadJson as any)?.metadata?.snapshotKind === "editable_review_draft") ?? null, importedByUserId: actorUserId });
    }, 'worker');
  }

  async retryEmailProcessing(organizationId: string, inboundRecordId: string, actorUserId: string): Promise<void> {
    await this.badgeTransaction(async tx => {
      if (!await this.lockEvidence(organizationId, inboundRecordId, tx)) throw new InboundEvidenceConflictError("Inbound record not found for this organization.");
      const state = await this.synchronizeEvidence(organizationId, inboundRecordId, tx);
      if (!eligibleForAutomaticInboundDraft(state.record)) throw new InboundEvidenceConflictError("Linked or dismissed records cannot be queued for an automatic draft.");
      const snapshots = await new InboundOrdersRepository(tx as unknown as typeof db).listReviewSnapshots(organizationId, inboundRecordId);
      if (snapshots.some(snapshot => (snapshot.payloadJson as any)?.metadata?.snapshotKind === "editable_review_draft")) throw new InboundEvidenceConflictError("An editable draft exists. Parse and deliberately refresh/reconcile it using the review controls.");
      const changed = await tx.update(inboundEmailProcessingJobs).set({ status: "waiting", attempts: 0, actorUserId, nextAttemptAt: new Date(),
        errorCode: null, message: null, updatedAt: new Date() }).where(and(eq(inboundEmailProcessingJobs.organizationId, organizationId),
        eq(inboundEmailProcessingJobs.inboundRecordId, inboundRecordId), eq(inboundEmailProcessingJobs.evidenceFingerprint, state.fingerprint),
        eq(inboundEmailProcessingJobs.status, "failed"))).returning({ id: inboundEmailProcessingJobs.id });
      if (!changed.length) throw new InboundEvidenceConflictError("Only failed draft preparation can be retried; active work is already durable.");
      await tx.insert(inboundOrderEvents).values({ organizationId, inboundRecordId, actorUserId, actorType: "user", eventType: "email.automatic_processing_retry", message: "Staff queued a bounded draft-preparation retry; no business disposition changed." });
    }, 'staff');
  }

  async readEvidenceState(organizationId: string, inboundRecordId: string) {
    const record=await this.getRecord(organizationId,inboundRecordId);
    if(!record)throw new InboundEvidenceConflictError('Inbound record not found for this organization.');
    const files=await this.listFiles(organizationId,inboundRecordId);
    return {record,files,fingerprint:fingerprintInboundEmailEvidence(record,files)};
  }

  async getEvidenceState(organizationId: string, inboundRecordId: string): Promise<{ record: InboundQueueRecord; files: InboundOrderFile[]; fingerprint: string }> {
    return this.badgeTransaction(async (tx) => {
      if (!await this.lockEvidence(organizationId, inboundRecordId, tx)) throw new InboundEvidenceConflictError("Inbound record not found for this organization.");
      return this.synchronizeEvidence(organizationId, inboundRecordId, tx);
    });
  }

  async assertImportComplete(organizationId: string, inboundRecordId: string): Promise<void> {
    await this.dbInstance.transaction(async tx => {
      const record = await this.lockEvidence(organizationId, inboundRecordId, tx);
      if (!record) throw new InboundEvidenceConflictError('Inbound record not found for this organization.');
      await assertInboundImportComplete(tx, record, await new InboundOrdersRepository(tx as any).listFiles(organizationId,inboundRecordId));
    });
  }

  /** Caller owns the transaction; share the evidence protocol with linkage writers. */
  async lockForEvidenceHandling(organizationId: string, inboundRecordId: string, expectedFingerprint?: string | null) {
    if (!await this.lockEvidence(organizationId, inboundRecordId, this.dbInstance)) throw new InboundEvidenceConflictError("Inbound record not found for this organization.");
    const state = await this.synchronizeEvidence(organizationId, inboundRecordId, this.dbInstance);
    if (expectedFingerprint && expectedFingerprint !== state.fingerprint) throw new InboundEvidenceConflictError();
    return state;
  }

  /** Acquire before locking a Quote, including canonical conversion retries. */
  async lockQuoteLinkage(organizationId: string) {
    await this.dbInstance.execute(sql`select pg_advisory_xact_lock(hashtext(${`inbound-evidence:${organizationId}`}))`);
  }

  private async assertCurrentEvidence(organizationId: string, inboundRecordId: string, tx: any, expectedSnapshotId?: string) {
    const repository = new InboundOrdersRepository(tx);
    const record = await repository.getRecord(organizationId, inboundRecordId);
    if (!record || record.sourceType !== "email") return;
    const files = await repository.listFiles(organizationId,inboundRecordId);
    await assertInboundImportComplete(tx, record, files);
    const fingerprint = fingerprintInboundEmailEvidence(record, files);
    const snapshot = (await repository.listReviewSnapshots(organizationId, inboundRecordId))[0] ?? null;
    if (!snapshot || (expectedSnapshotId && snapshot.id !== expectedSnapshotId)
      || evidenceFingerprintFromSnapshot(snapshot) !== fingerprint) throw new InboundEvidenceConflictError();
  }

  private async synchronizeEvidenceAndParent(organizationId: string, inboundRecordId: string, tx: any) {
    const state = await this.synchronizeEvidence(organizationId, inboundRecordId, tx);
    const parentId = (state.record.normalizedPayloadJson as any)?.combinedParentRecordId;
    if (typeof parentId === "string") await this.synchronizeEvidence(organizationId, parentId, tx);
    return state;
  }

  async transaction<T>(callback: (tx: any, repository: InboundOrdersRepository) => Promise<T>): Promise<T> {
    return this.badgeTransaction(async (tx: any) => callback(tx, new InboundOrdersRepository(tx as typeof db)));
  }

  async listInboundOrders(
    organizationId: string,
    filters: InboundOrderListFilters,
  ): Promise<InboundQueueRecord[]> {
    return this.listRecords(organizationId, filters);
  }

  async listRecords(
    organizationId: string,
    filters: InboundOrderListFilters,
  ): Promise<InboundQueueRecord[]> {
    const predicates = [eq(inboundOrderRecords.organizationId, organizationId), isNull(inboundOrderRecords.purchaseOrderEmailId)];
    const bucket = inboundQueueBucketSql();
    const pending = inboundPendingQueueSql();
    if (filters.status) predicates.push(eq(inboundOrderRecords.status, filters.status));
    else if (filters.statusGroup === "active") predicates.push(pending);
    else if (filters.statusGroup) predicates.push(sql`${bucket} = ${filters.statusGroup}`);
    else if (filters.converted !== true && !filters.reviewOutcome) predicates.push(pending);

    if (filters.reviewOutcome) {
      predicates.push(eq(inboundOrderRecords.reviewOutcome, filters.reviewOutcome));
    }

    if (filters.sourceType) {
      predicates.push(eq(inboundOrderRecords.sourceType, filters.sourceType));
    }

    if (filters.sourceId) {
      predicates.push(eq(inboundOrderRecords.sourceId, filters.sourceId));
    }

    if (filters.assignedToUserId) {
      predicates.push(eq(inboundOrderRecords.assignedToUserId, filters.assignedToUserId));
    }

    if (filters.hasWarnings === true) predicates.push(inboundQueueHasIssueSql());

    if (filters.hasDecisionFlags === true) {
      predicates.push(sql`exists (
        select 1 from ${inboundOrderDecisionFlags}
        where ${inboundOrderDecisionFlags.organizationId} = ${organizationId}
          and ${inboundOrderDecisionFlags.inboundRecordId} = ${inboundOrderRecords.id}
      )`);
    }

    if (filters.converted === true) predicates.push(sql`${bucket} = 'converted'`);
    else if (filters.converted === false) predicates.push(sql`${bucket} <> 'converted'`);

    if (filters.linkedQuoteStatus) {
      predicates.push(sql`exists (
        select 1 from ${quotes}
        where ${quotes.organizationId} = ${organizationId}
          and ${quotes.id} = ${inboundOrderRecords.createdQuoteId}
          and ${quotes.status} = ${filters.linkedQuoteStatus}
      )`);
    }

    if (filters.search) {
      const pattern = `%${filters.search.trim()}%`;
      predicates.push(sql`(
        ${inboundOrderRecords.id} ilike ${pattern}
        or ${inboundOrderRecords.externalReference} ilike ${pattern}
        or ${inboundOrderRecords.sourceLabel} ilike ${pattern}
        or ${inboundOrderRecords.reviewRequiredReason} ilike ${pattern}
        or ${inboundOrderRecords.rawPayloadJson}::text ilike ${pattern}
        or ${inboundOrderRecords.normalizedPayloadJson}::text ilike ${pattern}
        or ${inboundOrderRecords.extractedCustomerJson}::text ilike ${pattern}
        or ${inboundOrderRecords.extractedOrderJson}::text ilike ${pattern}
        or exists (
          select 1 from inbound_order_records as review
          left join inbound_order_files as original on original.organization_id = review.organization_id
            and original.id = review.purchase_order_source_file_id
          left join orders as linked_order on linked_order.organization_id = review.organization_id
            and linked_order.id = coalesce(review.created_order_id, nullif(review.normalized_payload_json->>'attachedOrderId', ''))
          where review.organization_id = ${organizationId} and review.purchase_order_email_id = ${inboundOrderRecords.id}
            and (original.source_filename ilike ${pattern} or linked_order.order_number::text ilike ${pattern} or linked_order.po_number ilike ${pattern})
        )
        or exists (
          select 1 from ${customers}
          where ${customers.organizationId} = ${organizationId}
            and ${customers.id} = ${inboundOrderRecords.matchedCustomerId}
            and (${customers.companyName} ilike ${pattern} or ${customers.email} ilike ${pattern})
        )
        or exists (
          select 1 from ${customerContacts}
          where ${customerContacts.organizationId} = ${organizationId}
            and ${customerContacts.id} = ${inboundOrderRecords.matchedContactId}
            and (
              ${customerContacts.firstName} ilike ${pattern}
              or ${customerContacts.lastName} ilike ${pattern}
              or concat_ws(' ', ${customerContacts.firstName}, ${customerContacts.lastName}) ilike ${pattern}
              or ${customerContacts.email} ilike ${pattern}
            )
        )
        or exists (
          select 1 from ${inboundOrderLineItems}
          left join ${products}
            on ${products.organizationId} = ${organizationId}
            and ${products.id} = ${inboundOrderLineItems.productId}
          where ${inboundOrderLineItems.organizationId} = ${organizationId}
            and ${inboundOrderLineItems.inboundRecordId} = ${inboundOrderRecords.id}
            and (
              ${inboundOrderLineItems.productNameRaw} ilike ${pattern}
              or ${inboundOrderLineItems.description} ilike ${pattern}
              or ${inboundOrderLineItems.rawLineJson}::text ilike ${pattern}
              or ${inboundOrderLineItems.normalizedLineJson}::text ilike ${pattern}
              or ${products.name} ilike ${pattern}
              or ${products.description} ilike ${pattern}
              or ${products.aiParsingDescription} ilike ${pattern}
            )
        )
        or exists (
          select 1 from ${inboundOrderReviewSnapshots}
          where ${inboundOrderReviewSnapshots.organizationId} = ${organizationId}
            and ${inboundOrderReviewSnapshots.inboundRecordId} = ${inboundOrderRecords.id}
            and ${inboundOrderReviewSnapshots.payloadJson}::text ilike ${pattern}
        )
        or exists (
          select 1 from ${inboundOrderParseAttempts}
          where ${inboundOrderParseAttempts.organizationId} = ${organizationId}
            and ${inboundOrderParseAttempts.inboundOrderRecordId} = ${inboundOrderRecords.id}
            and (
              ${inboundOrderParseAttempts.parsedDraft}::text ilike ${pattern}
              or ${inboundOrderParseAttempts.rawResponse}::text ilike ${pattern}
              or ${inboundOrderParseAttempts.repairedResponse}::text ilike ${pattern}
            )
        )
      )`);
    }

    const customerSort = sql<string>`lower(coalesce(
      (select ${customers.companyName} from ${customers}
        where ${customers.organizationId} = ${organizationId}
          and ${customers.id} = ${inboundOrderRecords.matchedCustomerId}
        limit 1),
      ${inboundOrderRecords.extractedCustomerJson}->>'companyName',
      ${inboundOrderRecords.extractedCustomerJson}->>'name',
      ${inboundOrderRecords.rawPayloadJson}#>>'{sender,name}',
      ''
    ))`;
    const subjectSort = sql<string>`lower(coalesce(
      ${inboundOrderRecords.rawPayloadJson}->>'subject',
      ${inboundOrderRecords.normalizedPayloadJson}->>'subject',
      ${inboundOrderRecords.sourceLabel},
      ''
    ))`;
    const dueDateSort = sql<string>`coalesce(
      (select ${inboundOrderReviewSnapshots.payloadJson}#>>'{reviewedOrderJson,dueDate}'
        from ${inboundOrderReviewSnapshots}
        where ${inboundOrderReviewSnapshots.organizationId} = ${organizationId}
          and ${inboundOrderReviewSnapshots.inboundRecordId} = ${inboundOrderRecords.id}
        order by ${inboundOrderReviewSnapshots.createdAt} desc
        limit 1),
      ${inboundOrderRecords.extractedOrderJson}->>'dueDate',
      ${inboundOrderRecords.normalizedPayloadJson}->>'dueDate'
    )`;
    const orderBy = filters.sort === "received_asc"
      ? [asc(inboundOrderRecords.receivedAt), asc(inboundOrderRecords.createdAt)]
      : filters.sort === "customer_asc"
        ? [asc(customerSort), desc(inboundOrderRecords.receivedAt)]
        : filters.sort === "customer_desc"
          ? [desc(customerSort), desc(inboundOrderRecords.receivedAt)]
          : filters.sort === "subject_asc"
            ? [asc(subjectSort), desc(inboundOrderRecords.receivedAt)]
            : filters.sort === "subject_desc"
              ? [desc(subjectSort), desc(inboundOrderRecords.receivedAt)]
              : filters.sort === "due_date_asc"
                ? [sql`${dueDateSort} asc nulls last`, desc(inboundOrderRecords.receivedAt)]
                : filters.sort === "due_date_desc"
                  ? [sql`${dueDateSort} desc nulls last`, desc(inboundOrderRecords.receivedAt)]
                  : [desc(inboundOrderRecords.receivedAt), desc(inboundOrderRecords.createdAt)];

    return this.dbInstance
      .select({ ...getTableColumns(inboundOrderRecords), ...inboundQueueProjection() })
      .from(inboundOrderRecords)
      .where(and(...predicates))
      .orderBy(...orderBy)
      .limit(filters.limit)
      .offset(filters.offset);
  }

  async getInboundOrderCounts(organizationId: string): Promise<InboundOrderQueueSummary> {
    return this.getQueueSummary(organizationId);
  }

  async getQueueSummary(organizationId: string): Promise<InboundOrderQueueSummary> {
    const bucket = inboundQueueBucketSql();
    const [summary] = await this.dbInstance
      .select({
        needsReview: sql<number>`count(*) filter (where ${bucket} = 'needs_review')`,
        waitingOnCustomer: sql<number>`count(*) filter (where ${bucket} = 'waiting')`,
        readyReviewed: sql<number>`count(*) filter (where ${bucket} = 'ready')`,
        convertedSubmitted: sql<number>`count(*) filter (where ${bucket} = 'converted')`,
        rejectedTerminal: sql<number>`count(*) filter (where ${bucket} = 'rejected')`,
        ignored: sql<number>`count(*) filter (where ${bucket} = 'ignored')`,
        withWarnings: sql<number>`count(*) filter (where ${inboundQueueHasIssueSql()})`,
      })
      .from(inboundOrderRecords)
      .where(and(eq(inboundOrderRecords.organizationId, organizationId), isNull(inboundOrderRecords.purchaseOrderEmailId)));

    return {
      needsReview: Number(summary?.needsReview ?? 0),
      waitingOnCustomer: Number(summary?.waitingOnCustomer ?? 0),
      readyReviewed: Number(summary?.readyReviewed ?? 0),
      convertedSubmitted: Number(summary?.convertedSubmitted ?? 0),
      rejectedTerminal: Number(summary?.rejectedTerminal ?? 0),
      ignored: Number(summary?.ignored ?? 0),
      withWarnings: Number(summary?.withWarnings ?? 0),
    };
  }

  async listEmailIgnoreRules(organizationId: string): Promise<InboundEmailIgnoreRule[]> {
    return this.dbInstance
      .select()
      .from(inboundEmailIgnoreRules)
      .where(eq(inboundEmailIgnoreRules.organizationId, organizationId))
      .orderBy(desc(inboundEmailIgnoreRules.enabled), asc(inboundEmailIgnoreRules.ruleType), asc(inboundEmailIgnoreRules.ruleValue));
  }

  async listEnabledEmailIgnoreRules(organizationId: string): Promise<InboundEmailIgnoreRule[]> {
    return this.dbInstance
      .select()
      .from(inboundEmailIgnoreRules)
      .where(and(eq(inboundEmailIgnoreRules.organizationId, organizationId), eq(inboundEmailIgnoreRules.enabled, true)))
      .orderBy(asc(inboundEmailIgnoreRules.ruleType), asc(inboundEmailIgnoreRules.ruleValue));
  }

  async getEmailIgnoreRuleByTypeValue(args: {
    organizationId: string;
    ruleType: InboundEmailIgnoreRuleType;
    ruleValue: string;
  }): Promise<InboundEmailIgnoreRule | null> {
    const [rule] = await this.dbInstance
      .select()
      .from(inboundEmailIgnoreRules)
      .where(and(
        eq(inboundEmailIgnoreRules.organizationId, args.organizationId),
        eq(inboundEmailIgnoreRules.ruleType, args.ruleType),
        eq(inboundEmailIgnoreRules.ruleValue, args.ruleValue),
      ))
      .limit(1);
    return rule ?? null;
  }

  async createEmailIgnoreRule(values: CreateInboundEmailIgnoreRuleValues): Promise<InboundEmailIgnoreRule> {
    const ruleValue = values.ruleValue.trim();
    const [created] = await this.dbInstance
      .insert(inboundEmailIgnoreRules)
      .values({
        organizationId: values.organizationId,
        enabled: values.enabled ?? true,
        ruleType: values.ruleType,
        ruleValue,
        notes: values.notes ?? null,
        createdByUserId: values.createdByUserId ?? null,
      })
      .onConflictDoUpdate({
        target: [
          inboundEmailIgnoreRules.organizationId,
          inboundEmailIgnoreRules.ruleType,
          inboundEmailIgnoreRules.ruleValue,
        ],
        set: {
          enabled: values.enabled ?? true,
          notes: values.notes ?? null,
          updatedAt: new Date(),
        },
      })
      .returning();

    if (!created) throw new Error("Failed to create inbound email ignore rule");
    return created;
  }

  async updateEmailIgnoreRule(args: {
    organizationId: string;
    id: string;
    ruleType?: InboundEmailIgnoreRuleType;
    ruleValue?: string;
    enabled?: boolean;
    notes?: string | null;
  }): Promise<InboundEmailIgnoreRule | null> {
    const patch: Partial<typeof inboundEmailIgnoreRules.$inferInsert> = { updatedAt: new Date() };
    if (args.ruleType) patch.ruleType = args.ruleType;
    if (typeof args.ruleValue === "string") patch.ruleValue = args.ruleValue.trim();
    if (typeof args.enabled === "boolean") patch.enabled = args.enabled;
    if (args.notes !== undefined) patch.notes = args.notes;

    const [updated] = await this.dbInstance
      .update(inboundEmailIgnoreRules)
      .set(patch)
      .where(and(eq(inboundEmailIgnoreRules.organizationId, args.organizationId), eq(inboundEmailIgnoreRules.id, args.id)))
      .returning();
    return updated ?? null;
  }

  async deleteEmailIgnoreRule(organizationId: string, id: string): Promise<InboundEmailIgnoreRule | null> {
    const [deleted] = await this.dbInstance
      .delete(inboundEmailIgnoreRules)
      .where(and(eq(inboundEmailIgnoreRules.organizationId, organizationId), eq(inboundEmailIgnoreRules.id, id)))
      .returning();
    return deleted ?? null;
  }

  async recordEmailIgnoreRuleMatch(ruleId: string): Promise<void> {
    await this.dbInstance
      .update(inboundEmailIgnoreRules)
      .set({
        matchCount: sql`${inboundEmailIgnoreRules.matchCount} + 1`,
        lastMatchedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(inboundEmailIgnoreRules.id, ruleId));
  }

  async listEmailTrustRules(organizationId: string): Promise<InboundEmailTrustRule[]> {
    return this.dbInstance
      .select()
      .from(inboundEmailTrustRules)
      .where(eq(inboundEmailTrustRules.organizationId, organizationId))
      .orderBy(desc(inboundEmailTrustRules.enabled), asc(inboundEmailTrustRules.ruleType), asc(inboundEmailTrustRules.ruleValue));
  }

  async listEnabledEmailTrustRules(organizationId: string): Promise<InboundEmailTrustRule[]> {
    return this.dbInstance
      .select()
      .from(inboundEmailTrustRules)
      .where(and(eq(inboundEmailTrustRules.organizationId, organizationId), eq(inboundEmailTrustRules.enabled, true)))
      .orderBy(asc(inboundEmailTrustRules.ruleType), asc(inboundEmailTrustRules.ruleValue));
  }

  async createEmailTrustRule(values: CreateInboundEmailTrustRuleValues): Promise<InboundEmailTrustRule> {
    const ruleValue = values.ruleValue.trim();
    const [created] = await this.dbInstance
      .insert(inboundEmailTrustRules)
      .values({
        organizationId: values.organizationId,
        enabled: values.enabled ?? true,
        ruleType: values.ruleType,
        ruleValue,
        notes: values.notes ?? null,
        createdByUserId: values.createdByUserId ?? null,
      })
      .onConflictDoUpdate({
        target: [
          inboundEmailTrustRules.organizationId,
          inboundEmailTrustRules.ruleType,
          inboundEmailTrustRules.ruleValue,
        ],
        set: {
          enabled: values.enabled ?? true,
          ...(values.enabled === false ? { allowedDomainIgnoreId: null } : {}),
          notes: values.notes ?? null,
          updatedAt: new Date(),
        },
      })
      .returning();

    if (!created) throw new Error("Failed to create inbound email trust rule");
    return created;
  }

  async setSenderException(organizationId: string, actorUserId: string, input: SenderConflict) {
    return this.dbInstance.transaction(async tx => {
      const ignores = await tx.select().from(inboundEmailIgnoreRules).where(and(
        eq(inboundEmailIgnoreRules.organizationId, organizationId), eq(inboundEmailIgnoreRules.id, input.ignoreId))).for("update");
      const trusts = await tx.select().from(inboundEmailTrustRules).where(and(
        eq(inboundEmailTrustRules.organizationId, organizationId), eq(inboundEmailTrustRules.id, input.trustId))).for("update");
      const pair = senderConflict(input.sender, ignores, trusts);
      if (!pair || pair.domain !== input.domain) return null;
      if (pair.allowed === input.allowed) return pair;
      await tx.update(inboundEmailTrustRules).set({
        allowedDomainIgnoreId: input.allowed ? pair.ignoreId : null, updatedAt: new Date(),
      }).where(and(eq(inboundEmailTrustRules.organizationId, organizationId), eq(inboundEmailTrustRules.id, pair.trustId)));
      const result = { ...pair, allowed: input.allowed };
      await tx.insert(auditLogs).values({
        organizationId, userId: actorUserId, actionType: "inbound_sender_exception", entityType: "inbound_email_trust_rule",
        entityId: pair.trustId, description: input.allowed ? "Allowed exact sender through domain ignore." : "Removed sender exception.",
        oldValues: pair, newValues: result,
      });
      return result;
    });
  }

  async updateEmailTrustRule(args: {
    organizationId: string;
    id: string;
    ruleType?: InboundEmailTrustRuleType;
    ruleValue?: string;
    enabled?: boolean;
    notes?: string | null;
  }): Promise<InboundEmailTrustRule | null> {
    const patch: PgUpdateSetSource<typeof inboundEmailTrustRules> = { updatedAt: new Date() };
    if (args.enabled === false || args.ruleType || args.ruleValue !== undefined) {
      patch.allowedDomainIgnoreId = sql`case when ${args.enabled === false}
        or ${inboundEmailTrustRules.ruleType} <> ${args.ruleType ?? inboundEmailTrustRules.ruleType}
        or ${inboundEmailTrustRules.ruleValue} <> ${args.ruleValue?.trim() ?? inboundEmailTrustRules.ruleValue}
        then null else ${inboundEmailTrustRules.allowedDomainIgnoreId} end`;
    }
    if (args.ruleType) patch.ruleType = args.ruleType;
    if (typeof args.ruleValue === "string") patch.ruleValue = args.ruleValue.trim();
    if (typeof args.enabled === "boolean") patch.enabled = args.enabled;
    if ("notes" in args) patch.notes = args.notes ?? null;

    const [updated] = await this.dbInstance
      .update(inboundEmailTrustRules)
      .set(patch)
      .where(and(eq(inboundEmailTrustRules.organizationId, args.organizationId), eq(inboundEmailTrustRules.id, args.id)))
      .returning();
    return updated ?? null;
  }

  async deleteEmailTrustRule(organizationId: string, id: string): Promise<InboundEmailTrustRule | null> {
    const [deleted] = await this.dbInstance
      .delete(inboundEmailTrustRules)
      .where(and(eq(inboundEmailTrustRules.organizationId, organizationId), eq(inboundEmailTrustRules.id, id)))
      .returning();
    return deleted ?? null;
  }

  async recordEmailTrustRuleMatch(ruleId: string): Promise<void> {
    await this.dbInstance
      .update(inboundEmailTrustRules)
      .set({
        matchCount: sql`${inboundEmailTrustRules.matchCount} + 1`,
        lastMatchedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(inboundEmailTrustRules.id, ruleId));
  }

  async createAttachmentClassificationRule(values: CreateInboundAttachmentClassificationRuleValues): Promise<InboundAttachmentClassificationRule> {
    const matchValue = values.matchValue.trim();
    if (!matchValue) throw new Error("Attachment classification rule match value is required");
    const [created] = await this.dbInstance
      .insert(inboundAttachmentClassificationRules)
      .values({
        organizationId: values.organizationId,
        customerId: values.customerId ?? null,
        senderDomain: values.senderDomain?.trim().toLowerCase() || null,
        matchType: values.matchType,
        matchValue,
        classification: values.classification,
        enabled: values.enabled ?? true,
        createdByUserId: values.createdByUserId ?? null,
      })
      .returning();

    if (!created) throw new Error("Failed to create inbound attachment classification rule");
    return created;
  }

  async listEnabledAttachmentClassificationRules(args: {
    organizationId: string;
    customerId?: string | null;
    senderDomain?: string | null;
  }): Promise<InboundAttachmentClassificationRule[]> {
    const filters = [
      eq(inboundAttachmentClassificationRules.organizationId, args.organizationId),
      eq(inboundAttachmentClassificationRules.enabled, true),
    ];
    const scopedFilters = [];
    if (args.customerId) scopedFilters.push(eq(inboundAttachmentClassificationRules.customerId, args.customerId));
    if (args.senderDomain) scopedFilters.push(eq(inboundAttachmentClassificationRules.senderDomain, args.senderDomain.trim().toLowerCase()));
    if (scopedFilters.length === 0) return [];

    return this.dbInstance
      .select()
      .from(inboundAttachmentClassificationRules)
      .where(and(...filters, scopedFilters.length === 1 ? scopedFilters[0] : or(...scopedFilters)))
      .orderBy(desc(inboundAttachmentClassificationRules.updatedAt));
  }

  async recordAttachmentClassificationRuleMatch(ruleId: string): Promise<void> {
    await this.dbInstance
      .update(inboundAttachmentClassificationRules)
      .set({
        matchCount: sql`${inboundAttachmentClassificationRules.matchCount} + 1`,
        lastMatchedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(inboundAttachmentClassificationRules.id, ruleId));
  }

  async resolveCustomerIdForSender(organizationId: string, email: string | null, domain: string | null): Promise<string | null> {
    const normalizedEmail = email?.trim().toLowerCase() || null;
    const normalizedDomain = domain?.trim().toLowerCase() || null;
    if (normalizedEmail) {
      const [linkedContact] = await this.dbInstance
        .select({ customerId: customerContactLinks.customerId })
        .from(customerContacts)
        .innerJoin(customerContactLinks, eq(customerContactLinks.contactId, customerContacts.id))
        .where(and(
          eq(customerContacts.organizationId, organizationId),
          eq(customerContactLinks.organizationId, organizationId),
          eq(customerContacts.status, "active"),
          eq(customerContactLinks.status, "active"),
          sql`lower(${customerContacts.email}) = ${normalizedEmail}`,
        ))
        .limit(1);
      if (linkedContact?.customerId) return linkedContact.customerId;

      const [legacyContact] = await this.dbInstance
        .select({ customerId: customerContacts.customerId })
        .from(customerContacts)
        .where(and(
          eq(customerContacts.organizationId, organizationId),
          eq(customerContacts.status, "active"),
          sql`lower(${customerContacts.email}) = ${normalizedEmail}`,
        ))
        .limit(1);
      if (legacyContact?.customerId) return legacyContact.customerId;

      const [customerMatch] = await this.dbInstance
        .select({ customerId: customers.id })
        .from(customers)
        .where(and(
          eq(customers.organizationId, organizationId),
          sql`lower(${customers.email}) = ${normalizedEmail}`,
        ))
        .limit(1);
      if (customerMatch?.customerId) return customerMatch.customerId;
    }

    if (normalizedDomain && !isPublicFreeEmailDomain(normalizedDomain)) {
      const [customerDomainMatch] = await this.dbInstance
        .select({ customerId: customers.id })
        .from(customers)
        .where(and(
          eq(customers.organizationId, organizationId),
          sql`lower(split_part(${customers.email}, '@', 2)) = ${normalizedDomain}`,
        ))
        .limit(1);
      if (customerDomainMatch?.customerId) return customerDomainMatch.customerId;

      const [linkedDomainContact] = await this.dbInstance
        .select({ customerId: customerContactLinks.customerId })
        .from(customerContacts)
        .innerJoin(customerContactLinks, eq(customerContactLinks.contactId, customerContacts.id))
        .where(and(
          eq(customerContacts.organizationId, organizationId),
          eq(customerContactLinks.organizationId, organizationId),
          eq(customerContacts.status, "active"),
          eq(customerContactLinks.status, "active"),
          sql`lower(split_part(${customerContacts.email}, '@', 2)) = ${normalizedDomain}`,
        ))
        .limit(1);
      if (linkedDomainContact?.customerId) return linkedDomainContact.customerId;
    }

    return null;
  }

  async senderEmailMatchesCustomerContact(organizationId: string, email: string): Promise<boolean> {
    const normalized = email.trim().toLowerCase();
    if (!normalized) return false;
    const [match] = await this.dbInstance
      .select({ id: customerContacts.id })
      .from(customerContacts)
      .where(and(
        eq(customerContacts.organizationId, organizationId),
        sql`lower(${customerContacts.email}) = ${normalized}`,
        eq(customerContacts.status, "active"),
      ))
      .limit(1);
    return Boolean(match);
  }

  async senderDomainMatchesCustomerDomain(organizationId: string, domain: string): Promise<boolean> {
    const normalized = domain.trim().toLowerCase();
    if (!normalized) return false;
    if (isPublicFreeEmailDomain(normalized)) return false;
    const [customerMatch] = await this.dbInstance
      .select({ id: customers.id })
      .from(customers)
      .where(and(
        eq(customers.organizationId, organizationId),
        sql`lower(split_part(${customers.email}, '@', 2)) = ${normalized}`,
      ))
      .limit(1);
    if (customerMatch) return true;
    const [contactMatch] = await this.dbInstance
      .select({ id: customerContacts.id })
      .from(customerContacts)
      .where(and(
        eq(customerContacts.organizationId, organizationId),
        sql`lower(split_part(${customerContacts.email}, '@', 2)) = ${normalized}`,
        eq(customerContacts.status, "active"),
      ))
      .limit(1);
    return Boolean(contactMatch);
  }

  async getEmailPullDiagnostics(args: {
    organizationId: string;
    subject?: string | null;
    limit?: number;
  }): Promise<InboundEmailPullDiagnosticsRaw> {
    const limit = Math.max(1, Math.min(50, Math.round(Number(args.limit ?? 20))));
    const subject = args.subject?.trim() || null;
    const subjectPattern = subject ? `%${subject}%` : null;

    const mailboxes = await this.dbInstance
      .select({
        id: inboundEmailMailboxes.id,
        provider: inboundEmailMailboxes.provider,
        name: inboundEmailMailboxes.name,
        emailAddress: inboundEmailMailboxes.emailAddress,
        enabled: inboundEmailMailboxes.enabled,
        isDefault: inboundEmailMailboxes.isDefault,
        lastPulledAt: inboundEmailMailboxes.lastPulledAt,
        lastPullStatus: inboundEmailMailboxes.lastPullStatus,
        lastPullError: inboundEmailMailboxes.lastPullError,
        settingsJson: inboundEmailMailboxes.settingsJson,
      })
      .from(inboundEmailMailboxes)
      .where(eq(inboundEmailMailboxes.organizationId, args.organizationId))
      .orderBy(desc(inboundEmailMailboxes.enabled), asc(inboundEmailMailboxes.emailAddress));

    const ignoreRules = await this.listEmailIgnoreRules(args.organizationId);

    const recentCreatedRecords = await this.dbInstance
      .select({
        id: inboundOrderRecords.id,
        sourceId: inboundOrderRecords.sourceId,
        sourceRecordId: inboundOrderRecords.sourceRecordId,
        sourceMessageId: inboundOrderRecords.sourceMessageId,
        status: inboundOrderRecords.status,
        reviewOutcome: inboundOrderRecords.reviewOutcome,
        externalReference: inboundOrderRecords.externalReference,
        idempotencyKey: inboundOrderRecords.idempotencyKey,
        receivedAt: inboundOrderRecords.receivedAt,
        archivedAt: inboundOrderRecords.archivedAt,
        createdAt: inboundOrderRecords.createdAt,
        subject: sql<string | null>`coalesce(${inboundOrderRecords.rawPayloadJson}->>'subject', ${inboundOrderRecords.normalizedPayloadJson}->>'subject', ${inboundOrderRecords.extractedOrderJson}->>'subject', ${inboundOrderRecords.externalReference})`,
        senderName: sql<string | null>`coalesce(${inboundOrderRecords.rawPayloadJson}->'sender'->>'name', ${inboundOrderRecords.normalizedPayloadJson}->'sender'->>'name')`,
        senderEmail: sql<string | null>`coalesce(${inboundOrderRecords.rawPayloadJson}->'sender'->>'email', ${inboundOrderRecords.normalizedPayloadJson}->'sender'->>'email')`,
        mailboxEmail: sql<string | null>`coalesce(${inboundOrderRecords.rawPayloadJson}->'mailbox'->>'emailAddress', ${inboundOrderRecords.normalizedPayloadJson}->'source'->>'mailboxEmail')`,
        sourceThreadId: sql<string | null>`coalesce(${inboundOrderRecords.rawPayloadJson}->>'threadId', ${inboundOrderRecords.normalizedPayloadJson}->'source'->>'threadId')`,
        attachmentCount: sql<number>`(
          select count(*)::int
          from ${inboundOrderFiles}
          where ${inboundOrderFiles.organizationId} = ${inboundOrderRecords.organizationId}
            and ${inboundOrderFiles.inboundRecordId} = ${inboundOrderRecords.id}
        )`,
        rawAttachmentCount: sql<number>`case when jsonb_typeof(${inboundOrderRecords.rawPayloadJson}->'attachments') = 'array' then jsonb_array_length(${inboundOrderRecords.rawPayloadJson}->'attachments') else 0 end`,
        rawAttachmentMetadata: sql<unknown>`case when jsonb_typeof(${inboundOrderRecords.rawPayloadJson}->'attachments') = 'array' then ${inboundOrderRecords.rawPayloadJson}->'attachments' else '[]'::jsonb end`,
        normalizedAttachmentCount: sql<number>`case when jsonb_typeof(${inboundOrderRecords.normalizedPayloadJson}->'attachments') = 'array' then jsonb_array_length(${inboundOrderRecords.normalizedPayloadJson}->'attachments') else 0 end`,
        bodyText: sql<string | null>`coalesce(${inboundOrderRecords.rawPayloadJson}->>'bodyText', ${inboundOrderRecords.normalizedPayloadJson}->>'bodyText', ${inboundOrderRecords.extractedOrderJson}->>'bodyText')`,
        bodyHtml: sql<string | null>`coalesce(${inboundOrderRecords.rawPayloadJson}->>'bodyHtml', ${inboundOrderRecords.normalizedPayloadJson}->>'bodyHtml')`,
      })
      .from(inboundOrderRecords)
      .where(and(
        eq(inboundOrderRecords.organizationId, args.organizationId),
        eq(inboundOrderRecords.sourceType, "email"),
        sql`coalesce(${inboundOrderRecords.reviewOutcome}, '') <> 'deleted'`,
        sql`coalesce(${inboundOrderRecords.reviewOutcome}, '') <> 'rejected'`,
        sql`${inboundOrderRecords.status} <> 'terminal'`,
        sql`${inboundOrderRecords.status} <> 'submitted'`,
        sql`${inboundOrderRecords.archivedAt} is null`,
        sql`${inboundOrderRecords.createdQuoteId} is null`,
        sql`${inboundOrderRecords.createdOrderId} is null`,
      ))
      .orderBy(desc(inboundOrderRecords.createdAt))
      .limit(limit);

    const recentFiles = await this.dbInstance
      .select({
        id: inboundOrderFiles.id,
        inboundRecordId: inboundOrderFiles.inboundRecordId,
        fileRecordId: inboundOrderFiles.fileRecordId,
        sourceFilename: inboundOrderFiles.sourceFilename,
        role: inboundOrderFiles.role,
        mimeType: inboundOrderFiles.mimeType,
        sizeBytes: inboundOrderFiles.sizeBytes,
        status: inboundOrderFiles.status,
        providerAttachmentId: inboundOrderFiles.providerAttachmentId,
        providerMessageId: inboundOrderFiles.providerMessageId,
        contentDisposition: inboundOrderFiles.contentDisposition,
        metadataJson: inboundOrderFiles.metadataJson,
        reviewNotes: inboundOrderFiles.reviewNotes,
        createdAt: inboundOrderFiles.createdAt,
      })
      .from(inboundOrderFiles)
      .innerJoin(inboundOrderRecords, eq(inboundOrderFiles.inboundRecordId, inboundOrderRecords.id))
      .where(and(eq(inboundOrderFiles.organizationId, args.organizationId), eq(inboundOrderRecords.sourceType, "email")))
      .orderBy(desc(inboundOrderFiles.createdAt))
      .limit(limit);

    const recentFailedDiagnostics = await this.dbInstance
      .select({
        eventId: inboundOrderEvents.id,
        inboundRecordId: inboundOrderEvents.inboundRecordId,
        eventType: inboundOrderEvents.eventType,
        message: inboundOrderEvents.message,
        metadataJson: inboundOrderEvents.metadataJson,
        createdAt: inboundOrderEvents.createdAt,
      })
      .from(inboundOrderEvents)
      .innerJoin(inboundOrderRecords, eq(inboundOrderEvents.inboundRecordId, inboundOrderRecords.id))
      .where(and(
        eq(inboundOrderEvents.organizationId, args.organizationId),
        eq(inboundOrderRecords.sourceType, "email"),
        sql`${inboundOrderEvents.eventType} in ('email.attachment_failed')`,
      ))
      .orderBy(desc(inboundOrderEvents.createdAt))
      .limit(limit);

    const recentPullDiagnostics = await this.dbInstance
      .select({
        eventId: inboundOrderEvents.id,
        inboundRecordId: inboundOrderEvents.inboundRecordId,
        eventType: inboundOrderEvents.eventType,
        message: inboundOrderEvents.message,
        metadataJson: inboundOrderEvents.metadataJson,
        createdAt: inboundOrderEvents.createdAt,
        recordSubject: sql<string | null>`coalesce(${inboundOrderRecords.rawPayloadJson}->>'subject', ${inboundOrderRecords.normalizedPayloadJson}->>'subject', ${inboundOrderRecords.extractedOrderJson}->>'subject', ${inboundOrderRecords.externalReference})`,
      })
      .from(inboundOrderEvents)
      .innerJoin(inboundOrderRecords, eq(inboundOrderEvents.inboundRecordId, inboundOrderRecords.id))
      .where(and(
        eq(inboundOrderEvents.organizationId, args.organizationId),
        eq(inboundOrderRecords.sourceType, "email"),
        sql`${inboundOrderEvents.eventType} in ('email.attachment_ingestion_diagnostics', 'email.attachment_failed', 'email.attachment_stored', 'attachment_ingestion_call_started', 'attachment_ingestion_call_completed', 'attachment_ingestion_call_failed', 'email.manual_reprocess_started', 'email.manual_reprocess_source_refreshed', 'email.manual_reprocess_completed', 'email.manual_reprocess_failed', 'email.thread_candidate_created', 'email.thread_source_refreshed')`,
      ))
      .orderBy(desc(inboundOrderEvents.createdAt))
      .limit(limit);

    const recentIgnoredDiagnostics = await this.dbInstance
      .select({
        id: inboundOrderRecords.id,
        sourceRecordId: inboundOrderRecords.sourceRecordId,
        sourceMessageId: inboundOrderRecords.sourceMessageId,
        status: inboundOrderRecords.status,
        reviewOutcome: inboundOrderRecords.reviewOutcome,
        externalReference: inboundOrderRecords.externalReference,
        receivedAt: inboundOrderRecords.receivedAt,
        archivedAt: inboundOrderRecords.archivedAt,
        createdAt: inboundOrderRecords.createdAt,
        subject: sql<string | null>`coalesce(${inboundOrderRecords.rawPayloadJson}->>'subject', ${inboundOrderRecords.normalizedPayloadJson}->>'subject', ${inboundOrderRecords.extractedOrderJson}->>'subject', ${inboundOrderRecords.externalReference})`,
      })
      .from(inboundOrderRecords)
      .where(and(
        eq(inboundOrderRecords.organizationId, args.organizationId),
        eq(inboundOrderRecords.sourceType, "email"),
        sql`(${inboundOrderRecords.status} = 'ignored' or ${inboundOrderRecords.reviewOutcome} = 'ignored')`,
      ))
      .orderBy(desc(inboundOrderRecords.createdAt))
      .limit(limit);

    const subjectRecords = subjectPattern
      ? await this.dbInstance
        .select({
          id: inboundOrderRecords.id,
          sourceId: inboundOrderRecords.sourceId,
          sourceRecordId: inboundOrderRecords.sourceRecordId,
          sourceMessageId: inboundOrderRecords.sourceMessageId,
          status: inboundOrderRecords.status,
          reviewOutcome: inboundOrderRecords.reviewOutcome,
          externalReference: inboundOrderRecords.externalReference,
          idempotencyKey: inboundOrderRecords.idempotencyKey,
          payloadHash: inboundOrderRecords.payloadHash,
          duplicateScore: inboundOrderRecords.duplicateScore,
          receivedAt: inboundOrderRecords.receivedAt,
          archivedAt: inboundOrderRecords.archivedAt,
          createdAt: inboundOrderRecords.createdAt,
          subject: sql<string | null>`coalesce(${inboundOrderRecords.rawPayloadJson}->>'subject', ${inboundOrderRecords.normalizedPayloadJson}->>'subject', ${inboundOrderRecords.extractedOrderJson}->>'subject', ${inboundOrderRecords.externalReference})`,
          senderName: sql<string | null>`coalesce(${inboundOrderRecords.rawPayloadJson}->'sender'->>'name', ${inboundOrderRecords.normalizedPayloadJson}->'sender'->>'name')`,
          senderEmail: sql<string | null>`coalesce(${inboundOrderRecords.rawPayloadJson}->'sender'->>'email', ${inboundOrderRecords.normalizedPayloadJson}->'sender'->>'email')`,
          mailboxEmail: sql<string | null>`coalesce(${inboundOrderRecords.rawPayloadJson}->'mailbox'->>'emailAddress', ${inboundOrderRecords.normalizedPayloadJson}->'source'->>'mailboxEmail')`,
          sourceThreadId: sql<string | null>`coalesce(${inboundOrderRecords.rawPayloadJson}->>'threadId', ${inboundOrderRecords.normalizedPayloadJson}->'source'->>'threadId')`,
          attachmentCount: sql<number>`(
            select count(*)::int
            from ${inboundOrderFiles}
            where ${inboundOrderFiles.organizationId} = ${inboundOrderRecords.organizationId}
              and ${inboundOrderFiles.inboundRecordId} = ${inboundOrderRecords.id}
          )`,
          rawAttachmentCount: sql<number>`case when jsonb_typeof(${inboundOrderRecords.rawPayloadJson}->'attachments') = 'array' then jsonb_array_length(${inboundOrderRecords.rawPayloadJson}->'attachments') else 0 end`,
          rawAttachmentMetadata: sql<unknown>`case when jsonb_typeof(${inboundOrderRecords.rawPayloadJson}->'attachments') = 'array' then ${inboundOrderRecords.rawPayloadJson}->'attachments' else '[]'::jsonb end`,
          normalizedAttachmentCount: sql<number>`case when jsonb_typeof(${inboundOrderRecords.normalizedPayloadJson}->'attachments') = 'array' then jsonb_array_length(${inboundOrderRecords.normalizedPayloadJson}->'attachments') else 0 end`,
          bodyText: sql<string | null>`coalesce(${inboundOrderRecords.rawPayloadJson}->>'bodyText', ${inboundOrderRecords.normalizedPayloadJson}->>'bodyText', ${inboundOrderRecords.extractedOrderJson}->>'bodyText')`,
          bodyHtml: sql<string | null>`coalesce(${inboundOrderRecords.rawPayloadJson}->>'bodyHtml', ${inboundOrderRecords.normalizedPayloadJson}->>'bodyHtml')`,
        })
        .from(inboundOrderRecords)
        .where(and(
          eq(inboundOrderRecords.organizationId, args.organizationId),
          eq(inboundOrderRecords.sourceType, "email"),
          sql`(
            ${inboundOrderRecords.externalReference} ilike ${subjectPattern}
            or ${inboundOrderRecords.sourceLabel} ilike ${subjectPattern}
            or ${inboundOrderRecords.sourceRecordId} ilike ${subjectPattern}
            or ${inboundOrderRecords.sourceMessageId} ilike ${subjectPattern}
            or ${inboundOrderRecords.rawPayloadJson}::text ilike ${subjectPattern}
            or ${inboundOrderRecords.normalizedPayloadJson}::text ilike ${subjectPattern}
            or ${inboundOrderRecords.extractedOrderJson}::text ilike ${subjectPattern}
          )`,
        ))
        .orderBy(desc(inboundOrderRecords.createdAt))
        .limit(limit)
      : [];

    const subjectFiles = subjectPattern
      ? await this.dbInstance
        .select({
          id: inboundOrderFiles.id,
          inboundRecordId: inboundOrderFiles.inboundRecordId,
          sourceFilename: inboundOrderFiles.sourceFilename,
          role: inboundOrderFiles.role,
          mimeType: inboundOrderFiles.mimeType,
          sizeBytes: inboundOrderFiles.sizeBytes,
          status: inboundOrderFiles.status,
          fileRecordId: inboundOrderFiles.fileRecordId,
          providerAttachmentId: inboundOrderFiles.providerAttachmentId,
          providerMessageId: inboundOrderFiles.providerMessageId,
          contentDisposition: inboundOrderFiles.contentDisposition,
          metadataJson: inboundOrderFiles.metadataJson,
          reviewNotes: inboundOrderFiles.reviewNotes,
          createdAt: inboundOrderFiles.createdAt,
          recordSubject: sql<string | null>`coalesce(${inboundOrderRecords.rawPayloadJson}->>'subject', ${inboundOrderRecords.normalizedPayloadJson}->>'subject', ${inboundOrderRecords.extractedOrderJson}->>'subject', ${inboundOrderRecords.externalReference})`,
        })
        .from(inboundOrderFiles)
        .innerJoin(inboundOrderRecords, eq(inboundOrderFiles.inboundRecordId, inboundOrderRecords.id))
        .where(and(
          eq(inboundOrderFiles.organizationId, args.organizationId),
          eq(inboundOrderRecords.sourceType, "email"),
          sql`(
            ${inboundOrderFiles.sourceFilename} ilike ${subjectPattern}
            or ${inboundOrderFiles.providerMessageId} ilike ${subjectPattern}
            or ${inboundOrderFiles.providerAttachmentId} ilike ${subjectPattern}
            or ${inboundOrderFiles.reviewNotes} ilike ${subjectPattern}
            or ${inboundOrderFiles.metadataJson}::text ilike ${subjectPattern}
            or ${inboundOrderRecords.externalReference} ilike ${subjectPattern}
            or ${inboundOrderRecords.rawPayloadJson}::text ilike ${subjectPattern}
            or ${inboundOrderRecords.normalizedPayloadJson}::text ilike ${subjectPattern}
          )`,
        ))
        .orderBy(desc(inboundOrderFiles.createdAt))
        .limit(limit)
      : [];

    const subjectPullDiagnostics = subjectPattern
      ? await this.dbInstance
        .select({
          eventId: inboundOrderEvents.id,
          inboundRecordId: inboundOrderEvents.inboundRecordId,
          eventType: inboundOrderEvents.eventType,
          message: inboundOrderEvents.message,
          metadataJson: inboundOrderEvents.metadataJson,
          createdAt: inboundOrderEvents.createdAt,
          recordSubject: sql<string | null>`coalesce(${inboundOrderRecords.rawPayloadJson}->>'subject', ${inboundOrderRecords.normalizedPayloadJson}->>'subject', ${inboundOrderRecords.extractedOrderJson}->>'subject', ${inboundOrderRecords.externalReference})`,
        })
        .from(inboundOrderEvents)
        .innerJoin(inboundOrderRecords, eq(inboundOrderEvents.inboundRecordId, inboundOrderRecords.id))
        .where(and(
          eq(inboundOrderEvents.organizationId, args.organizationId),
          eq(inboundOrderRecords.sourceType, "email"),
          sql`${inboundOrderEvents.eventType} in ('email.attachment_ingestion_diagnostics', 'email.attachment_failed', 'email.attachment_stored', 'attachment_ingestion_call_started', 'attachment_ingestion_call_completed', 'attachment_ingestion_call_failed', 'email.manual_reprocess_started', 'email.manual_reprocess_source_refreshed', 'email.manual_reprocess_completed', 'email.manual_reprocess_failed', 'email.thread_candidate_created', 'email.thread_source_refreshed')`,
          sql`(
            ${inboundOrderRecords.externalReference} ilike ${subjectPattern}
            or ${inboundOrderRecords.sourceLabel} ilike ${subjectPattern}
            or ${inboundOrderRecords.sourceRecordId} ilike ${subjectPattern}
            or ${inboundOrderRecords.sourceMessageId} ilike ${subjectPattern}
            or ${inboundOrderRecords.rawPayloadJson}::text ilike ${subjectPattern}
            or ${inboundOrderRecords.normalizedPayloadJson}::text ilike ${subjectPattern}
            or ${inboundOrderRecords.extractedOrderJson}::text ilike ${subjectPattern}
          )`,
        ))
        .orderBy(desc(inboundOrderEvents.createdAt))
        .limit(Math.max(limit, 50))
      : [];

    return {
      mailboxes,
      ignoreRules,
      recentCreatedRecords,
      recentFiles,
      recentFailedDiagnostics,
      recentPullDiagnostics,
      recentIgnoredDiagnostics,
      subjectRecords,
      subjectFiles,
      subjectPullDiagnostics,
    };
  }

  async getInboundOrder(organizationId: string, inboundRecordId: string): Promise<InboundOrderRecord | null> {
    return this.getRecord(organizationId, inboundRecordId);
  }

  async getRecord(organizationId: string, inboundRecordId: string): Promise<InboundQueueRecord | null> {
    const [record] = await this.dbInstance
      .select({ ...getTableColumns(inboundOrderRecords), ...inboundQueueProjection() })
      .from(inboundOrderRecords)
      .where(
        and(
          eq(inboundOrderRecords.organizationId, organizationId),
          eq(inboundOrderRecords.id, inboundRecordId),
        ),
      )
      .limit(1);

    return record ?? null;
  }

  async getSource(organizationId: string, sourceId: string): Promise<InboundOrderSource | null> {
    const [source] = await this.dbInstance
      .select()
      .from(inboundOrderSources)
      .where(
        and(
          eq(inboundOrderSources.organizationId, organizationId),
          eq(inboundOrderSources.id, sourceId),
        ),
      )
      .limit(1);

    return source ?? null;
  }

  async listLineItems(organizationId: string, inboundRecordId: string): Promise<InboundOrderLineItem[]> {
    return this.dbInstance
      .select()
      .from(inboundOrderLineItems)
      .where(
        and(
          eq(inboundOrderLineItems.organizationId, organizationId),
          eq(inboundOrderLineItems.inboundRecordId, inboundRecordId),
        ),
      )
      .orderBy(asc(inboundOrderLineItems.sortOrder), asc(inboundOrderLineItems.createdAt));
  }

  async listFiles(organizationId: string, inboundRecordId: string): Promise<InboundOrderFile[]> {
    const childRecords = await this.listCombinedChildRecords(organizationId, inboundRecordId);
    const recordIds = [inboundRecordId, ...childRecords.map((record) => record.id)];
    return this.dbInstance
      .select()
      .from(inboundOrderFiles)
      .where(
        and(
          eq(inboundOrderFiles.organizationId, organizationId),
          inArray(inboundOrderFiles.inboundRecordId, recordIds),
        ),
      )
      .orderBy(asc(inboundOrderFiles.createdAt));
  }

  async listPurchaseOrderReviews(organizationId: string, emailId: string): Promise<InboundPurchaseOrderReview[]> {
    const rows = await this.dbInstance.select({
      id: inboundOrderRecords.id, sourceFileId: inboundOrderRecords.purchaseOrderSourceFileId,
      filename: inboundOrderFiles.sourceFilename, orderId: orders.id, orderNumber: orders.orderNumber,
      purpose: sql<string>`${inboundOrderRecords.normalizedPayloadJson}->>'purchaseOrderReviewPurpose'`,
    }).from(inboundOrderRecords)
      .innerJoin(inboundOrderFiles, and(eq(inboundOrderFiles.id, inboundOrderRecords.purchaseOrderSourceFileId), eq(inboundOrderFiles.organizationId, organizationId)))
      .leftJoin(orders, and(eq(orders.id, sql`coalesce(${inboundOrderRecords.createdOrderId}, nullif(${inboundOrderRecords.normalizedPayloadJson}->>'attachedOrderId', ''))`), eq(orders.organizationId, organizationId)))
      .where(and(eq(inboundOrderRecords.organizationId, organizationId), eq(inboundOrderRecords.purchaseOrderEmailId, emailId)))
      .orderBy(asc(inboundOrderRecords.createdAt), asc(inboundOrderRecords.id));
    return rows.map(row => ({ ...row, sourceFileId: row.sourceFileId!, purpose: row.purpose === "revision" ? "revision" : "order",
      orderNumber: row.orderNumber == null ? null : String(row.orderNumber) }));
  }

  async openPurchaseOrderReview(args: { organizationId: string; emailId: string; fileId: string; actorUserId: string; purpose: "order" | "revision" }) {
    return this.badgeTransaction(async tx => {
      const { organizationId, emailId, fileId, actorUserId } = args;
      const email = await this.lockEvidence(organizationId, emailId, tx);
      if (!email || email.sourceType !== "email" || email.purchaseOrderEmailId || email.normalizedPayloadJson.combinedParentRecordId) {
        throw new InboundEvidenceConflictError("Open the original inbound email to review a PO attachment.");
      }
      const repository = new InboundOrdersRepository(tx as unknown as typeof db);
      const existing = (await repository.listPurchaseOrderReviews(organizationId, emailId)).find(review => review.sourceFileId === fileId);
      const files = await repository.listFiles(organizationId, emailId);
      const parentFingerprint = fingerprintInboundEmailEvidence(email, files);
      if (existing) {
        if (args.purpose === 'revision' && existing.purpose === 'order' && !existing.orderId) {
          const review = await repository.lockEvidence(organizationId, existing.id, tx);
          if (!review || review.createdOrderId || review.createdQuoteId || review.status === 'processing') {
            throw new InboundEvidenceConflictError("The PO review is already being submitted. Refresh before changing its purpose.");
          }
          await tx.update(inboundOrderRecords).set({
            normalizedPayloadJson: { ...review.normalizedPayloadJson, purchaseOrderReviewPurpose: 'revision',
              purchaseOrderParentEvidenceFingerprint: parentFingerprint },
            updatedAt: new Date(),
          }).where(and(eq(inboundOrderRecords.organizationId, organizationId), eq(inboundOrderRecords.id, review.id)));
          await tx.insert(inboundOrderEvents).values({ organizationId, inboundRecordId: review.id, actorType: 'user', actorUserId,
            eventType: 'purchase_order_review.reclassified', message: 'Staff chose to attach this PO as a revision to an existing Order.' });
          return { reviewId: existing.id, orderId: null, purpose: 'revision' as const, created: false };
        }
        return { reviewId: existing.id, orderId: existing.orderId, purpose: existing.purpose, created: false };
      }
      const usable = (file: InboundOrderFile) => Boolean(file.fileRecordId) && ["available", "linked"].includes(file.status)
        && !["blocked_file_type", "scan_pending", "quarantined", "pending_trust"].includes(String(file.metadataJson.attachmentState));
      const selected = files.find(file => file.id === fileId && file.inboundRecordId === emailId);
      if (!selected || !usable(selected) || !/\.(pdf|docx|txt|csv)$/i.test(selected.sourceFilename ?? "")) {
        throw new InboundEvidenceConflictError("Select an available PO document stored with this email.");
      }
      if (email.createdOrderId && selected.createdOrderAttachmentId) {
        const original = await repository.getRecord(organizationId, emailId);
        if (original?.classifiedPurchaseOrderCount && !original.pendingPurchaseOrders?.some(file => file.sourceFileId === fileId)
          && selected.role === 'po') {
          throw new InboundEvidenceConflictError("This source PO is already linked to the Order entered from the email.");
        }
      }
      const evidence = getManualInboundEvidence(email);
      const classification = selected.metadataJson.attachmentClassification as { source?: string; classification?: string } | undefined;
      if (args.purpose === "order" && classification?.source === "manual_override" && classification.classification === "REFERENCE") {
        throw new InboundEvidenceConflictError("This file is marked as supporting evidence. Reclassify it as a PO before starting a separate order.");
      }
      const savedDraft = (await repository.listReviewSnapshots(organizationId, emailId)).find(snapshot =>
        (snapshot.payloadJson.metadata as Record<string, unknown> | undefined)?.snapshotKind === "editable_review_draft");
      const form = inboundOrderReviewDraftPayloadSchema.safeParse(savedDraft?.payloadJson);
      const customer = form.success ? form.data.reviewedCustomerJson : null;
      const [review] = await tx.insert(inboundOrderRecords).values({
        organizationId, purchaseOrderEmailId: emailId, purchaseOrderSourceFileId: fileId, sourceType: "email",
        sourceLabel: selected.sourceFilename?.slice(0, 255) ?? email.sourceLabel,
        sourceTrustLevel: email.sourceTrustLevel, status: "needs_review", requiresHumanDecision: true,
        matchedCustomerId: customer?.selectedCustomerSource === "staff_selected" ? customer.selectedCustomerId : email.matchedCustomerId,
        matchedContactId: customer?.selectedContactSource === "staff_selected" ? customer.selectedContactId : email.matchedContactId,
        receivedAt: email.receivedAt,
        normalizedPayloadJson: {
          purchaseOrderReviewPurpose: args.purpose,
          purchaseOrderParentEvidenceFingerprint: parentFingerprint,
        },
        rawPayloadJson: { subject: evidence.subject, bodyText: evidence.bodyText, notes: evidence.notes,
          ...(typeof email.rawPayloadJson.bodyHtml === "string" && { bodyHtml: email.rawPayloadJson.bodyHtml }),
          sender: { name: evidence.senderName, email: evidence.senderEmail } },
      }).returning({ id: inboundOrderRecords.id });
      const available = files.filter(file => usable(file) && (file.id === fileId || (args.purpose === "order"
        && file.inboundRecordId === emailId && file.role !== "po" && file.metadataJson.poCandidate !== true)));
      await tx.insert(inboundOrderFiles).values(available.map(file => ({
        organizationId, inboundRecordId: review.id, fileRecordId: file.fileRecordId,
        sourceFilename: file.sourceFilename, mimeType: file.mimeType, sizeBytes: file.sizeBytes, checksum: file.checksum,
        status: "available" as const, role: file.id === fileId ? "po" as const : file.role,
        contentDisposition: file.contentDisposition,
        metadataJson: { ...file.metadataJson, purchaseOrderReviewOriginalFileId: file.id },
      })));
      await tx.insert(inboundOrderEvents).values({
        organizationId, inboundRecordId: review.id, actorType: "user", actorUserId,
        eventType: "purchase_order_review.opened", toStatus: "needs_review",
        message: "Staff opened a separate review from this PO attachment.",
        metadataJson: { emailId, fileId, purpose: args.purpose },
      });
      // The first detail GET is read-only. Publish the exact evidence version
      // before staff can apply this document to an existing Order.
      await this.synchronizeEvidence(organizationId, review.id, tx);
      return { reviewId: review.id, orderId: null, purpose: args.purpose, created: true };
    });
  }

  private async resolvePurchaseOrderEmailEvidence(tx: typeof db, child: InboundOrderRecord, actorUserId: string | null | undefined) {
    if (!child.purchaseOrderEmailId) return;
    const repository = new InboundOrdersRepository(tx);
    const parent = await repository.getRecord(child.organizationId, child.purchaseOrderEmailId);
    if (!parent) return;
    stageInboundQueueTransition({ organizationId: parent.organizationId, recordId: parent.id, origin: 'staff', reviewChanged: true });
    if (parent.pendingPurchaseOrders?.length || !parent.documentOrderCount || parent.hasUnresolvedAttachments
      || ['ignored', 'rejected', 'deleted'].includes(parent.reviewOutcome ?? '')) return;
    const files = await repository.listFiles(parent.organizationId, parent.id);
    try { await assertInboundImportComplete(tx, parent, files); }
    catch (error) { if (error instanceof InboundEvidenceConflictError) return; throw error; }
    const fingerprint = fingerprintInboundEmailEvidence(parent, files);
    if (child.normalizedPayloadJson.purchaseOrderParentEvidenceFingerprint !== fingerprint) return;
    if (parent.hasNewEvidence) {
      const resolution = parent.normalizedPayloadJson.evidenceResolution as { fingerprint?: string; at?: string } | undefined;
      if (resolution?.fingerprint) {
        const previouslyResolvedAt = resolution.at ? Date.parse(resolution.at) : NaN;
        const reviews = await repository.listPurchaseOrderReviews(parent.organizationId, parent.id);
        const linkedDocumentIds = new Set(reviews.filter(review => review.orderId).map(review => review.sourceFileId));
        const newerDocuments = new Set(files.filter(file => linkedDocumentIds.has(file.id)
          && file.createdAt.getTime() > previouslyResolvedAt).map(file => file.id));
        // A document-level action cannot also resolve new email text, an
        // edited earlier document, or any unrelated material.
        if (fingerprintWithoutInboundDocuments(parent, files, newerDocuments) !== resolution.fingerprint) return;
      } else {
        const siblings = await tx.select({ source: inboundOrderRecords.purchaseOrderSourceFileId, metadata: inboundOrderRecords.normalizedPayloadJson })
          .from(inboundOrderRecords).where(and(eq(inboundOrderRecords.organizationId, parent.organizationId),
            eq(inboundOrderRecords.purchaseOrderEmailId, parent.id)));
        const reviewLinks = await repository.listPurchaseOrderReviews(parent.organizationId, parent.id);
        if (reviewLinks.some(review => review.orderId &&
          siblings.find(sibling => sibling.source === review.sourceFileId)?.metadata.purchaseOrderParentEvidenceFingerprint !== fingerprint)) return;
      }
    }
    await tx.update(inboundOrderRecords).set({
      normalizedPayloadJson: { ...parent.normalizedPayloadJson, evidenceFingerprint: fingerprint, unresolvedEvidenceFingerprint: null,
        evidenceResolution: { kind: 'order', fingerprint, actorUserId, at: new Date().toISOString() } },
      status: 'submitted', reviewOutcome: 'order_created', requiresHumanDecision: false, reviewRequiredReason: null, updatedAt: new Date(),
    }).where(and(eq(inboundOrderRecords.organizationId, parent.organizationId), eq(inboundOrderRecords.id, parent.id)));
  }

  async listCombinedChildRecords(organizationId: string, parentRecordId: string): Promise<InboundOrderRecord[]> {
    return this.dbInstance
      .select()
      .from(inboundOrderRecords)
      .where(and(
        eq(inboundOrderRecords.organizationId, organizationId),
        sql`${inboundOrderRecords.normalizedPayloadJson}->>'combinedParentRecordId' = ${parentRecordId}`,
      ))
      .orderBy(asc(inboundOrderRecords.receivedAt), asc(inboundOrderRecords.createdAt));
  }

  async combineRecords(args: {
    organizationId: string;
    primaryRecordId: string;
    childRecordIds: string[];
    actorUserId: string;
    combinedSources: Array<Record<string, unknown>>;
  }): Promise<InboundOrderRecord | null> {
    return this.badgeTransaction(async (tx) => {
      const now = new Date();
      await this.lockEvidence(args.organizationId, args.primaryRecordId, tx);
      const [primary] = await tx
        .select()
        .from(inboundOrderRecords)
        .where(and(
          eq(inboundOrderRecords.organizationId, args.organizationId),
          eq(inboundOrderRecords.id, args.primaryRecordId),
        ))
        .limit(1);
      if (!primary) return null;

      const normalizedPayloadJson = {
        ...(primary.normalizedPayloadJson ?? {}),
        combinedSources: args.combinedSources,
        combinedSourceCount: args.combinedSources.length,
        reparseRecommended: true,
      };
      const [updatedPrimary] = await tx
        .update(inboundOrderRecords)
        .set({
          status: "needs_review",
          reviewOutcome: null,
          requiresHumanDecision: true,
          reviewRequiredReason: `Combined from ${args.combinedSources.length} inbound emails. Reparse recommended before conversion.`,
          normalizedPayloadJson,
          archivedAt: null,
          updatedAt: now,
        })
        .where(and(eq(inboundOrderRecords.organizationId, args.organizationId), eq(inboundOrderRecords.id, args.primaryRecordId)))
        .returning();
      stageInboundQueueTransition({ organizationId: args.organizationId, recordId: args.primaryRecordId,
        previousStatus: primary.status, nextStatus: updatedPrimary?.status, origin: 'staff' });

      await tx.insert(inboundOrderEvents).values({
        organizationId: args.organizationId,
        inboundRecordId: args.primaryRecordId,
        actorUserId: args.actorUserId,
        actorType: "user",
        eventType: "combine.completed",
        fromStatus: primary.status,
        toStatus: "needs_review",
        message: `Combined ${args.combinedSources.length} inbound emails into this job. Reparse recommended.`,
        metadataJson: { sourceRecordIds: [args.primaryRecordId, ...args.childRecordIds] },
      });

      for (const childRecordId of args.childRecordIds) {
        const [child] = await tx
          .select()
          .from(inboundOrderRecords)
          .where(and(eq(inboundOrderRecords.organizationId, args.organizationId), eq(inboundOrderRecords.id, childRecordId)))
          .limit(1);
        if (!child) continue;
        await tx.update(inboundOrderRecords).set({
          status: "ignored",
          reviewOutcome: "merged",
          archivedAt: now,
          normalizedPayloadJson: {
            ...(child.normalizedPayloadJson ?? {}),
            combinedParentRecordId: args.primaryRecordId,
            combinedAt: now.toISOString(),
          },
          updatedAt: now,
        }).where(and(eq(inboundOrderRecords.organizationId, args.organizationId), eq(inboundOrderRecords.id, childRecordId)));
        stageInboundQueueTransition({ organizationId: args.organizationId, recordId: childRecordId,
          previousStatus: child.status, nextStatus: 'ignored', origin: 'staff' });
        await tx.insert(inboundOrderEvents).values({
          organizationId: args.organizationId,
          inboundRecordId: childRecordId,
          actorUserId: args.actorUserId,
          actorType: "user",
          eventType: "combine.merged_into_parent",
          fromStatus: child.status,
          toStatus: "ignored",
          message: `Merged into inbound job ${args.primaryRecordId}.`,
          metadataJson: { parentRecordId: args.primaryRecordId },
        });
      }
      await this.synchronizeEvidence(args.organizationId, args.primaryRecordId, tx);
      return updatedPrimary ?? null;
    });
  }

  async getFile(organizationId: string, inboundRecordId: string, fileId: string): Promise<InboundOrderFile | null> {
    return (await this.listFiles(organizationId, inboundRecordId)).find((file) => file.id === fileId) ?? null;
  }

  async findFileByProviderAttachment(args: {
    organizationId: string;
    inboundRecordId: string;
    providerMessageId: string;
    providerAttachmentId: string;
  }): Promise<InboundOrderFile | null> {
    const [file] = await this.dbInstance
      .select()
      .from(inboundOrderFiles)
      .where(and(
        eq(inboundOrderFiles.organizationId, args.organizationId),
        eq(inboundOrderFiles.inboundRecordId, args.inboundRecordId),
        eq(inboundOrderFiles.providerMessageId, args.providerMessageId),
        eq(inboundOrderFiles.providerAttachmentId, args.providerAttachmentId),
      ))
      .limit(1);
    return file ?? null;
  }

  async updateFile(args: {
    organizationId: string;
    inboundRecordId: string;
    fileId: string;
    patch: Partial<typeof inboundOrderFiles.$inferInsert>;
  }, executor: any = this.dbInstance): Promise<InboundOrderFile | null> {
    return executor.transaction(async (tx: any) => {
      if (!await this.lockEvidence(args.organizationId, args.inboundRecordId, tx)) return null;
      const before = await this.synchronizeEvidenceAndParent(args.organizationId, args.inboundRecordId, tx);
      const repository = new InboundOrdersRepository(tx);
      const childRecords = await repository.listCombinedChildRecords(args.organizationId, args.inboundRecordId);
      const accessibleRecordIds = [args.inboundRecordId, ...childRecords.map((record) => record.id)];
      const [updated] = await tx
        .update(inboundOrderFiles)
        .set({ ...args.patch, updatedAt: new Date() })
        .where(and(
          eq(inboundOrderFiles.organizationId, args.organizationId),
          eq(inboundOrderFiles.id, args.fileId),
          inArray(inboundOrderFiles.inboundRecordId, accessibleRecordIds),
        ))
        .returning();
      if (updated) {
        const after = await this.synchronizeEvidenceAndParent(args.organizationId, args.inboundRecordId, tx);
        const classification = updated.metadataJson.attachmentClassification as { source?: string; classification?: string } | undefined;
        const previousResolution = before.record.normalizedPayloadJson.evidenceResolution as { kind?: string; fingerprint?: string } | undefined;
        const isolatedNewDocument = previousResolution?.kind === 'order'
          && previousResolution.fingerprint === fingerprintWithoutInboundDocuments(before.record, before.files, new Set([updated.id]));
        if ((!before.record.hasNewEvidence || isolatedNewDocument) && !before.record.purchaseOrderEmailId
          && before.record.pendingPurchaseOrders?.some(file => file.sourceFileId === updated.id)
          && classification?.source === 'manual_override' && ['REFERENCE', 'OTHER', 'IGNORE_INLINE'].includes(classification.classification ?? '')
          && !after.record.pendingPurchaseOrders?.length && !after.record.hasUnresolvedAttachments && after.record.documentOrderCount) {
          // This specific classification was the last unresolved document. Preserve the
          // existing Order links and acknowledge only the evidence this edit changed.
          try {
            await assertInboundImportComplete(tx, after.record, after.files);
            await tx.update(inboundOrderRecords).set({
              status: 'submitted', reviewOutcome: 'order_created', requiresHumanDecision: false, reviewRequiredReason: null,
              normalizedPayloadJson: { ...after.record.normalizedPayloadJson, unresolvedEvidenceFingerprint: null,
                evidenceResolution: { kind: 'order', fingerprint: after.fingerprint, actorUserId: updated.metadataJson.attachmentClassificationUpdatedByUserId, at: new Date().toISOString() } },
            }).where(and(eq(inboundOrderRecords.organizationId, args.organizationId), eq(inboundOrderRecords.id, args.inboundRecordId)));
          } catch (error) { if (!(error instanceof InboundEvidenceConflictError)) throw error; }
        }
      }
      return updated ?? null;
    });
  }

  async createFile(values: CreateInboundOrderFileValues, executor: any = this.dbInstance): Promise<InboundOrderFile> {
    return executor.transaction(async (tx: any) => {
      if (!await this.lockEvidence(values.organizationId, values.inboundRecordId, tx)) throw new InboundEvidenceConflictError("Inbound record not found for this organization.");
      await this.synchronizeEvidenceAndParent(values.organizationId, values.inboundRecordId, tx);
      if (values.providerMessageId && values.providerAttachmentId) {
        const [existing] = await tx.select().from(inboundOrderFiles).where(and(
          eq(inboundOrderFiles.organizationId, values.organizationId), eq(inboundOrderFiles.inboundRecordId, values.inboundRecordId),
          eq(inboundOrderFiles.providerMessageId, values.providerMessageId), eq(inboundOrderFiles.providerAttachmentId, values.providerAttachmentId),
        )).limit(1);
        if (existing) return existing;
      }
      const [created] = await tx
        .insert(inboundOrderFiles)
        .values(values)
        .returning();
      if (!created) throw new Error("Failed to create inbound order file");
      await this.synchronizeEvidenceAndParent(values.organizationId, values.inboundRecordId, tx);
      return created;
    });
  }

  async listWarnings(organizationId: string, inboundRecordId: string): Promise<InboundOrderWarning[]> {
    return this.dbInstance
      .select()
      .from(inboundOrderWarnings)
      .where(
        and(
          eq(inboundOrderWarnings.organizationId, organizationId),
          eq(inboundOrderWarnings.inboundRecordId, inboundRecordId),
        ),
      )
      .orderBy(
        sql`case ${inboundOrderWarnings.severity}
          when 'blocking' then 0
          when 'warning' then 1
          when 'info' then 2
          else 3
        end`,
        asc(inboundOrderWarnings.createdAt),
      );
  }

  async listDecisionFlags(organizationId: string, inboundRecordId: string): Promise<InboundOrderDecisionFlag[]> {
    return this.dbInstance
      .select()
      .from(inboundOrderDecisionFlags)
      .where(
        and(
          eq(inboundOrderDecisionFlags.organizationId, organizationId),
          eq(inboundOrderDecisionFlags.inboundRecordId, inboundRecordId),
        ),
      )
      .orderBy(
        sql`case ${inboundOrderDecisionFlags.status}
          when 'open' then 0
          when 'accepted' then 1
          when 'overridden' then 2
          when 'dismissed' then 3
          else 4
        end`,
        asc(inboundOrderDecisionFlags.createdAt),
      );
  }

  async listEvents(organizationId: string, inboundRecordId: string): Promise<InboundOrderEvent[]> {
    return this.dbInstance
      .select()
      .from(inboundOrderEvents)
      .where(
        and(
          eq(inboundOrderEvents.organizationId, organizationId),
          eq(inboundOrderEvents.inboundRecordId, inboundRecordId),
        ),
      )
      .orderBy(desc(inboundOrderEvents.createdAt));
  }

  async listReviewSnapshots(
    organizationId: string,
    inboundRecordId: string,
  ): Promise<InboundOrderReviewSnapshot[]> {
    return this.dbInstance
      .select()
      .from(inboundOrderReviewSnapshots)
      .where(
        and(
          eq(inboundOrderReviewSnapshots.organizationId, organizationId),
          eq(inboundOrderReviewSnapshots.inboundRecordId, inboundRecordId),
        ),
      )
      .orderBy(desc(inboundOrderReviewSnapshots.createdAt));
  }

  async getLatestReviewSnapshot(
    organizationId: string,
    inboundRecordId: string,
  ): Promise<InboundOrderReviewSnapshot | null> {
    const [snapshot] = await this.dbInstance
      .select()
      .from(inboundOrderReviewSnapshots)
      .where(
        and(
          eq(inboundOrderReviewSnapshots.organizationId, organizationId),
          eq(inboundOrderReviewSnapshots.inboundRecordId, inboundRecordId),
        ),
      )
      .orderBy(desc(inboundOrderReviewSnapshots.createdAt))
      .limit(1);

    return snapshot ?? null;
  }

  async releaseParseOperation(organizationId:string,inboundRecordId:string,operationId:string):Promise<void>{
    await this.dbInstance.transaction(async tx => {
      const record=await this.lockEvidence(organizationId,inboundRecordId,tx);
      if(!record)return;
      if(readInboundParseOperation(record.normalizedPayloadJson?.activeParseOperation)?.id !== operationId)return;
      await tx.update(inboundOrderRecords).set({normalizedPayloadJson:{...record.normalizedPayloadJson,activeParseOperation:null}})
        .where(and(eq(inboundOrderRecords.organizationId,organizationId),eq(inboundOrderRecords.id,inboundRecordId)));
    });
  }

  async listParseAttempts(organizationId: string, inboundRecordId: string): Promise<InboundOrderParseAttempt[]> {
    return this.dbInstance
      .select()
      .from(inboundOrderParseAttempts)
      .where(
        and(
          eq(inboundOrderParseAttempts.organizationId, organizationId),
          eq(inboundOrderParseAttempts.inboundOrderRecordId, inboundRecordId),
        ),
      )
      .orderBy(desc(inboundOrderParseAttempts.createdAt));
  }

  async getLatestParseAttempt(
    organizationId: string,
    inboundRecordId: string,
  ): Promise<InboundOrderParseAttempt | null> {
    const [attempt] = await this.dbInstance
      .select()
      .from(inboundOrderParseAttempts)
      .where(
        and(
          eq(inboundOrderParseAttempts.organizationId, organizationId),
          eq(inboundOrderParseAttempts.inboundOrderRecordId, inboundRecordId),
        ),
      )
      .orderBy(desc(inboundOrderParseAttempts.createdAt))
      .limit(1);

    return attempt ?? null;
  }

  async createParseAttempt(values: CreateInboundOrderParseAttemptValues): Promise<InboundOrderParseAttempt> {
    const [attempt] = await this.dbInstance
      .insert(inboundOrderParseAttempts)
      .values(values)
      .returning();

    if (!attempt) {
      throw new Error("Failed to create inbound order parse attempt");
    }

    return attempt;
  }

  async getQuote(organizationId: string, quoteId: string): Promise<Quote | null> {
    const [quote] = await this.dbInstance
      .select()
      .from(quotes)
      .where(
        and(
          eq(quotes.organizationId, organizationId),
          eq(quotes.id, quoteId),
        ),
      )
      .limit(1);

    return quote ?? null;
  }

  async searchCustomers(organizationId: string, search: string | null, limit: number, options?: { exactEmail?: boolean; exactCompanyName?: boolean }): Promise<InboundCustomerSearchResult[]> {
    const predicates = [
      eq(customers.organizationId, organizationId),
      sql`coalesce(${customers.status}, 'active') not in ('archived', 'superseded')`,
    ];
    const trimmed = search?.trim();

    if ((options?.exactEmail || options?.exactCompanyName) && !trimmed) return [];
    if (trimmed && options?.exactEmail) {
      predicates.push(sql`lower(btrim(${customers.email})) = ${trimmed.toLowerCase()}`);
    } else if (trimmed && options?.exactCompanyName) {
      predicates.push(sql`lower(regexp_replace(btrim(${customers.companyName}), '[[:space:]]+', ' ', 'g')) = ${trimmed.toLowerCase().replace(/\s+/g, " ")}`);
    } else if (trimmed) {
      const pattern = `%${trimmed}%`;
      predicates.push(sql`(
        ${customers.companyName} ilike ${pattern}
        or ${customers.email} ilike ${pattern}
        or ${customers.phone} ilike ${pattern}
        or ${customers.notes} ilike ${pattern}
        or exists (
          select 1
          from ${customerContactLinks}
          join ${customerContacts} on ${customerContacts.id} = ${customerContactLinks.contactId}
          where ${customerContactLinks.customerId} = ${customers.id}
            and ${customerContactLinks.status} = 'active'
            and ${customerContacts.status} = 'active'
            and (
              ${customerContacts.firstName} ilike ${pattern}
              or ${customerContacts.lastName} ilike ${pattern}
              or ${customerContacts.email} ilike ${pattern}
              or ${customerContacts.phone} ilike ${pattern}
              or ${customerContacts.mobile} ilike ${pattern}
            )
        )
      )`);
    }

    return this.dbInstance
      .select({
        id: customers.id,
        companyName: customers.companyName,
        email: customers.email,
        phone: customers.phone,
        status: customers.status,
      })
      .from(customers)
      .where(and(...predicates))
      .orderBy(asc(customers.companyName), asc(customers.createdAt))
      .limit(limit);
  }

  async searchCustomerContacts(
    organizationId: string,
    customerId: string | null,
    search: string | null,
    limit: number,
    options?: { exactEmail?: boolean; exactFullName?: boolean },
  ): Promise<InboundContactSearchResult[]> {
    const predicates = [
      eq(customers.organizationId, organizationId),
      eq(customerContacts.organizationId, organizationId),
      eq(customerContactLinks.organizationId, organizationId),
      eq(customerContactLinks.status, "active"),
    ];
    if (customerId) predicates.push(eq(customerContactLinks.customerId, customerId));
    const trimmed = search?.trim();

    if ((options?.exactEmail || options?.exactFullName) && !trimmed) return [];
    if (options?.exactEmail || options?.exactFullName) {
      predicates.push(eq(customerContacts.status, "active"), sql`coalesce(${customers.status}, 'active') not in ('archived', 'superseded')`);
    }
    if (trimmed && options?.exactEmail) {
      predicates.push(sql`lower(btrim(${customerContacts.email})) = ${trimmed.toLowerCase()}`);
    } else if (trimmed && options?.exactFullName) {
      predicates.push(sql`lower(regexp_replace(btrim(${customerContacts.firstName} || ' ' || ${customerContacts.lastName}), '[[:space:]]+', ' ', 'g')) = ${trimmed.toLowerCase().replace(/\s+/g, " ")}`);
    } else if (trimmed) {
      const pattern = `%${trimmed}%`;
      predicates.push(sql`(
        ${customerContacts.firstName} ilike ${pattern}
        or ${customerContacts.lastName} ilike ${pattern}
        or ${customerContacts.email} ilike ${pattern}
        or ${customerContacts.phone} ilike ${pattern}
        or ${customerContacts.mobile} ilike ${pattern}
      )`);
    }

    return this.dbInstance
      .select({
        id: customerContacts.id,
        customerId: customerContactLinks.customerId,
        firstName: customerContacts.firstName,
        lastName: customerContacts.lastName,
        name: sql<string>`trim(${customerContacts.firstName} || ' ' || ${customerContacts.lastName})`,
        email: customerContacts.email,
        phone: customerContacts.phone,
        mobile: customerContacts.mobile,
        isPrimary: customerContactLinks.isPrimary,
      })
      .from(customerContactLinks)
      .innerJoin(customerContacts, eq(customerContactLinks.contactId, customerContacts.id))
      .innerJoin(customers, eq(customerContactLinks.customerId, customers.id))
      .where(and(...predicates))
      .orderBy(sql`case when ${customerContactLinks.isPrimary} then 0 else 1 end`, asc(customerContacts.lastName), asc(customerContacts.firstName))
      .limit(limit);
  }

  async searchActiveProducts(
    organizationId: string,
    search: string | null,
    limit: number,
  ): Promise<InboundProductSearchResult[]> {
    const predicates = [
      eq(products.organizationId, organizationId),
      eq(products.isActive, true),
    ];
    const trimmed = search?.trim();

    if (trimmed) {
      const pattern = `%${trimmed}%`;
      predicates.push(sql`(
        ${products.name} ilike ${pattern}
        or ${products.description} ilike ${pattern}
        or ${products.category} ilike ${pattern}
        or ${products.aiParsingDescription} ilike ${pattern}
      )`);
    }

    return this.dbInstance
      .select({
        id: products.id,
        name: products.name,
        description: products.description,
        category: products.category,
        pricingMode: products.pricingMode,
        pbv2ActiveTreeVersionId: products.pbv2ActiveTreeVersionId,
        isActive: products.isActive,
      })
      .from(products)
      .where(and(...predicates))
      .orderBy(asc(products.name), asc(products.createdAt))
      .limit(limit);
  }

  async getCustomer(organizationId: string, customerId: string): Promise<Customer | null> {
    const [customer] = await this.dbInstance
      .select()
      .from(customers)
      .where(and(eq(customers.organizationId, organizationId), eq(customers.id, customerId)))
      .limit(1);

    return customer ?? null;
  }

  async getContactForCustomer(
    organizationId: string,
    customerId: string,
    contactId: string,
  ): Promise<CustomerContact | null> {
    const [contact] = await this.dbInstance
      .select({
        id: customerContacts.id,
        customerId: customerContactLinks.customerId,
        organizationId: customerContacts.organizationId,
        firstName: customerContacts.firstName,
        lastName: customerContacts.lastName,
        title: customerContacts.title,
        email: customerContacts.email,
        phone: customerContacts.phone,
        mobile: customerContacts.mobile,
        isPrimary: customerContactLinks.isPrimary,
        status: customerContacts.status,
        street1: customerContacts.street1,
        street2: customerContacts.street2,
        city: customerContacts.city,
        state: customerContacts.state,
        postalCode: customerContacts.postalCode,
        country: customerContacts.country,
        externalSource: customerContacts.externalSource,
        externalSourceId: customerContacts.externalSourceId,
        externalSourceType: customerContacts.externalSourceType,
        internalNotes: customerContacts.internalNotes,
        flags: customerContacts.flags,
        createdAt: customerContacts.createdAt,
        updatedAt: customerContacts.updatedAt,
      })
      .from(customerContactLinks)
      .innerJoin(customerContacts, eq(customerContactLinks.contactId, customerContacts.id))
      .innerJoin(customers, eq(customerContactLinks.customerId, customers.id))
      .where(
        and(
          eq(customers.organizationId, organizationId),
          eq(customerContactLinks.customerId, customerId),
          eq(customerContactLinks.status, "active"),
          eq(customerContacts.id, contactId),
        ),
      )
      .limit(1);

    return contact ?? null;
  }

  async getContact(organizationId: string, contactId: string): Promise<CustomerContact | null> {
    const [contact] = await this.dbInstance.select().from(customerContacts)
      .where(and(eq(customerContacts.organizationId, organizationId), eq(customerContacts.id, contactId)))
      .limit(1);
    return contact ?? null;
  }

  async getProduct(organizationId: string, productId: string): Promise<Product | null> {
    const [product] = await this.dbInstance
      .select()
      .from(products)
      .where(and(eq(products.organizationId, organizationId), eq(products.id, productId)))
      .limit(1);

    return product ?? null;
  }

  async getProductVariantForProduct(productId: string, variantId: string): Promise<ProductVariant | null> {
    const [variant] = await this.dbInstance
      .select()
      .from(productVariants)
      .where(and(eq(productVariants.productId, productId), eq(productVariants.id, variantId)))
      .limit(1);

    return variant ?? null;
  }

  async createEvent(event: CreateInboundOrderEventValues): Promise<InboundOrderEvent> {
    const [created] = await this.dbInstance
      .insert(inboundOrderEvents)
      .values(event)
      .returning();

    if (!created) {
      throw new Error("Failed to create inbound order event");
    }

    return created;
  }

  async matchLineItemProductWithEvent(args: MatchInboundLineItemInput & {
    productName: string;
    variantName?: string | null;
  }): Promise<InboundOrderLineItem | null> {
    return this.dbInstance.transaction(async (tx) => {
      const [lineItem] = await tx
        .update(inboundOrderLineItems)
        .set({
          productId: args.productId,
          variantId: args.variantId ?? null,
          optionSelectionsJson: args.optionSelectionsJson ?? {},
          status: "validated",
          reviewedByUserId: args.actorUserId,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(inboundOrderLineItems.organizationId, args.organizationId),
            eq(inboundOrderLineItems.inboundRecordId, args.inboundRecordId),
            eq(inboundOrderLineItems.id, args.lineItemId),
          ),
        )
        .returning();

      if (!lineItem) return null;

      await tx.insert(inboundOrderEvents).values({
        organizationId: args.organizationId,
        inboundRecordId: args.inboundRecordId,
        actorUserId: args.actorUserId,
        actorType: "user",
        eventType: "review.line_item_matched",
        fromStatus: null,
        toStatus: null,
        message: args.staffNote ?? null,
        metadataJson: {
          lineItemId: args.lineItemId,
          productId: args.productId,
          productName: args.productName,
          variantId: args.variantId ?? null,
          variantName: args.variantName ?? null,
        },
      });

      return lineItem;
    });
  }

  async matchCustomerWithEvent(args: MatchInboundCustomerInput & {
    customerName: string;
    contactName?: string | null;
    contactEmail?: string | null;
  }): Promise<InboundOrderRecord | null> {
    return this.dbInstance.transaction(async (tx) => {
      const [record] = await tx
        .update(inboundOrderRecords)
        .set({
          matchedCustomerId: args.customerId,
          matchedContactId: args.contactId ?? null,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(inboundOrderRecords.organizationId, args.organizationId),
            eq(inboundOrderRecords.id, args.inboundRecordId),
          ),
        )
        .returning();

      if (!record) return null;

      await tx.insert(inboundOrderEvents).values({
        organizationId: args.organizationId,
        inboundRecordId: args.inboundRecordId,
        actorUserId: args.actorUserId,
        actorType: "user",
        eventType: "review.customer_matched",
        fromStatus: record.status,
        toStatus: record.status,
        message: args.staffNote ?? null,
        metadataJson: {
          customerId: args.customerId,
          customerName: args.customerName,
          contactId: args.contactId ?? null,
          contactName: args.contactName ?? null,
          contactEmail: args.contactEmail ?? null,
        },
      });

      return record;
    });
  }

  async createCustomerWithPrimaryContactAndMatchInbound(args: {
    organizationId: string;
    inboundRecordId: string;
    actorUserId: string;
    companyName: string;
    customerEmail?: string | null;
    customerPhone?: string | null;
    contactFirstName?: string | null;
    contactLastName?: string | null;
    contactEmail?: string | null;
    contactPhone?: string | null;
    staffNote?: string | null;
  }): Promise<{ record: InboundOrderRecord; customer: Customer; contact: CustomerContact | null } | null> {
    return this.dbInstance.transaction(async (tx) => {
      const [customer] = await tx
        .insert(customers)
        .values({
          organizationId: args.organizationId,
          companyName: args.companyName,
          customerType: "business",
          email: args.customerEmail ?? args.contactEmail ?? null,
          phone: args.customerPhone ?? args.contactPhone ?? null,
          status: "active",
          isActive: true,
          notes: args.staffNote ?? "Created from inbound order customer resolution.",
        })
        .returning();

      if (!customer) throw new Error("Failed to create inbound customer");

      let contact: CustomerContact | null = null;
      if (args.contactEmail || args.contactFirstName || args.contactLastName || args.contactPhone) {
        const [createdContact] = await tx
          .insert(customerContacts)
          .values({
            organizationId: args.organizationId,
            customerId: customer.id,
            firstName: args.contactFirstName || "Unknown",
            lastName: args.contactLastName || "Contact",
            email: args.contactEmail ?? null,
            phone: args.contactPhone ?? null,
            isPrimary: true,
            status: "active",
          })
          .returning();
        if (!createdContact) throw new Error("Failed to create inbound customer contact");
        contact = createdContact;
        await tx.insert(customerContactLinks).values({
          organizationId: args.organizationId,
          customerId: customer.id,
          contactId: createdContact.id,
          status: "active",
          isPrimary: true,
        });
      }

      const [record] = await tx
        .update(inboundOrderRecords)
        .set({
          matchedCustomerId: customer.id,
          matchedContactId: contact?.id ?? null,
          updatedAt: new Date(),
        })
        .where(and(
          eq(inboundOrderRecords.organizationId, args.organizationId),
          eq(inboundOrderRecords.id, args.inboundRecordId),
        ))
        .returning();

      if (!record) return null;

      await tx.insert(inboundOrderEvents).values({
        organizationId: args.organizationId,
        inboundRecordId: args.inboundRecordId,
        actorUserId: args.actorUserId,
        actorType: "user",
        eventType: "review.customer_created",
        fromStatus: record.status,
        toStatus: record.status,
        message: args.staffNote ?? null,
        metadataJson: {
          customerId: customer.id,
          customerName: customer.companyName,
          contactId: contact?.id ?? null,
          contactName: contact ? `${contact.firstName} ${contact.lastName}`.trim() : null,
          contactEmail: contact?.email ?? null,
        },
      });

      return { record, customer, contact };
    });
  }

  async resolveWarningWithEvent(args: ResolveInboundWarningInput): Promise<InboundOrderWarning | null> {
    return this.dbInstance.transaction(async (tx) => {
      const [warning] = await tx
        .update(inboundOrderWarnings)
        .set({
          status: args.status,
          resolutionNote: args.resolutionNote ?? null,
          resolvedByUserId: args.actorUserId,
          resolvedAt: new Date(),
        })
        .where(
          and(
            eq(inboundOrderWarnings.organizationId, args.organizationId),
            eq(inboundOrderWarnings.inboundRecordId, args.inboundRecordId),
            eq(inboundOrderWarnings.id, args.warningId),
          ),
        )
        .returning();

      if (!warning) return null;

      await tx.insert(inboundOrderEvents).values({
        organizationId: args.organizationId,
        inboundRecordId: args.inboundRecordId,
        actorUserId: args.actorUserId,
        actorType: "user",
        eventType: "review.warning_resolved",
        fromStatus: null,
        toStatus: null,
        message: args.resolutionNote ?? null,
        metadataJson: {
          warningId: args.warningId,
          status: args.status,
          code: warning.code,
          severity: warning.severity,
        },
      });

      return warning;
    });
  }

  async resolveDecisionFlagWithEvent(args: ResolveInboundDecisionFlagInput): Promise<InboundOrderDecisionFlag | null> {
    return this.dbInstance.transaction(async (tx) => {
      const [flag] = await tx
        .update(inboundOrderDecisionFlags)
        .set({
          status: args.status,
          decisionValueJson: args.decisionValueJson ?? {},
          decisionNote: args.decisionNote ?? null,
          decidedByUserId: args.actorUserId,
          decidedAt: new Date(),
        })
        .where(
          and(
            eq(inboundOrderDecisionFlags.organizationId, args.organizationId),
            eq(inboundOrderDecisionFlags.inboundRecordId, args.inboundRecordId),
            eq(inboundOrderDecisionFlags.id, args.flagId),
          ),
        )
        .returning();

      if (!flag) return null;

      await tx.insert(inboundOrderEvents).values({
        organizationId: args.organizationId,
        inboundRecordId: args.inboundRecordId,
        actorUserId: args.actorUserId,
        actorType: "user",
        eventType: "review.decision_flag_resolved",
        fromStatus: null,
        toStatus: null,
        message: args.decisionNote ?? null,
        metadataJson: {
          flagId: args.flagId,
          status: args.status,
          flagType: flag.flagType,
          decisionValueJson: args.decisionValueJson ?? {},
        },
      });

      return flag;
    });
  }

  async createManualRecordWithEvent(args: {
    record: CreateInboundOrderRecordValues;
    event: Omit<CreateInboundOrderEventValues, "inboundRecordId">;
  }): Promise<{ record: InboundOrderRecord; event: InboundOrderEvent }> {
    return this.badgeTransaction(async (tx) => {
      const [record] = await tx
        .insert(inboundOrderRecords)
        .values(args.record)
        .returning();

      if (!record) {
        throw new Error("Failed to create inbound order record");
      }
      stageInboundQueueTransition({ organizationId: record.organizationId, recordId: record.id,
        previousStatus: null, nextStatus: record.status, origin: 'staff' });

      const [event] = await tx
        .insert(inboundOrderEvents)
        .values({
          ...args.event,
          inboundRecordId: record.id,
        })
        .returning();

      if (!event) {
        throw new Error("Failed to create inbound order event");
      }

      return { record, event };
    });
  }

  async getProductActivePbv2Tree(organizationId: string, productId: string): Promise<{
    product: Pick<Product, "id" | "name" | "pbv2ActiveTreeVersionId" | "measurementMode" | "pricingMode" | "pricingProfileKey">;
    activeTree: Pbv2TreeVersion | null;
  } | null> {
    const [product] = await this.dbInstance
      .select({
        id: products.id,
        name: products.name,
        pbv2ActiveTreeVersionId: products.pbv2ActiveTreeVersionId,
        measurementMode: products.measurementMode,
        pricingMode: products.pricingMode,
        pricingProfileKey: products.pricingProfileKey,
      })
      .from(products)
      .where(and(eq(products.organizationId, organizationId), eq(products.id, productId), eq(products.isActive, true)))
      .limit(1);

    if (!product) return null;
    if (!product.pbv2ActiveTreeVersionId) {
      return { product, activeTree: null };
    }

    const [activeTree] = await this.dbInstance
      .select()
      .from(pbv2TreeVersions)
      .where(and(
        eq(pbv2TreeVersions.organizationId, organizationId),
        eq(pbv2TreeVersions.id, product.pbv2ActiveTreeVersionId),
        eq(pbv2TreeVersions.productId, product.id),
        eq(pbv2TreeVersions.status, "ACTIVE"),
      ))
      .limit(1);

    return {
      product,
      activeTree: activeTree ?? null,
    };
  }

  async listCustomerHistoricalContext(args: {
    organizationId: string;
    customerId: string;
    since: Date;
    maxRecords: number;
  }): Promise<InboundCustomerHistoricalContextRow[]> {
    const orderRows = await this.dbInstance
      .select({
        sourceType: sql<"order">`'order'`,
        sourceId: orders.id,
        reference: sql<string | null>`coalesce(${orders.displayNumber}, ${orders.orderNumber})`,
        createdAt: orders.createdAt,
        productId: orderLineItems.productId,
        productName: orderLineItems.description,
        description: orderLineItems.description,
        width: orderLineItems.width,
        height: orderLineItems.height,
        quantity: orderLineItems.quantity,
        specsJson: orderLineItems.specsJson,
        optionSelectionsJson: orderLineItems.optionSelectionsJson,
        selectedOptions: orderLineItems.selectedOptions,
        materialUsages: orderLineItems.materialUsages,
        materialUsageJson: orderLineItems.materialUsageJson,
      })
      .from(orders)
      .innerJoin(orderLineItems, eq(orderLineItems.orderId, orders.id))
      .where(and(
        eq(orders.organizationId, args.organizationId),
        eq(orders.customerId, args.customerId),
        sql`${orders.createdAt} >= ${args.since}`,
      ))
      .orderBy(desc(orders.createdAt))
      .limit(args.maxRecords);

    const quoteRows = await this.dbInstance
      .select({
        sourceType: sql<"quote">`'quote'`,
        sourceId: quotes.id,
        reference: sql<string | null>`coalesce(${quotes.displayNumber}, ${quotes.quoteNumber}::text, ${quotes.id})`,
        createdAt: quotes.createdAt,
        productId: quoteLineItems.productId,
        productName: quoteLineItems.productName,
        description: quoteLineItems.description,
        width: quoteLineItems.width,
        height: quoteLineItems.height,
        quantity: quoteLineItems.quantity,
        specsJson: quoteLineItems.specsJson,
        optionSelectionsJson: quoteLineItems.optionSelectionsJson,
        selectedOptions: quoteLineItems.selectedOptions,
        materialUsages: quoteLineItems.materialUsages,
        materialUsageJson: sql<Array<Record<string, any>> | null>`null`,
      })
      .from(quotes)
      .innerJoin(quoteLineItems, eq(quoteLineItems.quoteId, quotes.id))
      .where(and(
        eq(quotes.organizationId, args.organizationId),
        eq(quotes.customerId, args.customerId),
        sql`${quotes.createdAt} >= ${args.since}`,
      ))
      .orderBy(desc(quotes.createdAt))
      .limit(args.maxRecords);

    return [...orderRows, ...quoteRows]
      .sort((left, right) => new Date(right.createdAt ?? 0).getTime() - new Date(left.createdAt ?? 0).getTime())
      .slice(0, args.maxRecords);
  }

  async searchCustomerCandidates(args: {
    organizationId: string;
    email?: string | null;
    name?: string | null;
    limit: number;
  }): Promise<InboundCandidateResult[]> {
    const predicates = [eq(customers.organizationId, args.organizationId)];
    const email = args.email?.trim();
    const name = args.name?.trim();

    if (email) {
      const pattern = `%${email}%`;
      predicates.push(sql`(
        ${customers.email} ilike ${pattern}
        or exists (
          select 1 from ${customerContacts}
          where ${customerContacts.organizationId} = ${args.organizationId}
            and ${customerContacts.email} ilike ${pattern}
            and exists (
              select 1 from ${customerContactLinks}
              where ${customerContactLinks.contactId} = ${customerContacts.id}
                and ${customerContactLinks.customerId} = ${customers.id}
                and ${customerContactLinks.status} = 'active'
            )
        )
      )`);
    } else if (name) {
      const pattern = `%${name}%`;
      predicates.push(sql`${customers.companyName} ilike ${pattern}`);
    } else {
      return [];
    }

    const rows = await this.dbInstance
      .select({
        id: customers.id,
        label: customers.companyName,
        email: customers.email,
        phone: customers.phone,
      })
      .from(customers)
      .where(and(...predicates))
      .orderBy(asc(customers.companyName))
      .limit(args.limit);

    return rows.map((row) => ({
      id: row.id,
      label: row.label,
      confidence: email && row.email?.toLowerCase() === email.toLowerCase() ? 95 : email ? 82 : 65,
      reason: email ? "Matched sender/contact email text." : "Matched customer/company text.",
      metadata: {
        email: row.email,
        phone: row.phone,
      },
    }));
  }

  async searchContactCandidates(args: {
    organizationId: string;
    email?: string | null;
    name?: string | null;
    limit: number;
  }): Promise<InboundCandidateResult[]> {
    const predicates = [eq(customerContacts.organizationId, args.organizationId)];
    const email = args.email?.trim();
    const name = args.name?.trim();

    if (email) {
      const pattern = `%${email}%`;
      predicates.push(sql`${customerContacts.email} ilike ${pattern}`);
    } else if (name) {
      const pattern = `%${name}%`;
      predicates.push(sql`(
        ${customerContacts.firstName} ilike ${pattern}
        or ${customerContacts.lastName} ilike ${pattern}
      )`);
    } else {
      return [];
    }

    const rows = await this.dbInstance
      .select({
        id: customerContacts.id,
        firstName: customerContacts.firstName,
        lastName: customerContacts.lastName,
        email: customerContacts.email,
        phone: customerContacts.phone,
      })
      .from(customerContacts)
      .where(and(...predicates))
      .orderBy(asc(customerContacts.lastName), asc(customerContacts.firstName))
      .limit(args.limit);

    return rows.map((row) => {
      const label = `${row.firstName ?? ""} ${row.lastName ?? ""}`.trim() || row.email || row.id;
      return {
        id: row.id,
        label,
        confidence: email && row.email?.toLowerCase() === email.toLowerCase() ? 96 : email ? 82 : 60,
        reason: email ? "Matched source email text." : "Matched contact name text.",
        metadata: {
          email: row.email,
          phone: row.phone,
        },
      };
    });
  }

  async searchProductCandidates(args: {
    organizationId: string;
    width?: number | null; height?: number | null; dimensionsUnit?: string | null;
    sourceText?: string | null;
    productName?: string | null;
    materialText?: string | null;
    optionTexts?: string[];
    finishingTexts?: string[];
    limit: number;
    includeDraftContext?: boolean;
  }): Promise<InboundCandidateResult[]> {
    const terms = buildProductKnowledgeSearchTerms({
      sourceText: args.sourceText,
      productName: args.productName,
      materialText: args.materialText,
      optionTexts: args.optionTexts,
      finishingTexts: args.finishingTexts,
    });

    if (terms.length === 0) return [];

    const predicates = [
      eq(products.organizationId, args.organizationId),
      eq(products.isActive, true),
    ];
    const termPredicates = terms.slice(0, 20).map((term) => {
      const pattern = `%${term}%`;
      return sql`(
        ${products.name} ilike ${pattern}
        or ${products.category} ilike ${pattern}
        or ${products.description} ilike ${pattern}
        or ${products.aiParsingDescription} ilike ${pattern}
        or ${products.optionsJson}::text ilike ${pattern}
        or ${products.pricingProfileConfig}::text ilike ${pattern}
        or ${pbv2TreeVersions.treeJson}::text ilike ${pattern}
        or ${materials.name} ilike ${pattern}
        or ${materials.category} ilike ${pattern}
        or ${materials.aiParsingDescription} ilike ${pattern}
        or ${materials.specsJson}::text ilike ${pattern}
      )`;
    });
    predicates.push(sql`(${sql.join(termPredicates, sql` or `)})`);

    const rows = await this.dbInstance
      .select({
        id: products.id,
        name: products.name,
        category: products.category,
        description: products.description,
        aiParsingDescription: products.aiParsingDescription,
        aiParsingDescriptionLinkedToDescription: products.aiParsingDescriptionLinkedToDescription,
        optionsJson: products.optionsJson,
        pricingProfileConfig: products.pricingProfileConfig,
        pricingProfileKey: products.pricingProfileKey,
        pbv2ActiveTreeVersionId: products.pbv2ActiveTreeVersionId,
        isService: products.isService,
        materialName: materials.name,
        materialCategory: materials.category,
        materialAiParsingDescription: materials.aiParsingDescription,
        materialAiParsingDescriptionLinkedToDescription: materials.aiParsingDescriptionLinkedToDescription,
        materialSpecsJson: materials.specsJson,
        activeTreeJson: pbv2TreeVersions.treeJson,
      })
      .from(products)
      .innerJoin(pbv2TreeVersions, and(eq(pbv2TreeVersions.id, products.pbv2ActiveTreeVersionId), eq(pbv2TreeVersions.productId, products.id), eq(pbv2TreeVersions.organizationId, args.organizationId), eq(pbv2TreeVersions.status, 'ACTIVE')))
      .leftJoin(materials, and(eq(products.primaryMaterialId, materials.id), eq(materials.organizationId, args.organizationId)))
      .where(and(...predicates))
      .orderBy(asc(products.name))
      .limit(Math.max(args.limit * 12, 60));

    const knowledge = rows.map((row) => ({
        id: row.id,
        name: row.name,
        category: row.category,
        description: row.description,
        aiParsingDescription: resolveAiParsingDescription({
          aiParsingDescription: row.aiParsingDescription,
          aiParsingDescriptionLinkedToDescription: row.aiParsingDescriptionLinkedToDescription,
          description: row.description,
        }),
        materialName: row.materialName,
        materialCategory: row.materialCategory,
        materialAiParsingDescription: resolveAiParsingDescription({
          aiParsingDescription: row.materialAiParsingDescription,
          aiParsingDescriptionLinkedToDescription: row.materialAiParsingDescriptionLinkedToDescription,
          description: typeof row.materialSpecsJson === "object" && row.materialSpecsJson && !Array.isArray(row.materialSpecsJson)
            ? String((row.materialSpecsJson as Record<string, unknown>).description ?? "")
            : null,
        }),
        isService: row.isService,
        activeTreeJson: row.activeTreeJson as OptionTreeV2 | null,
        metadataText: JSON.stringify({
          optionsJson: row.optionsJson ?? null,
          pricingProfileConfig: row.pricingProfileConfig ?? null,
          pricingProfileKey: row.pricingProfileKey ?? null,
          pbv2ActiveTreeVersionId: row.pbv2ActiveTreeVersionId ?? null,
          materialSpecsJson: row.materialSpecsJson ?? null,
          activeTreeJson: row.activeTreeJson ?? null,
        }),
    }));
    const candidates = scoreProductKnowledgeCandidates(args, knowledge, args.limit);
    if (!args.includeDraftContext) return candidates;
    const productsById = new Map(knowledge.map(product => [product.id, product]));
    return candidates.map(candidate => {
      const product = productsById.get(candidate.id)!;
      const tree = product.activeTreeJson;
      const defaults = buildPbv2DefaultSelections(tree)?.selected ?? {};
      const options = getRenderablePbv2QuestionNodeIds(tree).slice(0, 24).flatMap(id => {
        const node = tree?.nodes?.[id];
        if (!node) return [];
        const value = defaults[node.input?.selectionKey ?? node.key ?? node.id]?.value;
        return [{ label: node.label, choices: node.choices?.slice(0, 16).map(choice => choice.label),
          default: node.choices?.find(choice => choice.value === value)?.label ?? value }];
      });
      return { ...candidate, metadata: { ...candidate.metadata, options,
        shopProductGuidance: product.aiParsingDescription?.slice(0, 900),
        shopMaterialGuidance: product.materialAiParsingDescription?.slice(0, 900),
      } };
    });
  }

  async createManualInboundOrder(args: {
    record: CreateInboundOrderRecordValues;
    event: Omit<CreateInboundOrderEventValues, "inboundRecordId">;
  }): Promise<{ record: InboundOrderRecord; event: InboundOrderEvent }> {
    return this.createManualRecordWithEvent(args);
  }

  async updateInboundOrderStatus(args: {
    organizationId: string;
    inboundRecordId: string;
    patch: UpdateInboundOrderRecordValues;
    event: Omit<CreateInboundOrderEventValues, "inboundRecordId" | "organizationId">;
  }): Promise<{ record: InboundOrderRecord; event: InboundOrderEvent } | null> {
    return this.updateRecordWithEvent(args);
  }

  async updateRecordWithEvent(args: {
    organizationId: string;
    inboundRecordId: string;
    patch: UpdateInboundOrderRecordValues;
    event: Omit<CreateInboundOrderEventValues, "inboundRecordId" | "organizationId">;
    parsedEvidenceFingerprint?: string | null;
    expectedEvidenceFingerprint?: string | null;
    automaticProcessing?: InboundEmailProcessingClaim;
  }): Promise<{ record: InboundOrderRecord; event: InboundOrderEvent } | null> {
    return this.badgeTransaction(async (tx) => {
      let current = await this.lockEvidence(args.organizationId, args.inboundRecordId, tx);
      if (!current) return null;
      const evidence = await this.synchronizeEvidenceAndParent(args.organizationId, args.inboundRecordId, tx);
      current = evidence.record;
      if (current.sourceType === "email" && args.expectedEvidenceFingerprint && args.expectedEvidenceFingerprint !== evidence.fingerprint) throw new InboundEvidenceConflictError();
      const patch = { ...args.patch };
      if (patch.normalizedPayloadJson) {
        patch.normalizedPayloadJson = { ...patch.normalizedPayloadJson };
        for (const key of ["evidenceFingerprint", "evidenceResolution", "unresolvedEvidenceFingerprint", "quoteEvidenceFingerprint", "quoteGmailAcknowledgementSources", "activeParseOperation"]) {
          (patch.normalizedPayloadJson as any)[key] = (current.normalizedPayloadJson as any)?.[key] ?? null;
        }
      }
      if (args.event.actorType === "user" && args.event.eventType === "review.reopen") patch.normalizedPayloadJson = {
        ...(current.normalizedPayloadJson ?? {}), ...patch.normalizedPayloadJson, unresolvedEvidenceFingerprint: evidence.fingerprint,
      };
      if (args.automaticProcessing) {
        await assertInboundEmailProcessingClaim(tx, args.organizationId, args.inboundRecordId, args.automaticProcessing);
        const state = await this.synchronizeEvidence(args.organizationId, args.inboundRecordId, tx);
        if (!eligibleForAutomaticInboundDraft(state.record) || state.fingerprint !== args.automaticProcessing.evidenceFingerprint) throw new InboundEvidenceConflictError();
        // Background work owns suggestions and audit events, never the business
        // disposition, approval, waiting-on-customer state, or staff decisions.
        for (const key of Object.keys(patch)) if (key !== "parsedAt") delete (patch as any)[key];
      }
      if (current.sourceType === "email") {
        if (args.event.eventType === "parse.requested" && (!inboundIsPending(evidence.record) || current.createdOrderId || current.createdQuoteId || ["ignored", "terminal", "submitted", "approved"].includes(current.status))) {
          throw new InboundEvidenceConflictError("Inbound record was linked or dismissed before parsing could start.");
        }
        if (args.event.eventType === "parse.completed" && !args.automaticProcessing) {
          const state = await this.synchronizeEvidence(args.organizationId, args.inboundRecordId, tx);
          const currentParse = Boolean(args.parsedEvidenceFingerprint && args.parsedEvidenceFingerprint === state.fingerprint);
          // Parsing produces suggestions, never human approval. A late result
          // cannot clear the pending review or the newer evidence's retry flag.
          patch.status = "needs_review";
          patch.requiresHumanDecision = true;
          patch.approvedAt = null;
          patch.reviewRequiredReason = currentParse ? args.patch.reviewRequiredReason ?? "AI suggestions require staff review." : INBOUND_EVIDENCE_REVIEW_REQUIRED;
          patch.normalizedPayloadJson = { ...(state.record.normalizedPayloadJson ?? {}), reparseRecommended: !currentParse };
          if (current.createdOrderId || current.createdQuoteId || ["ignored", "terminal", "submitted", "approved"].includes(current.status)) return null;
        } else if (["ready", "approved", "submitted"].includes(patch.status ?? "") && args.event.eventType !== "order.attached") {
          await this.assertCurrentEvidence(args.organizationId, args.inboundRecordId, tx);
          if (patch.status === "submitted" && !inboundLinkedOrderId(current)) throw new InboundEvidenceConflictError("Only an actual Order linkage can resolve inbound evidence.");
          if (!current.createdQuoteId && !inboundLinkedOrderId(current)) patch.normalizedPayloadJson = { ...(current.normalizedPayloadJson ?? {}), ...patch.normalizedPayloadJson, unresolvedEvidenceFingerprint: null, evidenceResolution: null };
        }
      }
      const parseOperationId = args.event.metadataJson?.parseOperationId;
      if (typeof parseOperationId === 'string' && ['parse.requested','parse.completed'].includes(args.event.eventType)) {
        const active = readInboundParseOperation(current.normalizedPayloadJson?.activeParseOperation);
        if (args.event.eventType === 'parse.requested') {
          if (Number(args.event.metadataJson?.expiresAt) <= Date.now()) throw new InboundEvidenceConflictError('This parse request expired before starting. Retry Parse.');
          // The existing processing-claim guard above proves a replacement automatic
          // worker owns current evidence. It may fence an abandoned automatic parse,
          // but cannot replace a staff parse or its own concurrent operation.
          const replacedAutomatic = args.automaticProcessing && active?.automaticJobId && active.automaticClaimHash !== createHash('sha256').update(args.automaticProcessing.claimToken).digest('hex');
          if (active && Number(active.expiresAt) > Date.now() && !replacedAutomatic) throw new InboundEvidenceConflictError('A parse is already in progress for this request. Wait for its bounded attempt to finish, then Retry Parse.');
          patch.normalizedPayloadJson = {...(current.normalizedPayloadJson ?? {}), ...patch.normalizedPayloadJson,
            activeParseOperation:{id:parseOperationId,expiresAt:args.event.metadataJson?.expiresAt,automaticJobId:args.automaticProcessing?.jobId,automaticClaimHash:args.automaticProcessing ? createHash('sha256').update(args.automaticProcessing.claimToken).digest('hex') : undefined}};
        } else {
          if (!active || active.id !== parseOperationId) throw new InboundEvidenceConflictError('A newer parse replaced this attempt. Late results were ignored; refresh the latest parse.');
          if (args.event.metadataJson?.parseStatus !== 'failed' && Number(active.expiresAt) <= Date.now()) throw new InboundEvidenceConflictError('This parse expired. Late results were ignored; Retry Parse.');
          patch.normalizedPayloadJson = {...(current.normalizedPayloadJson ?? {}), ...patch.normalizedPayloadJson, activeParseOperation:null};
        }
      }
      const staffDismissal = args.event.actorType === "user" && ["review.ignored", "review.reject", "review.queue_deleted", "review.status_updated"].includes(args.event.eventType)
        && ["ignored", "terminal"].includes(patch.status ?? "");
      const attachedOrder = args.event.eventType === "order.attached" && args.event.actorType === "user"
        ? inboundLinkedOrderId({ ...current, ...patch }) : null;
      if (current.sourceType === "email" && (staffDismissal || attachedOrder) && !args.expectedEvidenceFingerprint) throw new InboundEvidenceConflictError("Refresh and review the current email evidence before resolving it.");
      if (attachedOrder) {
        await assertInboundImportComplete(tx, evidence.record, evidence.files);
        const [order] = await tx.select({ id: orders.id }).from(orders).where(and(eq(orders.organizationId, args.organizationId), eq(orders.id, attachedOrder))).limit(1);
        if (!order) throw new InboundEvidenceConflictError("Linked Order was not found for this organization.");
      }
      if (current.sourceType === "email" && ["ignored", "terminal"].includes(patch.status ?? "") && !staffDismissal && !attachedOrder) throw new InboundEvidenceConflictError("Only deliberate staff dismissal or Order linkage can resolve imported evidence.");
      if (staffDismissal || attachedOrder) {
        const existing = (current.normalizedPayloadJson as any)?.evidenceResolution;
        if (existing?.fingerprint === evidence.fingerprint && existing.kind === (attachedOrder ? "order" : "dismissed") && !(current.normalizedPayloadJson as any)?.unresolvedEvidenceFingerprint) {
          const [event] = await tx.select().from(inboundOrderEvents).where(and(eq(inboundOrderEvents.organizationId, args.organizationId), eq(inboundOrderEvents.inboundRecordId, args.inboundRecordId)))
            .orderBy(desc(inboundOrderEvents.createdAt)).limit(1);
          if (event) return { record: current, event };
        }
        patch.normalizedPayloadJson = { ...(current.normalizedPayloadJson ?? {}), ...patch.normalizedPayloadJson,
          unresolvedEvidenceFingerprint: null, evidenceResolution: { fingerprint: evidence.fingerprint,
            kind: attachedOrder ? "order" : "dismissed", orderId: attachedOrder, actorUserId: args.event.actorUserId, at: new Date().toISOString() } };
      }
      const [record] = await tx
        .update(inboundOrderRecords)
        .set({
          ...patch,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(inboundOrderRecords.organizationId, args.organizationId),
            eq(inboundOrderRecords.id, args.inboundRecordId),
          ),
        )
        .returning();

      if (!record) {
        return null;
      }
      const persistedRecord = current.sourceType === "email"
        ? (await this.synchronizeEvidenceAndParent(args.organizationId, args.inboundRecordId, tx)).record : record;
      stageInboundQueueTransition({ organizationId: args.organizationId, recordId: record.id,
        previousStatus: current.status, nextStatus: persistedRecord.status,
        origin: args.automaticProcessing ? 'worker' : 'staff' });

      if (attachedOrder && !current.purchaseOrderEmailId) await scheduleGmailAcknowledgement(tx, evidence.record, attachedOrder, evidence.fingerprint);
      if (attachedOrder && current.purchaseOrderEmailId) {
        await this.resolvePurchaseOrderEmailEvidence(tx as unknown as typeof db, persistedRecord, args.event.actorUserId);
      }

      const [event] = await tx
        .insert(inboundOrderEvents)
        .values({
          ...args.event,
          ...((staffDismissal || attachedOrder) ? { metadataJson: { ...(args.event.metadataJson ?? {}), evidenceFingerprint: evidence.fingerprint, resolutionKind: attachedOrder ? "order" : "dismissed", orderId: attachedOrder } } : {}),
          ...(args.automaticProcessing ? { actorType: "system" as const, fromStatus: current.status } : {}),
          ...(current.sourceType === "email" ? { toStatus: persistedRecord.status } : {}),
          organizationId: args.organizationId,
          inboundRecordId: args.inboundRecordId,
        })
        .returning();

      if (!event) {
        throw new Error("Failed to create inbound order event");
      }

      if (staffDismissal || (args.event.actorType === 'user' && args.event.eventType === 'review.reopen')) {
        await reconcileDismissedImportJobs(tx, args.organizationId, args.inboundRecordId);
      }
      return { record: persistedRecord, event };
    }, args.automaticProcessing ? 'worker' : 'staff');
  }

  async claimInboundOrderForOrderConversion(args: {
    organizationId: string;
    inboundRecordId: string;
    actorUserId: string;
    snapshotId?: string;
    purchaseOrderNumber?: string | null;
  }): Promise<InboundOrderRecord | null> {
    return this.badgeTransaction(async (tx) => {
      const current = await this.lockEvidence(args.organizationId, args.inboundRecordId, tx);
      if (!current || current.createdOrderId || current.createdQuoteId) return null;
      if (current.normalizedPayloadJson.purchaseOrderReviewPurpose === "revision") {
        throw new InboundEvidenceConflictError("This PO is being reviewed as a revision. Attach it to an existing Order.");
      }
      if (current.sourceType === "email") {
        const repository = new InboundOrdersRepository(tx as unknown as typeof db);
        const emailId = current.purchaseOrderEmailId ?? current.id;
        const reviews = await repository.listPurchaseOrderReviews(args.organizationId, emailId);
        if (!current.purchaseOrderEmailId
          && (reviews.length || ((await repository.getRecord(args.organizationId, emailId))?.classifiedPurchaseOrderCount ?? 0) > 1)) {
          throw new InboundEvidenceConflictError("Create orders from the individual PO reviews for this email.");
        }
        const poNumber = args.purchaseOrderNumber?.trim().toLowerCase();
        if (current.purchaseOrderEmailId && poNumber) {
          const email = await repository.getRecord(args.organizationId, emailId);
          const linked = [...reviews.map(review => review.orderId), email && inboundLinkedOrderId(email)].filter((id): id is string => Boolean(id));
          if (linked.length) {
            const [duplicate] = await tx.select({ id: orders.id }).from(orders).where(and(
              eq(orders.organizationId, args.organizationId), inArray(orders.id, linked),
              sql`lower(trim(${orders.poNumber})) = ${poNumber}`,
            )).limit(1);
            if (duplicate) throw new InboundEvidenceConflictError("This email already produced an Order for that PO number. Use the existing Order for revisions or supporting evidence.");
          }
        }
      }
      await this.assertCurrentEvidence(args.organizationId, args.inboundRecordId, tx, args.snapshotId);
      const now = new Date();
      const [record] = await tx
        .update(inboundOrderRecords)
        .set({
          status: "processing",
          reviewOutcome: "order_conversion_requested",
          updatedAt: now,
        })
        .where(
          and(
            eq(inboundOrderRecords.organizationId, args.organizationId),
            eq(inboundOrderRecords.id, args.inboundRecordId),
            eq(inboundOrderRecords.status, "ready"),
            sql`${inboundOrderRecords.createdOrderId} is null`,
            sql`${inboundOrderRecords.createdQuoteId} is null`,
            sql`nullif(${inboundOrderRecords.normalizedPayloadJson}->>'attachedOrderId', '') is null`,
            sql`nullif(${inboundOrderRecords.normalizedPayloadJson}->>'combinedParentRecordId', '') is null`,
          ),
        )
        .returning();

      if (!record) return null;
      stageInboundQueueTransition({ organizationId: args.organizationId, recordId: record.id,
        previousStatus: current.status, nextStatus: record.status, origin: 'staff' });

      await tx.insert(inboundOrderEvents).values({
        organizationId: args.organizationId,
        inboundRecordId: args.inboundRecordId,
        actorUserId: args.actorUserId,
        actorType: "user",
        eventType: "convert.requested",
        fromStatus: "ready",
        toStatus: "processing",
        message: "Staff requested draft order creation from reviewed inbound record.",
        metadataJson: {
          phase: "inbound_orders_phase_4",
          createsOrder: true,
          releasesProduction: false,
          createsProofs: false,
          createsInvoices: false,
          createsFulfillment: false,
          createsPayments: false,
        },
      });

      return record;
    });
  }

  async markInboundOrderConvertedToOrder(args: {
    organizationId: string;
    inboundRecordId: string;
    actorUserId: string;
    orderId: string;
    orderNumber?: string | number | null;
    lineItemLinks: Array<{ inboundLineItemId: string | null; orderLineItemId: string }>;
  }): Promise<InboundOrderRecord | null> {
    return this.badgeTransaction(async (tx) => {
      const record = await this.lockEvidence(args.organizationId, args.inboundRecordId, tx);
      if (!record) return null;
      if (record.createdOrderId) {
        if (record.createdOrderId !== args.orderId) throw new InboundEvidenceConflictError("This inbound record already has a different Order.");
        return record; // A retry must not resolve later evidence.
      }
      await this.assertCurrentEvidence(args.organizationId, args.inboundRecordId, tx);
      const [order] = await tx.select({ id: orders.id }).from(orders).where(and(eq(orders.organizationId, args.organizationId), eq(orders.id, args.orderId))).limit(1);
      if (!order) throw new InboundEvidenceConflictError("Order was not found for this organization.");
      const state = await this.synchronizeEvidence(args.organizationId, args.inboundRecordId, tx);

      const now = new Date();
      const [updated] = await tx
        .update(inboundOrderRecords)
        .set({
          normalizedPayloadJson: { ...(state.record.normalizedPayloadJson ?? {}), unresolvedEvidenceFingerprint: null,
            evidenceResolution: { kind: "order", fingerprint: state.fingerprint, orderId: args.orderId, actorUserId: args.actorUserId, at: now.toISOString() } },
          status: "submitted",
          reviewOutcome: "order_created",
          createdOrderId: args.orderId,
          matchedOrderId: args.orderId,
          submittedByUserId: args.actorUserId,
          submittedAt: now,
          requiresHumanDecision: false,
          reviewRequiredReason: null,
          updatedAt: now,
        })
        .where(
          and(
            eq(inboundOrderRecords.organizationId, args.organizationId),
            eq(inboundOrderRecords.id, args.inboundRecordId),
          ),
        )
        .returning();

      if (updated) stageInboundQueueTransition({ organizationId: args.organizationId, recordId: updated.id,
        previousStatus: state.record.status, nextStatus: updated.status, origin: 'staff' });

      for (const link of args.lineItemLinks) {
        if (!link.inboundLineItemId) continue;
        await tx
          .update(inboundOrderLineItems)
          .set({
            createdOrderLineItemId: link.orderLineItemId,
            updatedAt: now,
          })
          .where(
            and(
              eq(inboundOrderLineItems.organizationId, args.organizationId),
              eq(inboundOrderLineItems.inboundRecordId, args.inboundRecordId),
              eq(inboundOrderLineItems.id, link.inboundLineItemId),
            ),
          );
      }

      if (!state.record.purchaseOrderEmailId) await scheduleGmailAcknowledgement(tx, state.record, args.orderId, state.fingerprint);
      else if (updated) await this.resolvePurchaseOrderEmailEvidence(tx as unknown as typeof db, updated, args.actorUserId);
      await tx.insert(inboundOrderEvents).values({
        organizationId: args.organizationId,
        inboundRecordId: args.inboundRecordId,
        actorUserId: args.actorUserId,
        actorType: "user",
        eventType: "convert.completed",
        fromStatus: record.status,
        toStatus: "submitted",
        message: `Draft order ${args.orderNumber ?? args.orderId.slice(0, 8)} created from reviewed inbound record.`,
        metadataJson: {
          phase: "inbound_orders_phase_4",
          orderId: args.orderId,
          orderNumber: args.orderNumber ?? null,
          linkedLineItems: args.lineItemLinks.length,
          releasesProduction: false,
          createsProofs: false,
          createsInvoices: false,
          createsFulfillment: false,
          createsPayments: false,
        },
      });

      return updated ?? null;
    });
  }

  async markInboundOrderConversionFailed(args: {
    organizationId: string;
    inboundRecordId: string;
    actorUserId: string;
    message: string;
    errors?: string[];
  }): Promise<InboundOrderRecord | null> {
    return this.badgeTransaction(async (tx) => {
      const current = await this.lockEvidence(args.organizationId, args.inboundRecordId, tx);
      if (!current) return null;
      if (current.createdOrderId || current.createdQuoteId) return current;
      const now = new Date();
      const [updated] = await tx
        .update(inboundOrderRecords)
        .set({
          status: current.sourceType === "email" ? "needs_review" : "ready",
          reviewOutcome: "order_conversion_failed",
          ...(current.sourceType === "email" ? { requiresHumanDecision: true, approvedAt: null, reviewRequiredReason: args.message } : {}),
          updatedAt: now,
        })
        .where(
          and(
            eq(inboundOrderRecords.organizationId, args.organizationId),
            eq(inboundOrderRecords.id, args.inboundRecordId),
            sql`${inboundOrderRecords.createdOrderId} is null`,
          ),
        )
        .returning();

      if (updated) stageInboundQueueTransition({ organizationId: args.organizationId, recordId: updated.id,
        previousStatus: current.status, nextStatus: updated.status, origin: 'staff' });

      await tx.insert(inboundOrderEvents).values({
        organizationId: args.organizationId,
        inboundRecordId: args.inboundRecordId,
        actorUserId: args.actorUserId,
        actorType: "user",
        eventType: "convert.failed",
        fromStatus: "processing",
        toStatus: updated?.status ?? null,
        message: args.message,
        metadataJson: {
          phase: "inbound_orders_phase_4",
          errors: args.errors ?? [],
        },
      });

      return updated ?? null;
    });
  }

  async createReviewSnapshotWithEvent(args: {
    expectedDraftSnapshotId?: string | null;
    expectedEvidenceFingerprint?: string;
    snapshot: CreateInboundOrderReviewSnapshotValues;
    event: Omit<CreateInboundOrderEventValues, "inboundRecordId" | "organizationId">;
    manuallyReviewedEvidenceFingerprint?: string;
    evidenceSourceParseAttemptId?: string;
    evidenceSourceSnapshotId?: string | null;
    recordPatch?: UpdateInboundOrderRecordValues;
    automaticProcessing?: InboundEmailProcessingClaim;
  }): Promise<{ snapshot: InboundOrderReviewSnapshot; event: InboundOrderEvent }> {
    return this.badgeTransaction(async (tx) => {
      const { organizationId, inboundRecordId } = args.snapshot;
      const current = await this.lockEvidence(organizationId, inboundRecordId, tx);
      if (!current) throw new InboundEvidenceConflictError("Inbound record not found for this organization.");
      if (args.expectedDraftSnapshotId !== undefined) {
        const snapshots = await new InboundOrdersRepository(tx as unknown as typeof db).listReviewSnapshots(organizationId, inboundRecordId);
        const latestEditable = snapshots.find(snapshot => (snapshot.payloadJson as Record<string, any>)?.metadata?.snapshotKind === 'editable_review_draft');
        if ((latestEditable?.id ?? null) !== args.expectedDraftSnapshotId) throw new InboundEvidenceConflictError('Saved draft changed. Your local edits are retained; load the current saved draft before retrying.');
      }
      if (args.automaticProcessing) {
        await assertInboundEmailProcessingClaim(tx, organizationId, inboundRecordId, args.automaticProcessing);
        if (!eligibleForAutomaticInboundDraft(current)) throw new InboundEvidenceConflictError("This record no longer permits automatic draft preparation.");
      }
      let snapshotValues = args.snapshot;
      if (current.sourceType === "email") {
        if (current.createdOrderId || current.createdQuoteId) throw new InboundEvidenceConflictError("Converted inbound drafts cannot be changed.");
        const repository = new InboundOrdersRepository(tx as unknown as typeof db);
        const state = await this.synchronizeEvidence(organizationId, inboundRecordId, tx);
        if (args.expectedEvidenceFingerprint && state.fingerprint !== args.expectedEvidenceFingerprint) throw new InboundEvidenceConflictError();
        if (args.automaticProcessing && state.fingerprint !== args.automaticProcessing.evidenceFingerprint) throw new InboundEvidenceConflictError();
        const snapshots = await repository.listReviewSnapshots(organizationId, inboundRecordId);
        const latest = snapshots[0] ?? null;
        const sourceSnapshot = snapshots.find((item) => item.id === args.evidenceSourceSnapshotId) ?? null;
        let coveredFingerprint: string | null = null;
        if (args.manuallyReviewedEvidenceFingerprint) {
          if (args.expectedDraftSnapshotId === undefined || args.automaticProcessing
            || args.event.actorType !== "user" || !args.event.actorUserId
            || args.manuallyReviewedEvidenceFingerprint !== state.fingerprint) throw new InboundEvidenceConflictError();
          coveredFingerprint = args.manuallyReviewedEvidenceFingerprint;
        } else if (args.evidenceSourceParseAttemptId) {
          if ((latest?.id ?? null) !== (args.evidenceSourceSnapshotId ?? null)) throw new InboundEvidenceConflictError("Review draft changed while preparing refresh. Reload before refreshing.");
          const [attempt] = await tx.select().from(inboundOrderParseAttempts).where(and(
            eq(inboundOrderParseAttempts.organizationId, organizationId),
            eq(inboundOrderParseAttempts.inboundOrderRecordId, inboundRecordId),
            eq(inboundOrderParseAttempts.id, args.evidenceSourceParseAttemptId),
          )).limit(1);
          coveredFingerprint = evidenceFingerprintFromAttempt(attempt ?? null);
          if (!coveredFingerprint || coveredFingerprint !== state.fingerprint) throw new InboundEvidenceConflictError("Latest parse does not cover current evidence. Parse again before refreshing.");
        } else if (args.evidenceSourceSnapshotId) {
          if (!sourceSnapshot || latest?.id !== sourceSnapshot.id) throw new InboundEvidenceConflictError("Review draft changed. Reload before saving.");
          coveredFingerprint = evidenceFingerprintFromSnapshot(sourceSnapshot);
        }
        const approval = args.recordPatch?.status === "ready" || (args.snapshot.payloadJson as any)?.status === "ready_to_convert";
        if (approval) await assertInboundImportComplete(tx, state.record, state.files);
        if (approval && (!coveredFingerprint || coveredFingerprint !== state.fingerprint)) throw new InboundEvidenceConflictError();
        snapshotValues = { ...args.snapshot, snapshotVersion: (latest?.snapshotVersion ?? 0) + 1,
          payloadJson: { ...args.snapshot.payloadJson, metadata: {
            ...((args.snapshot.payloadJson as any)?.metadata ?? {}), evidenceFingerprint: coveredFingerprint,
            evidenceCoverage: {
              coveredFingerprint,
              currentFingerprint: state.fingerprint,
              importIncomplete: state.record.normalizedPayloadJson?.importIncomplete === true,
              unresolvedAttachments: unresolvedInboundAttachments(state.files),
            },
          } },
        };
      }
      const [snapshot] = await tx
        .insert(inboundOrderReviewSnapshots)
        .values(snapshotValues)
        .returning();

      if (!snapshot) {
        throw new Error("Failed to create inbound order review snapshot");
      }

      const [event] = await tx
        .insert(inboundOrderEvents)
        .values({
          ...args.event,
          ...(args.automaticProcessing ? { actorType: "system" as const, fromStatus: current.status, toStatus: current.status } : {}),
          organizationId: args.snapshot.organizationId,
          inboundRecordId: args.snapshot.inboundRecordId,
        })
        .returning();

      if (!event) {
        throw new Error("Failed to create inbound order event");
      }

      if (args.recordPatch) await tx.update(inboundOrderRecords).set({ ...args.recordPatch,
        ...(args.recordPatch.status === "ready" && !current.createdQuoteId && !inboundLinkedOrderId(current) ? { normalizedPayloadJson: { ...(current.normalizedPayloadJson ?? {}), unresolvedEvidenceFingerprint: null, evidenceResolution: null } } : {}), updatedAt: new Date() })
        .where(and(eq(inboundOrderRecords.organizationId, organizationId), eq(inboundOrderRecords.id, inboundRecordId)));
      if (args.recordPatch?.status) stageInboundQueueTransition({ organizationId, recordId: inboundRecordId,
        previousStatus: current.status, nextStatus: args.recordPatch.status, origin: args.automaticProcessing ? 'worker' : 'staff' });
      if (current.sourceType === "email") await this.synchronizeEvidence(organizationId, inboundRecordId, tx);

      return { snapshot, event };
    }, args.automaticProcessing ? 'worker' : 'staff');
  }

  async createQuoteDraftFromInboundReview(
    organizationId: string,
    input: InboundQuoteDraftInput,
  ): Promise<InboundQuoteDraftResult | null> {
    return this.badgeTransaction(async (tx) => {
      await this.lockEvidence(organizationId, input.inboundRecordId, tx);
      const currentReview = await new InboundOrdersRepository(tx as unknown as typeof db).getLatestReviewSnapshot(organizationId, input.inboundRecordId);
      if (!currentReview || currentReview.id !== input.snapshotId) throw new InboundEvidenceConflictError('Saved draft changed during quote preparation. Your work is retained; review the current draft before retrying.');
      await this.assertCurrentEvidence(organizationId, input.inboundRecordId, tx, input.snapshotId);
      const [record] = await tx
        .select()
        .from(inboundOrderRecords)
        .where(
          and(
            eq(inboundOrderRecords.organizationId, organizationId),
            eq(inboundOrderRecords.id, input.inboundRecordId),
          ),
        )
        .limit(1);

      if (record && (inboundLinkedOrderId(record) || (record.normalizedPayloadJson as any)?.combinedParentRecordId)) throw new InboundEvidenceConflictError("Inbound evidence already has an Order linkage or belongs to a combined request; do not create another commercial draft.");
      if (!record || record.createdQuoteId) {
        return null;
      }

      const now = new Date();

      // Keep quote.source aligned with normal staff-created quotes so internal quote lists and permissions include it.
      // Inbound provenance stays on the tenant-scoped inbound relationship,
      // line item specs, and the inbound review event metadata.

      const lineItemRows = input.lineItems.map((lineItem, index) => {
        const hasPriceOverride = lineItem.pricing.priceOverrideMode !== null
          && lineItem.pricing.priceOverrideValueCents !== null;
        const effectiveUnitPriceCents = Math.round(
          lineItem.pricing.lineTotalCents / Math.max(1, lineItem.quantity),
        );
        const calculatedUnitPriceCents = Math.round(
          lineItem.pricing.calculatedLineTotalCents / Math.max(1, lineItem.quantity),
        );
        const priceOverride = hasPriceOverride
          ? {
              mode: lineItem.pricing.priceOverrideMode === "override_unit_after_margin" ? "unit" as const : "total" as const,
              value: lineItem.pricing.priceOverrideValueCents! / 100,
            }
          : null;
        const canonicalPriceOverride = hasPriceOverride
          ? {
              schemaVersion: 1,
              mode: lineItem.pricing.priceOverrideMode,
              valueCents: lineItem.pricing.priceOverrideValueCents,
              valuePercent: null,
              baseCalculatedUnitPriceCents: calculatedUnitPriceCents,
              baseCalculatedTotalCents: lineItem.pricing.calculatedLineTotalCents,
              effectiveUnitPriceCents,
              effectiveTotalCents: lineItem.pricing.lineTotalCents,
              source: lineItem.pricing.priceOverrideSource ?? "staff",
              appliedAt: now.toISOString(),
            }
          : null;
        return ({
        status: "active" as const,
        productId: lineItem.productId,
        productName: lineItem.productName,
        variantId: lineItem.variantId ?? null,
        variantName: null,
        productType: lineItem.productType || "wide_roll",
        width: lineItem.width,
        height: lineItem.height,
        quantity: lineItem.quantity,
        specsJson: {
          inboundRecordId: input.inboundRecordId,
          inboundReviewSnapshotId: input.snapshotId,
          inboundReviewSnapshotVersion: input.snapshotVersion,
          sourceLineItemId: lineItem.sourceLineItemId,
          staffReviewedDraft: lineItem.snapshotJson,
          ...(canonicalPriceOverride ? { priceOverride: canonicalPriceOverride } : {}),
        },
        pbv2TreeVersionId: lineItem.pricing.pbv2TreeVersionId,
        pbv2SnapshotJson: lineItem.pricing.pbv2SnapshotJson,
        // The canonical writer persists the PBV2 keyed object as JSONB; its legacy
        // public insert type still describes the array form of the same column.
        optionSelectionsJson: lineItem.pricing.optionSelectionsJson as unknown as import('@shared/schema').InsertQuoteLineItem['optionSelectionsJson'],
        selectedOptions: lineItem.pricing.selectedOptions,
        pricedAt: now,
        linePrice: lineItem.pricing.lineTotalCents / 100,
        formulaLinePrice: (lineItem.pricing.calculatedLineTotalCents / 100).toFixed(2),
        priceOverride,
        overridePriceCents: hasPriceOverride ? lineItem.pricing.lineTotalCents : null,
        overrideAt: hasPriceOverride ? now : null,
        overrideByUserId: hasPriceOverride ? input.actorUserId : null,
        overrideReason: hasPriceOverride
          ? lineItem.pricing.priceOverrideSource === "po"
            ? "Inbound PO price applied during review"
            : "Inbound staff price override"
          : null,
        priceBreakdown: {
          basePrice: lineItem.pricing.breakdown.baseCents / 100,
          optionsPrice: lineItem.pricing.breakdown.optionsCents / 100,
          total: lineItem.pricing.lineTotalCents / 100,
          formula: "",
          pricingMethod: lineItem.pricing.breakdown.pricingMethod,
          nestingDetails: lineItem.pricing.breakdown.nestingDetails ?? null,
        },
        materialUsages: [],
        taxAmount: "0",
        isTaxableSnapshot: true,
        displayOrder: index,
        isTemporary: false,
        description: lineItem.description ?? null,
        productionNotes: lineItem.notes ?? null,
        createdByUserId: input.actorUserId,
        requiresDesign: false,
        requiresDesignSnapshot: false,
        designBriefRequiredSnapshot: false,
        designPricingModeSnapshot: "none" as const,
        requiresProofApproval: false,
        });
      });

      const quote=await canonicalQuoteOperations.createDraft({organizationId,actorUserId:input.actorUserId,transaction:tx,
        auditDescription:'Created draft quote from reviewed inbound evidence.',payload:{userId:input.actorUserId,source:'internal',label:input.label,
          deadlineJson:input.header?.deadlineJson??null,requestedDueDate:input.header?.requestedDueDate??null,shippingMethod:input.header?.shippingMethod??null,
          customerId:input.customerId??null,contactId:input.contactId??null,customerName:input.customerName??undefined,billToName:input.contactName??input.customerName??null,
          billToCompany:input.customerName??null,billToEmail:input.contactEmail??null,billToPhone:input.contactPhone??null,lineItems:lineItemRows}});
      const createdLineItems=[...quote.lineItems].sort((a,b)=>(a.displayOrder??0)-(b.displayOrder??0));
      // Retain staff-reviewed production notes and the original-vs-override evidence;
      // numbering, totals, proof and design policy belong to the canonical writer.
      for(const [index,line] of createdLineItems.entries()){
        const source=lineItemRows[index];
        await tx.update(quoteLineItems).set({productionNotes:source.productionNotes,formulaLinePrice:source.formulaLinePrice,
          priceOverride:source.priceOverride,overrideAt:source.overrideAt,overrideByUserId:source.overrideByUserId,createdByUserId:input.actorUserId})
          .where(and(eq(quoteLineItems.quoteId,quote.id),eq(quoteLineItems.id,line.id)));
      }

      // Reviewed inbound artwork is stored as a file record. Materialize every
      // requested file as a quote line-item attachment so the normal
      // quote-to-order attachment transfer can preserve it for production.
      for (let index = 0; index < input.lineItems.length; index += 1) {
        const artworkFileIds = Array.from(new Set(input.lineItems[index].artworkFileIds ?? []));
        const allocationByFileId = new Map((input.lineItems[index].artworkAllocations ?? []).map((allocation) => [allocation.fileId, allocation]));
        const quoteLineItem = createdLineItems[index];
        if (artworkFileIds.length === 0) continue;
        if (!quoteLineItem) {
          throw new Error(`Converted quote is missing line item ${index + 1} for inbound artwork attachment.`);
        }

        const artworkFiles = await tx
          .select()
          .from(inboundOrderFiles)
          .where(and(
            eq(inboundOrderFiles.organizationId, organizationId),
            eq(inboundOrderFiles.inboundRecordId, input.inboundRecordId),
            inArray(inboundOrderFiles.id, artworkFileIds),
          ));
        const filesById = new Map(artworkFiles.map((file) => [file.id, file]));

        for (const fileId of artworkFileIds) {
          const file = filesById.get(fileId);
          const attachmentState = (file?.metadataJson as Record<string, unknown> | null)?.attachmentState;
          const unsafe = file?.status === "quarantined"
            || file?.status === "rejected"
            || attachmentState === "blocked_file_type"
            || attachmentState === "scan_pending"
            || attachmentState === "quarantined";
          if (!file?.fileRecordId || unsafe) {
            throw new InboundEvidenceConflictError(`Inbound artwork ${file?.sourceFilename ?? fileId} is unavailable or unsafe and cannot be attached to the Quote. Review its current source-file status and assignment before retrying.`);
          }

          const [createdAttachment] = await tx
            .insert(quoteAttachments)
            .values({
              quoteId: quote.id,
              quoteLineItemId: quoteLineItem.id,
              organizationId,
              fileRecordId: file.fileRecordId,
              uploadedByUserId: input.actorUserId,
              uploadedByName: null,
              fileName: file.sourceFilename ?? "Inbound artwork",
              fileUrl: null,
              fileSize: file.sizeBytes ?? null,
              mimeType: file.mimeType ?? null,
              description: `Artwork attached during inbound review conversion (${input.inboundRecordId}).`,
              originalFilename: file.sourceFilename ?? null,
              sizeBytes: file.sizeBytes ?? null,
              productionQuantity: allocationByFileId.get(fileId)?.productionQuantity ?? defaultNewProductionArtworkAllocation("artwork"),
              productionGroupId: allocationByFileId.get(fileId)?.productionGroupId ?? null,
            })
            .returning({ id: quoteAttachments.id });
          if (!createdAttachment) throw new Error(`Failed to create quote artwork attachment for ${file.sourceFilename ?? fileId}.`);

          await tx
            .update(inboundOrderFiles)
            .set({ createdQuoteAttachmentId: createdAttachment.id, updatedAt: now })
            .where(and(
              eq(inboundOrderFiles.organizationId, organizationId),
              eq(inboundOrderFiles.inboundRecordId, input.inboundRecordId),
              eq(inboundOrderFiles.id, file.id),
            ));
        }
      }

      for (const createdLineItem of createdLineItems) {
        const sourceLineItemId = (createdLineItem.specsJson as any)?.sourceLineItemId;
        if (!sourceLineItemId) continue;

        await tx
          .update(inboundOrderLineItems)
          .set({
            createdQuoteLineItemId: createdLineItem.id,
            updatedAt: now,
          })
          .where(
            and(
              eq(inboundOrderLineItems.organizationId, organizationId),
              eq(inboundOrderLineItems.id, sourceLineItemId),
            ),
          );
      }

      await tx
        .insert(quoteListNotes)
        .values({
          organizationId,
          quoteId: quote.id,
          listLabel: input.listLabel,
          updatedByUserId: input.actorUserId,
        });

      await tx
        .update(inboundOrderRecords)
        .set({
          status: "waiting_on_customer",
          normalizedPayloadJson: { ...(record.normalizedPayloadJson ?? {}), unresolvedEvidenceFingerprint: null,
            quoteGmailAcknowledgementSources: acknowledgementSourceSnapshot(record),
            quoteEvidenceFingerprint: fingerprintInboundEmailEvidence(record, await new InboundOrdersRepository(tx as unknown as typeof db).listFiles(organizationId, input.inboundRecordId)) },
          reviewOutcome: "quote_draft_created",
          createdQuoteId: quote.id,
          matchedQuoteId: quote.id,
          submittedByUserId: input.actorUserId,
          submittedAt: now,
          requiresHumanDecision: false,
          reviewRequiredReason: null,
          updatedAt: now,
        })
        .where(
          and(
            eq(inboundOrderRecords.organizationId, organizationId),
            eq(inboundOrderRecords.id, input.inboundRecordId),
          ),
        );
      stageInboundQueueTransition({ organizationId, recordId: input.inboundRecordId,
        previousStatus: record.status, nextStatus: 'waiting_on_customer', origin: 'staff' });

      await tx
        .insert(inboundOrderEvents)
        .values({
          organizationId,
          inboundRecordId: input.inboundRecordId,
          actorUserId: input.actorUserId,
          actorType: "user",
          eventType: "review.quote_created",
          fromStatus: record.status,
          toStatus: "waiting_on_customer",
          message: `Quote draft #${quote.quoteNumber ?? quote.id.slice(0, 8)} created from reviewed inbound snapshot.`,
          metadataJson: {
            quoteId: quote.id,
            quoteNumber: quote.quoteNumber,
            quoteStatus: quote.status,
            snapshotId: input.snapshotId,
            snapshotVersion: input.snapshotVersion,
            createdLineItems: createdLineItems.length,
            convertedLineItemCount: createdLineItems.length,
            skippedLineItemCount: input.skippedLineItems.length,
            skippedLineItems: input.skippedLineItems,
            conversionMetadata: input.conversionMetadata,
          },
        });

      await tx
        .insert(auditLogs)
        .values(buildInboundQuoteCreatedAuditLogValues({
          organizationId,
          actorUserId: input.actorUserId,
          inboundRecordId: input.inboundRecordId,
          quote,
          record,
          snapshotId: input.snapshotId,
          snapshotVersion: input.snapshotVersion,
          createdLineItemCount: createdLineItems.length,
          skippedLineItemCount: input.skippedLineItems.length,
        }));

      return {
        quote,
        lineItems: createdLineItems,
        skippedLineItems: input.skippedLineItems,
      };
    }).catch((error) => {
      if (isDocumentNumberUniqueViolation(error)) throw toDocumentNumberConflictError(error);
      throw error;
    });
  }

  async markLinkedQuoteCompleted(args: {
    organizationId: string; quoteId: string; actorUserId?: string | null;
    quoteStatus: string; completionSource: "quote_status" | "quote_staff_approval";
  }): Promise<InboundOrderRecord | null> {
    return this.badgeTransaction(async tx => {
      const repository = new InboundOrdersRepository(tx as unknown as typeof db);
      await repository.lockQuoteLinkage(args.organizationId);
      const records = await tx.select().from(inboundOrderRecords).where(and(eq(inboundOrderRecords.organizationId, args.organizationId), eq(inboundOrderRecords.createdQuoteId, args.quoteId))).orderBy(asc(inboundOrderRecords.id));
      for (const reference of records) {
        const record = await repository.lockEvidence(args.organizationId, reference.id, tx);
        if (!record || !inboundIsPending(record) || inboundLinkedOrderId(record) || (record.normalizedPayloadJson as any)?.unresolvedEvidenceFingerprint) continue;
        // Quote approval/status is not evidence of an Order. Keep it waiting.
        await tx.update(inboundOrderRecords).set({ status: "waiting_on_customer", reviewRequiredReason: "Awaiting quote acceptance and Order creation.", updatedAt: new Date() })
          .where(and(eq(inboundOrderRecords.organizationId, args.organizationId), eq(inboundOrderRecords.id, record.id)));
        stageInboundQueueTransition({ organizationId: args.organizationId, recordId: record.id,
          previousStatus: record.status, nextStatus: 'waiting_on_customer', origin: 'staff' });
      }
      return records[0] ?? null;
    });
  }

  /** Canonical Quote conversion calls this inside its existing transaction.
   * Link the actual Order, resolving only evidence used to prepare that Quote. */
  async markLinkedQuoteOrderConverted(args: { organizationId: string; quoteId: string; orderId: string; actorUserId: string }): Promise<void> {
    await this.lockQuoteLinkage(args.organizationId);
    const quote = await this.getQuote(args.organizationId, args.quoteId);
    const [order] = await this.dbInstance.select().from(orders).where(and(eq(orders.organizationId, args.organizationId), eq(orders.id, args.orderId))).limit(1);
    if (!quote || quote.convertedToOrderId !== args.orderId || !order || order.quoteId !== args.quoteId) throw new InboundEvidenceConflictError("Quote-to-Order linkage could not be verified for this organization.");
    const records = await this.dbInstance.select().from(inboundOrderRecords).where(and(eq(inboundOrderRecords.organizationId, args.organizationId), eq(inboundOrderRecords.createdQuoteId, args.quoteId))).orderBy(asc(inboundOrderRecords.id));
    for (const reference of records) {
      const { record, fingerprint, files } = await this.lockForEvidenceHandling(args.organizationId, reference.id);
      if (record.createdOrderId) {
        if (record.createdOrderId !== args.orderId) throw new InboundEvidenceConflictError("Inbound record is already linked to another Order.");
        continue; // Replay never acknowledges later evidence.
      }
      const events = await this.listEvents(args.organizationId, record.id);
      const created = events.find(event => event.eventType === "review.quote_created" && (event.metadataJson as any)?.quoteId === args.quoteId);
      const snapshots = await this.listReviewSnapshots(args.organizationId, record.id);
      const covered = (record.normalizedPayloadJson as any)?.quoteEvidenceFingerprint
        ?? evidenceFingerprintFromSnapshot(snapshots.find(snapshot => snapshot.id === (created?.metadataJson as any)?.snapshotId) ?? null);
      const dismissed = ["ignored", "terminal"].includes(record.status) && !(record.normalizedPayloadJson as any)?.unresolvedEvidenceFingerprint;
      let importComplete = true;
      try { await assertInboundImportComplete(this.dbInstance, record, files); }
      catch (error) { if (error instanceof InboundEvidenceConflictError) importComplete = false; else throw error; }
      const resolves = !dismissed && importComplete && covered === fingerprint;
      const now = new Date();
      await this.dbInstance.update(inboundOrderRecords).set({ createdOrderId: order.id, matchedOrderId: order.id,
        ...(dismissed ? {} : { status: resolves ? "submitted" as const : "needs_review" as const,
          reviewOutcome: resolves ? "order_created" : "new_evidence_requires_review", requiresHumanDecision: !resolves,
          archivedAt: null, submittedAt: now, submittedByUserId: args.actorUserId,
          reviewRequiredReason: resolves ? null : "Linked Order covers earlier or untracked Quote evidence. Review current evidence; the Order was not modified." }),
        normalizedPayloadJson: { ...(record.normalizedPayloadJson ?? {}),
          ...(dismissed ? {} : { unresolvedEvidenceFingerprint: resolves ? null : fingerprint,
            ...(resolves ? { evidenceResolution: { kind: "order", fingerprint: covered, orderId: order.id, actorUserId: args.actorUserId, at: now.toISOString() } } : {}) }) }, updatedAt: now,
      }).where(and(eq(inboundOrderRecords.organizationId, args.organizationId), eq(inboundOrderRecords.id, record.id)));
      stageInboundQueueTransition({ organizationId: args.organizationId, recordId: record.id,
        previousStatus: record.status, nextStatus: dismissed ? record.status : resolves ? 'submitted' : 'needs_review', origin: 'staff' });
      if (resolves) await scheduleGmailAcknowledgement(this.dbInstance, record, order.id, fingerprint);
      else if (!dismissed && covered && !((record.normalizedPayloadJson as any)?.evidenceResolution?.kind === 'dismissed'
        && (record.normalizedPayloadJson as any)?.evidenceResolution?.fingerprint === covered)
        && (record.normalizedPayloadJson as any)?.quoteGmailAcknowledgementSources) {
        // The new reply remains pending. A frozen, reviewed Quote manifest may
        // acknowledge only its earlier evidence after the actual Order exists.
        await scheduleGmailAcknowledgement(this.dbInstance,record,order.id,covered,(record.normalizedPayloadJson as any).quoteGmailAcknowledgementSources);
      }
      await this.dbInstance.insert(inboundOrderEvents).values({ organizationId: args.organizationId, inboundRecordId: record.id,
        actorType: "user", actorUserId: args.actorUserId, eventType: "order.linked_from_quote", fromStatus: record.status,
        toStatus: dismissed ? record.status : resolves ? "submitted" : "needs_review",
        message: resolves ? "Canonical Quote conversion linked the resulting Order to the evidence used for the Quote." : "Resulting Order linked. Current evidence retains its independent review/disposition.",
        metadataJson: { quoteId: args.quoteId, orderId: order.id, coveredFingerprint: covered ?? null, currentFingerprint: fingerprint, resolvesCurrentEvidence: resolves } });
    }
  }

}

export const inboundOrdersRepository = new InboundOrdersRepository();
