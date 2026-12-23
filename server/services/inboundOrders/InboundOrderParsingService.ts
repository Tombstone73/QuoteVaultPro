import { buildProductKnowledgeSearchTerms } from "../../storage/inboundProductKnowledgeMatcher";
import { listActiveShopInstructions } from "../ai/shopInstructions";
import { resolveShopInstructionUses, shopInstructionUseSchema, type ShopInstructionPromptEntry } from "@shared/shopInstructions";
import { explicitInboundCustomerPo } from "@shared/inboundCustomerPo";
import { generateInboundJson } from "./inboundJsonRecovery";
import { suggestInboundJobLabel } from './inboundJobLabelSuggestion';
import { aiProviderResolver } from "../ai/aiProviderResolver";
import { resolveAiProviderCapabilities } from "../ai/providers/providerCapabilities";
import { deadlineCalendarDate, orderDeadlineSchema } from "@shared/orderDeadline";
import { readInboundParsedDraft, withPoShippingInstructions } from './inboundParsedDraft';
import { InboundParseDeadline, InboundParseFailure } from './inboundParseDeadline';
import { INBOUND_PARSE_WORK_MS, INBOUND_PARSE_PERSIST_MS } from '@shared/inboundParseLifecycle';
import { PRINTING_SPECIFICATION_GUIDANCE, printingSidesFromEvidence } from "@shared/printingSpecifications";
import { createHash } from "crypto";
import type { InboundEmailProcessingClaim } from "@shared/inboundEmailProcessing";
import { InboundEvidenceConflictError } from "./inboundEmailEvidenceFingerprint";
import { unresolvedInboundAttachments, type UnresolvedInboundAttachment } from "./inboundEmailImportContext";
import type { InboundOrderFile, InboundOrderParseAttempt, InboundOrderRecord, InboundOrderRecordStatus } from "@shared/schema";
import {
  getManualInboundEvidence,
  inboundOrderParsedDraftSchema,
  inboundOrderReviewDraftPayloadSchema,
  type InboundOrderArtworkLink,
  type InboundOrderCandidate,
  type InboundOrderParsedDraft,
  type InboundOrderParseWarning,
} from "@shared/inboundOrdersApi";
import type { InboundAttachmentClassification } from "@shared/inboundAttachmentClassification";
import { parseAiJsonObject } from "../ai/bugReviewValidator";
import { createConfiguredAiProvider, resolveAiProviderTimeoutMs } from "../ai/providers/configuredProvider";
import {
  AiProviderTimeoutError,
  AiProviderUnavailableError,
  AiProviderResponseError,
  type AiProviderAdapter,
  type AiProviderResponse,
} from "../ai/providers/AiProviderAdapter";
import {
  inboundOrdersRepository,
  type CreateInboundOrderParseAttemptValues,
  type InboundCandidateResult,
  type InboundOrdersRepository,
} from "../../storage/inboundOrders.repo";
import { InboundOrderTransitionError } from "./InboundOrderService";
import {
  inboundOrderEvidenceService,
  reconcileInboundEvidence,
  type InboundOrderEvidenceBundle,
  type ManualAttachmentClassificationEvidence,
} from "./InboundOrderEvidenceService";
import { inferInboundRequestedDate } from "./inboundOrderDateInference";
import { CustomerIntelligenceService } from "./CustomerIntelligenceService";

const INBOUND_ORDER_PARSE_PROMPT_VERSION = "inbound-order-parse-v4-draft-source-and-catalog";
const EDITABLE_REVIEW_DRAFT_KIND = "editable_review_draft";

export type InboundOrderParseResult = {
  draft: InboundOrderParsedDraft | null;
  latestAttempt: InboundOrderParseAttempt;
  record: InboundOrderRecord;
};

type ParsedDimension = {
  width: number;
  height: number;
  unit: "in" | "ft";
  sourceText: string;
  index: number;
};

function clampConfidence(value: unknown): number {
  const numeric = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(numeric)) return 0;
  return Math.max(0, Math.min(100, Math.round(numeric)));
}

function stringValue(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function numberValue(value: unknown): number | null {
  const numeric = typeof value === "number" ? value : Number(value);
  return Number.isFinite(numeric) && numeric > 0 ? numeric : null;
}

function combinedInboundEvidence(record: InboundOrderRecord): Array<Record<string, unknown>> {
  const normalized = record.normalizedPayloadJson && typeof record.normalizedPayloadJson === "object" && !Array.isArray(record.normalizedPayloadJson)
    ? record.normalizedPayloadJson as Record<string, unknown>
    : {};
  const sources = normalized.combinedSources;
  if (!Array.isArray(sources)) return [];
  return sources.filter((source): source is Record<string, unknown> => (
    Boolean(source) && typeof source === "object" && !Array.isArray(source)
  ));
}

const QUANTITY_WORD_VALUES: Record<string, number> = {
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  dozen: 12,
};

const PRINT_ITEM_WORDS = [
  "banner",
  "banners",
  "decal",
  "decals",
  "magnet",
  "magnets",
  "poster",
  "posters",
  "print",
  "prints",
  "sign",
  "signs",
  "sticker",
  "stickers",
  "wrap",
  "wraps",
];

const STRUCTURED_PRODUCT_ALIASES: Array<{ productName: string; materialText?: string; pattern: RegExp; confidence: number }> = [
  { productName: "Yard Signs", pattern: /\b(?:yard\s+signs?|lawn\s+signs?)\b/i, confidence: 88 },
  { productName: "Coroplast", materialText: "Coroplast", pattern: /\b(?:coroplast|corrugated\s+plastic)\b/i, confidence: 88 },
  { productName: "Banner", pattern: /\b(?:vinyl\s+)?banners?\b/i, confidence: 86 },
  { productName: "Foam Board", materialText: "Foam Core", pattern: /\b(?:foam\s*core|foam\s*board)\b/i, confidence: 84 },
  { productName: "Magnet", pattern: /\bmagnet(?:s|ic)?\b/i, confidence: 82 },
  { productName: "Decal", pattern: /\bdecals?\b/i, confidence: 82 },
  { productName: "Sticker", pattern: /\bstickers?\b/i, confidence: 82 },
  { productName: "Poster", pattern: /\bposters?\b/i, confidence: 80 },
];

const STRUCTURED_OPTION_PATTERNS: Array<{ text: string; pattern: RegExp; finishing?: boolean }> = [
  { text: "pole pocket", pattern: /\bpole\s+pockets?\b/i, finishing: true },
  { text: "3 inch pole pocket", pattern: /\b3\s*(?:"|in|inch|inches)?\s*pole\s+pockets?\b/i, finishing: true },
  { text: "top and bottom pole pockets", pattern: /\bpole\s+pockets?\b[\s\S]{0,60}\btop\s+(?:and|&)\s+bottom\b|\btop\s+(?:and|&)\s+bottom\b[\s\S]{0,60}\bpole\s+pockets?\b/i, finishing: true },
  { text: "grommets", pattern: /\bgrommet(?:s|ed)?\b/i, finishing: true },
  { text: "hems", pattern: /\bhem(?:s|med)?\b/i, finishing: true },
  { text: "rounded corners", pattern: /\brounded\s+corners?\b/i, finishing: true },
  { text: "contour cut", pattern: /\b(?:contour|die)\s+cut\b/i, finishing: true },
  { text: "lamination", pattern: /\blaminat(?:e|ed|ion)\b/i, finishing: true },
  { text: "h-stakes", pattern: /\bh[-\s]?stakes?\b/i, finishing: true },
  { text: "drill holes", pattern: /\bdrill(?:ed)?\s+holes?\b/i, finishing: true },
  { text: "mounting hardware", pattern: /\bmounting\s+hardware\b/i, finishing: true },
  { text: "white ink", pattern: /\bwhite\s+ink\b/i },
];

const ARTWORK_FILENAME_PATTERN = /\b[\w .#()'-]{1,120}\.(?:ai|eps|pdf|psd|indd|jpg|jpeg|png|tif|tiff|svg)\b/gi;

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function warning(code: string, message: string, severity: InboundOrderParseWarning["severity"] = "warning", fieldPath?: string): InboundOrderParseWarning {
  return { code, message, severity, fieldPath: fieldPath ?? null };
}

function toError(message: string, code = "parse_failed") {
  return { code, message };
}

type InboundParseStage =
  | "evidence_collection"
  | "prompt_construction"
  | "provider_resolution"
  | "provider_request"
  | "response_validation"
  | "candidate_resolution"
  | "draft_validation";

function parseStageFailureMessage(stage: InboundParseStage, error: unknown): string {
  if (error instanceof InboundParseFailure) return error.message;
  if (error instanceof AiProviderUnavailableError) return "AI provider is not configured for order parsing.";
  if (error instanceof AiProviderTimeoutError) return error.message;
  if (error instanceof AiProviderResponseError) {
    if (error.kind === "authentication_failure") return "AI provider authentication failed for order parsing.";
    if (error.kind === "rate_limit") return "AI provider rate limit prevented this parse. Retry later.";
    if (error.kind === "truncated_output") return "AI provider output exceeded the bounded budget after one recovery attempt. No incomplete draft was accepted. Retry Parse with fewer source documents or continue manual entry; staff edits are retained.";
    if (error.kind === "malformed_response" || error.kind === "empty_response") return "AI provider returned an unusable order-parse response.";
    return "AI provider request failed for order parsing.";
  }
  if (stage === "evidence_collection") return "Inbound evidence preparation failed. Source evidence remains available for retry.";
  if (stage === "prompt_construction") return "Inbound parse prompt preparation failed. Source evidence remains available for retry.";
  if (stage === "candidate_resolution") return "Inbound candidate resolution failed. Source evidence remains available for retry.";
  if (stage === "response_validation") return "AI response could not be validated as an inbound order draft.";
  return "AI parsing failed. Source evidence remains available for retry.";
}

function parseStageFailureCode(stage: InboundParseStage, error: unknown): string {
  if (error instanceof InboundParseFailure) return error.code;
  if (error instanceof AiProviderTimeoutError) return "timeout";
  if (error instanceof AiProviderUnavailableError) return "provider_unavailable";
  if (error instanceof AiProviderResponseError) return `provider_${error.kind}`;
  return `${stage}_failed`;
}

function uniqueIds(candidates: InboundCandidateResult[]): string[] {
  return Array.from(new Set(candidates.map((candidate) => candidate.id)));
}

function candidateDto(candidate: InboundCandidateResult): InboundOrderCandidate {
  return {
    id: candidate.id,
    label: candidate.label,
    confidence: clampConfidence(candidate.confidence),
    reason: candidate.reason,
    metadata: candidate.metadata ?? {},
  };
}

function normalizeStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map(stringValue).filter((item): item is string => Boolean(item));
}

function normalizeWarnings(value: unknown): InboundOrderParseWarning[] {
  if (!Array.isArray(value)) return [];
  return value.map((item) => {
    if (typeof item === "string") return warning("ai_warning", item, "warning");
    if (!item || typeof item !== "object" || Array.isArray(item)) return null;
    const record = item as Record<string, unknown>;
    const message = stringValue(record.message) ?? stringValue(record.reason);
    if (!message) return null;
    const severityRaw = stringValue(record.severity);
    const severity = severityRaw === "blocking" || severityRaw === "info" ? severityRaw : "warning";
    return warning(
      stringValue(record.code) ?? "ai_warning",
      message,
      severity,
      stringValue(record.fieldPath) ?? undefined,
    );
  }).filter((item): item is InboundOrderParseWarning => Boolean(item));
}

function normalizeMissingDecisions(value: unknown): InboundOrderParsedDraft["missingDecisions"] {
  if (!Array.isArray(value)) return [];
  return value.map((item, index) => {
    if (typeof item === "string" && item.trim()) {
      return {
        field: `missing_${index + 1}`,
        label: item.trim(),
        reason: item.trim(),
        severity: "warning" as const,
      };
    }
    if (!item || typeof item !== "object" || Array.isArray(item)) return null;
    const record = item as Record<string, unknown>;
    const label = stringValue(record.label) ?? stringValue(record.field) ?? `Missing decision ${index + 1}`;
    return {
      field: stringValue(record.field) ?? label.toLowerCase().replace(/[^a-z0-9]+/g, "_"),
      label,
      reason: stringValue(record.reason) ?? label,
      severity: stringValue(record.severity) === "blocking" ? "blocking" : "warning",
    };
  }).filter((item): item is InboundOrderParsedDraft["missingDecisions"][number] => Boolean(item));
}

function parseWarningsForStorage(draft: InboundOrderParsedDraft): InboundOrderParseWarning[] {
  return [
    ...draft.globalWarnings,
    ...draft.customer.warnings,
    ...draft.order.warnings,
    ...draft.lineItems.flatMap((lineItem) => lineItem.warnings),
    ...draft.artwork.flatMap((artwork) => artwork.warnings),
  ];
}

function combinedLineItemText(lineItem: InboundOrderParsedDraft["lineItems"][number]): string {
  return [
    lineItem.sourceText,
    lineItem.productName,
    lineItem.materialText,
    ...lineItem.optionTexts,
    ...lineItem.finishingTexts,
    ...lineItem.artworkRefs,
  ].filter(Boolean).join(" ");
}

function hasDimensionSignal(lineItem: InboundOrderParsedDraft["lineItems"][number]): boolean {
  if (lineItem.width && lineItem.height) return true;
  const text = combinedLineItemText(lineItem);
  return /\b\d+(?:\.\d+)?\s*(?:in|inch|inches|ft|feet|foot|mm|cm)?\s*(?:x|by|×)\s*\d+(?:\.\d+)?\b/i.test(text)
    || /\b\d+(?:\.\d+)?\s*(?:in|inch|inches|ft|feet|foot|mm|cm)\b/i.test(text);
}

function lineItemIntent(lineItem: InboundOrderParsedDraft["lineItems"][number]): "yard_sign" | "banner" | "sticker" | "custom_size" | null {
  const text = combinedLineItemText(lineItem).toLowerCase();
  if (/\b(yard|lawn|political|realtor|event)\s+signs?\b/.test(text) || /\bcoroplast\b/.test(text)) return "yard_sign";
  if (/\bbanners?\b/.test(text)) return "banner";
  if (/\b(stickers?|decals?|labels?)\b/.test(text)) return "sticker";
  if (/\bcustom\s+size\b/.test(text)) return "custom_size";
  return null;
}

function lineItemTemplate(): InboundOrderParsedDraft["lineItems"][number] {
  return {
    sourceText: null,
    productName: null,
    candidateProductIds: [],
    productCandidates: [],
    quantity: null,
    width: null,
    height: null,
    dimensionsUnit: null,
    materialText: null,
    optionTexts: [],
    finishingTexts: [],
    artworkRefs: [],
    confidence: 0,
    warnings: [],
  };
}

function missingDecision(field: string, label: string, reason: string, severity: "warning" | "blocking" = "warning") {
  return { field, label, reason, severity };
}

function parseResultSummary(draft: unknown): Record<string, unknown> {
  if (!draft || typeof draft !== "object" || Array.isArray(draft)) {
    return {
      extractedCustomer: null,
      extractedContact: null,
      extractedLineItemCount: 0,
      extractedAttachmentCount: 0,
      poCandidateCount: 0,
      missingDecisionCount: 0,
      reviewDraftPersisted: false,
    };
  }
  const parsedDraft = draft as Partial<InboundOrderParsedDraft>;
  const evidenceItems = parsedDraft.evidence?.items ?? [];
  return {
    extractedCustomer: parsedDraft.customer?.companyName ?? parsedDraft.customer?.sourceName ?? null,
    extractedContact: parsedDraft.customer?.sourceEmail ?? null,
    extractedLineItemCount: parsedDraft.lineItems?.length ?? 0,
    extractedAttachmentCount: parsedDraft.artwork?.length ?? 0,
    poCandidateCount: evidenceItems.filter((item) => item.type === "PDF_ATTACHMENT" && item.documentType === "purchase_order").length,
    missingDecisionCount: parsedDraft.missingDecisions?.length ?? 0,
    reviewDraftPersisted: false,
  };
}

export class InboundOrderParsingService {
  constructor(
    private readonly repository = inboundOrdersRepository,
    private readonly providerFactory: () => AiProviderAdapter | null = createConfiguredAiProvider,
    private readonly evidenceService = inboundOrderEvidenceService,
    private readonly customerIntelligence = new CustomerIntelligenceService(repository as any),
    private readonly parseTimeoutMs = INBOUND_PARSE_WORK_MS,
    private readonly resolveDocumentVision = async (organizationId: string) => {
      const config = await aiProviderResolver.resolveProvider({ orgId: organizationId, feature: "order_parsing" });
      return config.enabled && resolveAiProviderCapabilities(config).vision;
    },
  ) {}

  async parseInboundOrderRecord(args: {
    organizationId: string;
    inboundRecordId: string;
    actorUserId: string;
    automaticProcessing?: InboundEmailProcessingClaim;
    signal?: AbortSignal;
    parseOperationId?: string;
  }): Promise<InboundOrderParseResult> {
    const deadline = new InboundParseDeadline(args, this.parseTimeoutMs, args.signal, args.parseOperationId);
    try { return await this.parseWithDeadline(args, deadline); } finally {
      deadline.dispose();
      const cleanup = new InboundParseDeadline(args, INBOUND_PARSE_PERSIST_MS, undefined, deadline.id);
      try { await cleanup.run('claim_release', () => this.repository.releaseParseOperation(args.organizationId,args.inboundRecordId,deadline.id)); }
      catch { console.warn('[InboundParse]',{organizationId:args.organizationId,inboundRecordId:args.inboundRecordId,parseAttemptId:deadline.id,category:'claim_release_deferred_to_expiry'}); }
      finally { cleanup.dispose(); }
    }
  }

  private async parseWithDeadline(args: {
    organizationId:string; inboundRecordId:string; actorUserId:string;
    automaticProcessing?:InboundEmailProcessingClaim; signal?:AbortSignal;
  }, deadline:InboundParseDeadline):Promise<InboundOrderParseResult> {
    let record = await deadline.run('request_lookup', () => this.repository.getRecord(args.organizationId, args.inboundRecordId));
    if (!record) {
      throw new InboundOrderTransitionError("Inbound order record not found", 404);
    }

    this.assertParseAllowed(record);
    // Capture a coherent source version before external evidence/AI reads.
    // No database lock survives this call.
    const evidenceState = record.sourceType === "email"
      ? await deadline.run('evidence_version', () => this.repository.getEvidenceState(args.organizationId, args.inboundRecordId)) : null;
    if (evidenceState) record = evidenceState.record;
    const evidenceFingerprint = evidenceState?.fingerprint ?? null;
    const unresolvedAttachments = record.sourceType === "email"
      ? unresolvedInboundAttachments(evidenceState?.files ?? []) : [];
    const importIncomplete = record.sourceType === "email" && record.normalizedPayloadJson?.importIncomplete === true;
    const incompleteEvidence = importIncomplete || unresolvedAttachments.length > 0;
    if (args.automaticProcessing && args.automaticProcessing.evidenceFingerprint !== evidenceFingerprint) throw new InboundEvidenceConflictError();

    await deadline.run('parse_claim', () => this.repository.updateRecordWithEvent({
      automaticProcessing: args.automaticProcessing,
      organizationId: args.organizationId,
      inboundRecordId: args.inboundRecordId,
      patch: {
        status: "waiting_on_customer",
        requiresHumanDecision: true,
        reviewRequiredReason: "AI parsing in progress.",
      },
      event: {
        actorUserId: args.actorUserId,
        actorType: "user",
        eventType: "parse.requested",
        fromStatus: record.status,
        toStatus: "waiting_on_customer",
        message: null,
        metadataJson: {
          parseOperationId: deadline.id,
          expiresAt: deadline.started + this.parseTimeoutMs + INBOUND_PARSE_PERSIST_MS,
          phase: "inbound_orders_phase_2",
          reviewOnly: true,
        },
      },
    }));

    let rawPromptHash: string | null = null;
    let stage: InboundParseStage = "evidence_collection";
    let validatedFields: InboundOrderParsedDraft | null = null;
    try {
      const evidenceBundle = await deadline.run('evidence_collection', () => this.buildEvidenceBundle(args.organizationId, record!, evidenceState?.files, deadline));
      const unreadablePo = evidenceBundle.items.find(item => item.documentType === 'purchase_order' && item.extractionStatus === 'failed'
        && evidenceState?.files.some(file => file.id === item.sourceId && file.fileRecordId && file.status !== 'quarantined' && file.status !== 'rejected'));
      if (unreadablePo) {
        const noText = unreadablePo.warnings.find(item => item.code === 'pdf_no_text');
        throw new InboundParseFailure(noText ? 'pdf_no_text' : 'attachment_unavailable', noText?.message ?? 'Unable to retrieve or extract PO attachment. Review its download and source file, then Retry Parse. No PO details were inferred.', 'evidence_collection');
      }
      stage = "prompt_construction";
      const prompt = await deadline.run('prompt_construction', () => this.buildInboundOrderParsePrompt(args.organizationId, record!, evidenceBundle, unresolvedAttachments, importIncomplete));
      rawPromptHash = createHash("sha256").update(prompt.system).update("\n").update(prompt.user).digest("hex");
      stage = "provider_resolution";
      const provider = this.providerFactory();

      if (!provider) {
        const attempt = await this.storeAttemptAndUpdateRecord({
          parseOperationId: deadline.id,
          automaticProcessing: args.automaticProcessing,
          evidenceFingerprint,
          organizationId: args.organizationId,
          inboundRecordId: args.inboundRecordId,
          actorUserId: args.actorUserId,
          previousStatus: "waiting_on_customer",
          attempt: {
            organizationId: args.organizationId,
            inboundOrderRecordId: args.inboundRecordId,
            status: "failed",
            provider: null,
            model: null,
            rawPromptHash,
            rawResponse: null,
            repairedResponse: null,
            parsedDraft: null,
            confidence: 0,
            warnings: [],
            errors: [toError("AI provider is not configured.", "provider_unavailable")],
          },
          finalStatus: "needs_review",
          reviewRequiredReason: "AI provider is not configured. Source evidence remains available for retry.",
        });
        return this.resultFromAttempt(args.organizationId, args.inboundRecordId, attempt);
      }

      stage = "provider_request";
      const response = await generateInboundJson(provider, {
        orgId: args.organizationId,
        feature: "order_parsing",
        reasoning: "low",
        system: prompt.system,
        user: prompt.user,
        currentImages: evidenceBundle.pageImages?.map(page => page.image),
        promptVersion: INBOUND_ORDER_PARSE_PROMPT_VERSION,
        signal: deadline.signal,
        timeoutMs: Math.min(resolveAiProviderTimeoutMs(), 45_000),
        timeoutUseCase: "inbound_order_parsing",
      }, deadline);

      stage = "response_validation";
      const rawObject = parseAiJsonObject(response.rawText);
      const validation = this.validateInboundOrderParseResult(rawObject);
      const repaired = validation.success
        ? { draft: validation.draft, repairedResponse: null, repaired: false, warnings: [] as InboundOrderParseWarning[] }
        : this.repairInboundOrderParseResult(rawObject, record);
      validatedFields = repaired.draft;
      const refinedDraft = this.refineParsedDraft(record, {
        ...repaired.draft,
        lineItems: repaired.draft.lineItems.map(line => {
          if (!line.proposedProductId || !prompt.catalogCandidateIds.has(line.proposedProductId)) {
            return { ...line, proposedProductId: null, productProposalReason: null, shopInstructionUses: undefined };
          }
          const instructions = resolveShopInstructionUses(prompt.shopInstructions, line.shopInstructionUses);
          const reason = [...instructions.map(use => "Shop instruction “" + use.title + "” — " + use.reason), line.productProposalReason].filter(Boolean);
          return { ...line, productProposalReason: reason.join("\n").slice(0, 1000) || null, shopInstructionUses: undefined };
        }),
      }, evidenceBundle);
      stage = "candidate_resolution";
      const draftWithCandidates = await deadline.run('candidate_resolution', () => this.addCandidateMatches(args.organizationId, refinedDraft));
      const draftWithCustomerIntelligence = await deadline.run('candidate_resolution', () => this.attachCustomerIntelligence(args.organizationId, draftWithCandidates));
      const draftWithPromptWarnings = prompt.warnings.length > 0
        ? {
          ...draftWithCustomerIntelligence,
          globalWarnings: [...draftWithCustomerIntelligence.globalWarnings, ...prompt.warnings],
        }
        : draftWithCustomerIntelligence;
      const coveredDraft = incompleteEvidence ? {
        ...draftWithPromptWarnings,
        globalWarnings: [
          ...draftWithPromptWarnings.globalWarnings,
          warning("incomplete_email_evidence", "Incomplete review draft: available email and accessible documents were parsed; unresolved attachments were not inspected. Approval requires complete evidence.", "blocking"),
          ...unresolvedAttachments.map(file => warning("attachment_unresolved", `${file.filename}: ${file.reason} ${file.action}`, "blocking", `attachments.${file.fileId}`)),
        ],
        missingDecisions: [
          ...draftWithPromptWarnings.missingDecisions,
          ...(!draftWithPromptWarnings.missingDecisions.some(item => item.field === "attachments")
            ? [missingDecision("attachments", "Resolve pending attachments", "Review the unresolved attachment manifest and reconcile new evidence before approval.", "blocking")]
            : []),
        ],
      } : draftWithPromptWarnings;
      stage = "draft_validation";
      const finalValidation = inboundOrderParsedDraftSchema.safeParse(coveredDraft);
      if (!finalValidation.success) {
        const fields = [...new Set(finalValidation.error.issues.map(issue => issue.path.join('.')))].slice(0, 5).join(', ');
        throw new InboundParseFailure('draft_validation_failed', `Parsed fields could not be prepared for review (${fields}). Available validated fields are retained; review manually or Retry Parse.`, stage);
      }
      const score = this.scoreInboundOrderParseResult(coveredDraft);
      const finalWarnings = [
        ...parseWarningsForStorage(coveredDraft),
        ...repaired.warnings,
      ];
      const finalStatus = incompleteEvidence ? "needs_review" : this.resolveParsedRecordStatus(coveredDraft, score);
      const attemptStatus = repaired.repaired ? "repaired" : "success";

      const attempt = await this.storeAttemptAndUpdateRecord({
          parseOperationId: deadline.id,
        automaticProcessing: args.automaticProcessing,
        evidenceFingerprint,
        organizationId: args.organizationId,
        inboundRecordId: args.inboundRecordId,
        actorUserId: args.actorUserId,
        previousStatus: "waiting_on_customer",
        attempt: {
          organizationId: args.organizationId,
          inboundOrderRecordId: args.inboundRecordId,
          status: attemptStatus,
          provider: response.provider,
          model: response.model,
          rawPromptHash,
          rawResponse: { ...this.responseForStorage(response, rawObject), incompleteEvidence: {
            evidenceFingerprint, importIncomplete, unresolvedAttachments,
          } },
          repairedResponse: repaired.repairedResponse,
          parsedDraft: coveredDraft,
          confidence: score,
          warnings: finalWarnings,
          errors: [],
        },
        finalStatus,
        reviewRequiredReason: finalStatus === "ready"
          ? null
          : "AI parsing found warnings or missing decisions that need staff review.",
      });

      return this.resultFromAttempt(args.organizationId, args.inboundRecordId, attempt);
    } catch (error: any) {
      if (error instanceof InboundEvidenceConflictError) throw error;
      console.warn('[InboundParse]', {organizationId:args.organizationId,inboundRecordId:args.inboundRecordId,parseAttemptId:deadline.id,stage,durationMs:Date.now()-deadline.started,
        category:parseStageFailureCode(stage,error),...(error instanceof AiProviderTimeoutError ? {providerTimeoutMs:error.timeoutMs} : {})});
      const providerError = parseStageFailureMessage(stage, error);
      const attempt = await this.storeAttemptAndUpdateRecord({
          parseOperationId: deadline.id,
        automaticProcessing: args.automaticProcessing,
        evidenceFingerprint,
        organizationId: args.organizationId,
        inboundRecordId: args.inboundRecordId,
        actorUserId: args.actorUserId,
        previousStatus: "waiting_on_customer",
        attempt: {
          organizationId: args.organizationId,
          inboundOrderRecordId: args.inboundRecordId,
          status: "failed",
          provider: error instanceof AiProviderTimeoutError || error instanceof AiProviderResponseError ? error.provider : null,
          model: error instanceof AiProviderTimeoutError || error instanceof AiProviderResponseError ? error.model : null,
          rawPromptHash,
          rawResponse: error instanceof AiProviderResponseError
            ? {
              provider: error.provider,
              model: error.model,
              requestMetadata: error.responseMetadata ?? {},
              providerRequestId: error.providerRequestId,
            }
            : null,
          repairedResponse: null,
          parsedDraft: stage === "draft_validation" && validatedFields ? {
            ...validatedFields,
            globalWarnings: [...validatedFields.globalWarnings, warning("draft_validation_failed", providerError, "warning")],
          } : null,
          confidence: 0,
          warnings: [],
          errors: [toError(providerError, parseStageFailureCode(stage, error))],
        },
        finalStatus: "needs_review",
        reviewRequiredReason: `${providerError} Source evidence remains available for retry.`,
      });
      return this.resultFromAttempt(args.organizationId, args.inboundRecordId, attempt);
    }
  }

  async getDraftPreview(args: {
    organizationId: string;
    inboundRecordId: string;
  }): Promise<{ draft: InboundOrderParsedDraft | null; latestAttempt: InboundOrderParseAttempt | null }> {
    const record = await this.repository.getRecord(args.organizationId, args.inboundRecordId);
    if (!record) {
      throw new InboundOrderTransitionError("Inbound order record not found", 404);
    }
    const latestAttempt = await this.repository.getLatestParseAttempt(args.organizationId, args.inboundRecordId);
    return {
      latestAttempt,
      draft: this.parsedDraftFromAttempt(latestAttempt),
    };
  }

  async listParseAttempts(args: {
    organizationId: string;
    inboundRecordId: string;
  }): Promise<InboundOrderParseAttempt[]> {
    const record = await this.repository.getRecord(args.organizationId, args.inboundRecordId);
    if (!record) {
      throw new InboundOrderTransitionError("Inbound order record not found", 404);
    }
    return this.repository.listParseAttempts(args.organizationId, args.inboundRecordId);
  }

  async buildEvidenceBundle(organizationId: string, record: InboundOrderRecord, capturedFiles?: InboundOrderFile[], deadline?: InboundParseDeadline): Promise<InboundOrderEvidenceBundle> {
    const storedFiles = capturedFiles ?? await this.repository.listFiles(organizationId, record.id);
    const primary = record.purchaseOrderSourceFileId
      ? storedFiles.find(file => file.metadataJson.purchaseOrderReviewOriginalFileId === record.purchaseOrderSourceFileId) : null;
    if (record.purchaseOrderSourceFileId && !primary) {
      throw new InboundParseFailure("attachment_unavailable", "The selected PO document is unavailable. Review the source email before trying again.", "evidence_collection");
    }
    // Artwork stays available in the review picker, but cannot supply another
    // attachment's lines or PO number to the selected document's parse.
    const files = primary ? [primary] : storedFiles;
    const manualClassifications = await this.getManualAttachmentClassifications(organizationId, record.id);
    if (primary) manualClassifications.set(`file:${primary.id}`, { classification: "PO" });
    const vision = files.some(file => /pdf/i.test(file.mimeType ?? "") || /\.pdf$/i.test(file.sourceFilename ?? ""))
      ? await this.resolveDocumentVision(organizationId).catch(() => false) : false;
    return this.evidenceService.buildEvidenceBundle({
      vision,
      organizationId,
      record,
      files,
      manualClassifications,
      deadline,
    });
  }

  private async getManualAttachmentClassifications(
    organizationId: string,
    inboundRecordId: string,
  ): Promise<Map<string, ManualAttachmentClassificationEvidence>> {
    const listReviewSnapshots = (this.repository as Partial<InboundOrdersRepository>).listReviewSnapshots;
    if (typeof listReviewSnapshots !== "function") return new Map();
    const listChildren = (this.repository as Partial<InboundOrdersRepository>).listCombinedChildRecords;
    const childRecords = typeof listChildren === "function"
      ? await listChildren.call(this.repository, organizationId, inboundRecordId)
      : [];
    const snapshots = (await Promise.all([inboundRecordId, ...childRecords.map((record) => record.id)].map((recordId) => (
      listReviewSnapshots.call(this.repository, organizationId, recordId)
    )))).flat().sort((left,right)=>new Date(right.createdAt).getTime()-new Date(left.createdAt).getTime());
    const parsedDrafts = snapshots
      .filter((candidate) => {
        const payload = candidate.payloadJson && typeof candidate.payloadJson === "object" && !Array.isArray(candidate.payloadJson)
          ? candidate.payloadJson as Record<string, unknown>
          : null;
        const metadata = payload?.metadata && typeof payload.metadata === "object" && !Array.isArray(payload.metadata)
          ? payload.metadata as Record<string, unknown>
          : null;
        return stringValue(metadata?.snapshotKind) === EDITABLE_REVIEW_DRAFT_KIND;
      })
      .map((snapshot) => inboundOrderReviewDraftPayloadSchema.safeParse(snapshot.payloadJson))
      .filter((parsed): parsed is { success: true; data: import("@shared/inboundOrdersApi").InboundOrderReviewDraftPayload } => parsed.success)
      .map((parsed) => parsed.data);
    const links = parsedDrafts.flatMap((draft) => [
      ...draft.reviewedArtworkJson.unassignedAttachments,
      ...draft.reviewedLineItemsJson.flatMap((lineItem) => lineItem.artworkLinks),
    ]);
    const manual = links.filter((link) => link.manualOverride || link.classificationSource === "manual_override");
    const map = new Map<string, ManualAttachmentClassificationEvidence>();
    for (const link of manual) {
      const classification = this.manualClassificationFromLink(link);
      if (!classification) continue;
      const evidence: ManualAttachmentClassificationEvidence = {
        classification,
        automaticClassification: link.automaticClassification ?? null,
        automaticConfidence: link.automaticClassificationConfidence ?? null,
        automaticReasons: link.automaticClassificationReasons ?? [],
        learningEvidence: link.learningEvidence as Record<string, unknown> | null | undefined,
      };
      if (!map.has(`file:${link.fileId}`)) map.set(`file:${link.fileId}`, evidence);
      if (link.fileRecordId && !map.has(`record:${link.fileRecordId}`)) map.set(`record:${link.fileRecordId}`, evidence);
    }
    return map;
  }

  private manualClassificationFromLink(link: InboundOrderArtworkLink): InboundAttachmentClassification | null {
    const value = link.classification;
    if (value === "PO" || value === "ARTWORK" || value === "REFERENCE" || value === "IGNORE_INLINE" || value === "OTHER") return value;
    if (link.role === "po") return "PO";
    if (link.role === "artwork") return "ARTWORK";
    if (link.role === "reference") return "REFERENCE";
    if (link.role === "ignore_inline") return "IGNORE_INLINE";
    return null;
  }

  async buildInboundOrderParsePrompt(
    organizationId: string,
    record: InboundOrderRecord,
    evidenceBundle?: InboundOrderEvidenceBundle,
    unresolvedAttachments: UnresolvedInboundAttachment[] = [],
    importIncomplete = false,
  ): Promise<{ system: string; user: string; warnings: InboundOrderParseWarning[]; catalogCandidateIds: ReadonlySet<string>; shopInstructions: ShopInstructionPromptEntry[] }> {
    const evidence = getManualInboundEvidence(record);
    const shopInstructions = await listActiveShopInstructions(organizationId).catch(() => []);
    const bundle = evidenceBundle ?? await this.buildEvidenceBundle(organizationId, record);
    const sourceEvidence = {
      recordId: record.id,
      sourceType: record.sourceType,
      status: record.status,
      receivedAt: record.receivedAt,
      reference: evidence.reference,
      senderName: evidence.senderName,
      senderEmail: evidence.senderEmail,
      subject: evidence.subject,
      bodyText: evidence.bodyText,
      notes: evidence.notes,
      combinedMessages: combinedInboundEvidence(record).map((source) => {
        const sourceEvidence = source.evidence && typeof source.evidence === "object" && !Array.isArray(source.evidence)
          ? source.evidence as Record<string, unknown>
          : {};
        return {
          recordId: stringValue(source.recordId),
          receivedAt: stringValue(source.receivedAt),
          senderName: stringValue(sourceEvidence.senderName),
          senderEmail: stringValue(sourceEvidence.senderEmail),
          subject: stringValue(sourceEvidence.subject),
          bodyText: stringValue(sourceEvidence.bodyText),
          notes: stringValue(sourceEvidence.notes),
        };
      }),
      evidenceItems: bundle.items.map((item) => ({
        type: item.type,
        label: item.label,
        sourceId: item.sourceId,
        fileName: item.fileName,
        artworkTrimBox: item.artworkTrimBox && { widthIn: item.artworkTrimBox.widthIn, heightIn: item.artworkTrimBox.heightIn },
        rawText: item.rawText,
        pageCount: item.pageCount,
        documentType: item.documentType,
        documentConfidence: item.documentConfidence,
        manualClassificationUsed: item.manualClassificationUsed,
        automaticClassification: item.automaticClassification,
        manualClassification: item.manualClassification,
        finalClassification: item.finalClassification,
        classificationInfluence: item.classificationInfluence,
        learningEvidence: item.learningEvidence,
        warnings: item.warnings,
        poSummary: item.poSummary,
      })),
      visualPages: bundle.pageImages?.map(({sourceId,page},index)=>({imageIndex:index+1,sourceId,page})) ?? [],
      evidenceConflicts: bundle.conflicts,
      evidenceReconciliation: bundle.reconciliation ?? null,
      evidenceCoverage: { incomplete: importIncomplete || unresolvedAttachments.length > 0, importIncomplete, unresolvedAttachments },
    };
    let customerIntelligence = null;
    const promptWarnings: InboundOrderParseWarning[] = [];
    try {
      customerIntelligence = await this.customerIntelligence.buildSummaryForSourceEvidence({
        organizationId,
        senderEmail: evidence.senderEmail,
        senderName: evidence.senderName,
        companyName: evidence.senderName,
      });
    } catch (error) {
      // Customer history is advisory. A history-query failure must never block
      // a review-first parse that can be completed from the actual email/PO.
      console.warn("[INBOUND_ORDER_PARSE] Customer intelligence was unavailable; continuing with source evidence.", {
        organizationId,
        inboundRecordId: record.id,
        errorName: error instanceof Error ? error.name : "unknown",
      });
      promptWarnings.push(warning(
        "customer_intelligence_unavailable",
        "Customer history context was unavailable; parsing used the source evidence only.",
        "info",
      ));
    }

    let catalog: InboundCandidateResult[] = [];
    const catalogEvidence = [evidence.subject, evidence.bodyText, ...bundle.items.map(item => item.rawText)].filter(Boolean).join("\n").slice(0, 12000);
    try {
      const candidates = await this.repository.searchProductCandidates({
        organizationId,
        sourceText: catalogEvidence,
        limit: 8,
        includeDraftContext: true,
      });
      if (Array.isArray(candidates)) catalog = candidates;
      // Treat applicable guidance as another catalog lead, independently of direct evidence.
      // Only the model selects a product, and it can only select IDs offered by PH.
      const sourceTerms = new Set(buildProductKnowledgeSearchTerms({ sourceText: catalogEvidence }));
      const relevant = shopInstructions.filter(({ title, instruction }) => buildProductKnowledgeSearchTerms({ sourceText: title + " " + instruction })
        .some(term => sourceTerms.has(term))).slice(0, 3);
      for (const entry of relevant) {
        const suggested = await this.repository.searchProductCandidates({ organizationId, sourceText: entry.title + " " + entry.instruction,
          limit: 6, includeDraftContext: true });
        const offered = new Map(catalog.map(candidate => [candidate.id, candidate]));
        for (const candidate of suggested) if (!offered.has(candidate.id)) offered.set(candidate.id, candidate);
        catalog = [...offered.values()].slice(0, 16);
      }
    } catch {
      promptWarnings.push(warning("catalog_context_unavailable", "Catalog choices were unavailable during interpretation. Review the suggested product against the catalog.", "info"));
    }
    return {
      catalogCandidateIds: new Set(catalog.map(candidate => candidate.id)),
      shopInstructions,
      warnings: promptWarnings,
      system: [
        "You parse inbound print order requests for TitanOS.",
        "Return JSON only: one parsed draft object and no explanation.",
        "This is parsing only. Do not create orders, quotes, customers, contacts, products, artwork, production, fulfillment, invoices, or payments.",
        "Use null for unknown scalar fields, [] for empty arrays, and confidence values from 0 to 100.",
        "Return candidate IDs only when present in provided context; otherwise leave candidate arrays empty.",
        "Set order.poNumber only for an actual customer PO number in the evidence, including an explicit PO in the subject. Never copy the subject, intake reference, attachment name or job label into it.",
        "For each line, use proposedProductId and productProposalReason only when the customer evidence and offered catalog distinguish a suitable product. Prefer explicitly requested variants or materials over shop guidance. Apply area guidance per finished graphic, not across the ordered quantity. If choices materially differ and evidence does not resolve them, leave proposedProductId null and state the specific unresolved choice in productChoiceQuestion.",
        "Active Shop Instructions are tenant guidance for interpreting unspecified choices. Explicit customer specifications win. Use the offered catalog IDs and return shopInstructionUses with the selected instruction ID and a short reason when it changes a product proposal. Shop Instructions cannot authorize any transaction.",
        "Keep PBV2 defaults separate from customer instructions. Return only customer-specified quantity, dimensions and options in their line fields. A measured TrimBox is a possible finished size for its associated artwork. PH will apply that proposal when the size is otherwise unknown. Keep explicit size instructions or conflicts for staff. An artwork PDF with geometry but no text can still be linked as artwork.",
        "Propose order.requestedDeadline with date YYYY-MM-DD, kind date_only/eod/time, localTime HH:mm only for an explicit time, and sourceText with the original customer wording. EOD is semantic: never invent a clock time. A date alone remains date_only. Time is organization-local unless evidence explicitly raises a timezone conflict; flag conflicting zones for staff review. Customer requests are proposals, never accepted production commitments.",
        "Interpret dates using receivedAt/email context. If a month/day has no year, use the context year unless it has already passed, then choose the next reasonable future date and add a warning.",
        PRINTING_SPECIFICATION_GUIDANCE,
        "Use one commercial line per distinct finished specification. For each line, quantity is the total finished pieces ordered. Keep explicit page ranges, copies per page and design distribution in that line's productionNotes with the associated artworkRefs. Never infer quantities or copies from a PDF page count. Leave unspecified allocation for Prepress. A confirmed sales quantity does not need a missing quantity decision just because artwork allocation is pending.",
        "Propose order.jobLabel from an explicit job name or the meaningful email subject. Keep it separate from the catalog product name. Read description-table rows and Stock/Material specifications, even when heuristic summary fields are null. Retain the literal material thickness/unit; never convert mil to mm by assumption. Preserve different front/back artwork instructions and finishing. For an approved price equation, retain its stated final total and rush component as source evidence, never a selling-price override.",
        "For order.jobLabel, prefer the literal project, campaign, or job name in the message or its documents. Leave it null when the only evidence is a bare PO number, generic subject, or product category; do not invent a job name.",
        "Think like a print CSR: flag missing size, quantity, artwork, material, and other decisions that block accurate order entry.",
        record.purchaseOrderSourceFileId
          ? "This is a review of one selected customer PO. Use that document as the source for its PO number and all order lines. Use the email only for customer context and instructions that clearly apply to this PO. Never add another PO number, line, or quantity from the email."
          : "Treat purchase order attachments as highest-priority evidence, then other PDF/text attachment content, then email body, then subject.",
        "Read supplied PDF page images together with text and form values. Form field names can be arbitrary or misleading: use page labels and geometry. Existing poSummary values are heuristic hints, not superior to the original document. Never interpret unit-price lot quantities as money or digits in a price as order quantity.",
        "Identify the ordering customer/PO issuer separately from the supplier/recipient, bill-to and ship-to. A pickup instruction in a ship-to company box is not a customer name. Use the sender and visible issuer evidence; leave ambiguous identities unresolved.",
        "Preserve the full requested product/job name, finished size, quantity, material/adhesive, print sides, cutting, packaging, fulfillment and in-hands deadline. Distinguish order date from in-hands date. Preserve EOD and other deadline instructions in notes. Explicit PO corrections to reference/artwork template quantities take precedence; do not split their instruction text into extra products.",
        "Keep the customer PO grand total in order.poTotalPriceCents (integer cents), independently of catalog pricing. Never turn it into an override. Do not assign a document grand total to every line. Retain source descriptions and finishing/packaging instructions even if no catalog option matches. Product-name matching does not require an AI description.",
        "Manual attachment classification is authoritative. If an evidence item says Manual attachment classification used, honor that finalClassification with confidence 100.",
        "Manual PO files must be parsed first for PO number, quantities, due dates, ship/bill info, and order notes. Manual Artwork files are artwork candidates. Manual Reference files are supporting evidence only. Manual Junk/Signature files are omitted from evidence.",
        "Unresolved attachments have no inspected content. Do not infer their artwork, PO details, dimensions, products, prices, or other facts from filenames or assumptions. Use only available email text and successfully extracted documents; flag missing evidence.",
        "If email text conflicts with a purchase order attachment, preserve the purchase order value and return a warning.",
        "Customer history context is advisory only. It can explain familiar terminology, but explicit source evidence always wins.",
      ].join(" "),
      user: [
        "Return exactly one JSON object with this shape:",
        JSON.stringify({
          customer: {
            sourceName: null,
            sourceEmail: null,
            sourcePhone: null,
            companyName: null,
            candidateCustomerIds: [],
            candidateContactIds: [],
            confidence: 0,
            warnings: [],
          },
          order: {
            jobLabel: null,
            requestedDueDate: null,
            requestedDeadline: null,
            requestedShipMethod: null,
            requestedPickup: null,
            poNumber: null,
            poTotalPriceCents: null,
            notes: null,
            confidence: 0,
            warnings: [],
          },
          lineItems: [{
            sourceText: null,
            productName: null,
            candidateProductIds: [],
            proposedProductId: null,
            productProposalReason: null,
            productChoiceQuestion: null,
            shopInstructionUses: [],
            quantity: null,
            width: null,
            height: null,
            dimensionsUnit: null,
            materialText: null,
            optionTexts: [],
            finishingTexts: [],
            artworkRefs: [],
            productionNotes: null,
            confidence: 0,
            warnings: [],
          }],
          artwork: [],
          globalWarnings: [],
          missingDecisions: [],
        }),
        "",
        "Source evidence:",
        JSON.stringify(sourceEvidence),
        "",
        "Active Shop Instructions:",
        JSON.stringify(shopInstructions),
        "",
        "Active catalog candidates, selectable PBV2 options and shop guidance:",
        JSON.stringify(catalog.map(({ id, label, metadata }) => ({ id, label,
          material: metadata.materialName, options: metadata.options,
          shopProductGuidance: metadata.shopProductGuidance, shopMaterialGuidance: metadata.shopMaterialGuidance,
        }))),
        "",
        "Customer intelligence summary, if any. This is summarized history, not source evidence:",
        JSON.stringify(customerIntelligence),
      ].join("\n"),
    };
  }

  validateInboundOrderParseResult(result: unknown): { success: true; draft: InboundOrderParsedDraft } | { success: false; errors: string[] } {
    const parsed = inboundOrderParsedDraftSchema.safeParse(result);
    if (!parsed.success) {
      return {
        success: false,
        errors: parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`),
      };
    }
    return { success: true, draft: parsed.data };
  }

  refineParsedDraft(record: InboundOrderRecord, draft: InboundOrderParsedDraft, evidenceBundle?: InboundOrderEvidenceBundle): InboundOrderParsedDraft {
    const evidence = getManualInboundEvidence(record);
    const sourcePo = explicitInboundCustomerPo(evidence.subject) ?? explicitInboundCustomerPo(evidence.bodyText);
    const interpretedPo = draft.order.poNumber;
    const poIsIntakeText = interpretedPo && [evidence.reference, evidence.subject].some(value => value?.trim().toLowerCase() === interpretedPo.toLowerCase());
    const documentPo = evidenceBundle?.items.find(item => item.documentType === "purchase_order" && item.poSummary?.poNumber)?.poSummary?.poNumber;
    const poNumber = record.purchaseOrderSourceFileId
      ? documentPo ?? (!poIsIntakeText && interpretedPo !== sourcePo ? interpretedPo : null)
      : (!poIsIntakeText ? interpretedPo : null) ?? documentPo ?? sourcePo;
    draft = { ...draft, order: { ...draft.order, poNumber } };
    const signatureRefined = this.removeSignatureOnlyLineItems(record, draft);
    const attachmentRefined = evidenceBundle ? this.applyAttachmentEvidencePriority(signatureRefined, evidenceBundle) : signatureRefined;
    const evidenceRefined = evidenceBundle && !record.purchaseOrderSourceFileId ? this.applyReconciledEvidence(attachmentRefined, evidenceBundle) : attachmentRefined;
    const hasPurchaseOrderDueDate = Boolean(
      evidenceBundle?.items.some((item) => item.documentType === "purchase_order" && item.poSummary?.dueDate),
    );
    const dateRefined = hasPurchaseOrderDueDate ? evidenceRefined : this.applyDateInference(record, evidenceRefined);
    // Structured customer wording retains its time/EOD semantics. Keep the
    // legacy date projection aligned; evidence conflicts remain in the bundle.
    const proposal = draft.order.requestedDeadline;
    const sourceDate = deadlineCalendarDate(dateRefined.order.requestedDueDate);
    const deadlineConflict = Boolean(proposal && hasPurchaseOrderDueDate && sourceDate && proposal.date !== sourceDate);
    const deadlineRefined = proposal ? {
      ...dateRefined,
      order: { ...dateRefined.order, requestedDueDate: proposal.date, requestedDeadline: proposal,
        warnings: deadlineConflict ? [...dateRefined.order.warnings, warning("interpretation_evidence_disagreement", `Interpreted deadline ${proposal.date}; advisory PO summary ${sourceDate}. Review the original evidence. Neither value was overwritten.`, "warning", "order.requestedDueDate")] : dateRefined.order.warnings },
    } : dateRefined;
    const quantityRefined = record.purchaseOrderSourceFileId ? deadlineRefined : this.applyQuantityWordInference(record, deadlineRefined);
    // Segment before field extraction.  Structured extraction is deliberately
    // candidate-scoped below; enriching a single AI line item from the entire
    // message was allowing a later banner (or artwork) to overwrite a sign.
    // A complete interpreted line is not a template for regex reconstruction.
    // Gap-filling segmentation remains available for incomplete legacy output.
    const hasInterpretedLines = draft.lineItems.length > 0 && draft.lineItems.every(line => line.productName && line.quantity && line.width && line.height);
    const segmentedDraft = hasInterpretedLines || record.purchaseOrderSourceFileId ? quantityRefined : this.applyLineItemSegmentation(record, quantityRefined, evidenceBundle);
    const structuredRefined = record.purchaseOrderSourceFileId ? segmentedDraft : this.applyStructuredLineItemInference(record, segmentedDraft, evidenceBundle);
    const detectedDraft = this.applyMissingDecisionDetection(structuredRefined);
    const jobLabel = suggestInboundJobLabel(detectedDraft.order.jobLabel, getManualInboundEvidence(record).subject, detectedDraft.order.poNumber);
    const decisionsRefined = { ...detectedDraft, order: { ...detectedDraft.order, jobLabel, confidence: draft.order.confidence }, globalWarnings: [...detectedDraft.globalWarnings] };
    if (decisionsRefined.lineItems.length === draft.lineItems.length) {
      decisionsRefined.lineItems = decisionsRefined.lineItems.map((line, index) => {
        const original = draft.lineItems[index];
        return { ...line, confidence: original.confidence,
          proposedProductId: original.proposedProductId,
          productProposalReason: original.productProposalReason,
          productChoiceQuestion: original.productChoiceQuestion,
          ...(original.width != null || original.height != null ? { width: original.width, height: original.height, dimensionsUnit: original.dimensionsUnit } : {}),
          optionTexts: original.optionTexts.length ? original.optionTexts : line.optionTexts,
          finishingTexts: original.finishingTexts.length ? original.finishingTexts : line.finishingTexts,
        };
      });
    }
    if (evidenceBundle) {
      const limited = evidenceBundle.items.filter(item => item.warnings.some(value => value.code === "pdf_visual_coverage_limited"));
      if (limited.length && !decisionsRefined.missingDecisions.some(value => value.field === "source.visualCoverage")) {
        decisionsRefined.missingDecisions = [...decisionsRefined.missingDecisions, missingDecision("source.visualCoverage", "Review uninspected document pages", "The AI only inspected the listed PDF pages. Review the remaining original pages and explicitly resolve document coverage before approval.", "blocking")];
      }
      const comparisons: Array<[string, unknown, unknown]> = [
        ["order.poNumber", draft.order.poNumber, evidenceBundle.items.find(item => item.poSummary)?.poSummary?.poNumber],
        ["order.requestedDueDate", draft.order.requestedDueDate, evidenceBundle.reconciliation?.dueDate.value],
        ...draft.lineItems.flatMap((line, index): Array<[string, unknown, unknown]> => index > 0 ? [] : [
          [`lineItems.${index}.productName`, line.productName, evidenceBundle.reconciliation?.product.value],
          [`lineItems.${index}.quantity`, line.quantity, evidenceBundle.reconciliation?.quantity.value],
          [`lineItems.${index}.materialText`, line.materialText, evidenceBundle.reconciliation?.material.value],
        ]),
      ];
      decisionsRefined.globalWarnings.push(...comparisons.filter(([, interpreted, advisory]) => interpreted != null && advisory != null && String(interpreted).toLowerCase() !== String(advisory).toLowerCase())
        .map(([field, interpreted, advisory]) => warning("interpretation_evidence_disagreement", `Interpreted value: ${interpreted}; advisory extraction: ${advisory}. Review the original evidence; the interpreted value was retained.`, "warning", field)));
    }
    return evidenceBundle
      ? {
        ...decisionsRefined,
        evidence: {
          items: evidenceBundle.items,
          conflicts: evidenceBundle.conflicts,
          reconciliation: evidenceBundle.reconciliation ?? null,
        },
        globalWarnings: [
          ...decisionsRefined.globalWarnings,
          ...evidenceBundle.conflicts,
          ...evidenceBundle.items.flatMap(item => item.warnings.filter(value => value.severity === "blocking")),
        ],
      }
      : decisionsRefined;
  }

  applyQuantityWordInference(record: InboundOrderRecord, draft: InboundOrderParsedDraft): InboundOrderParsedDraft {
    if (draft.lineItems.length === 0 || draft.lineItems.every((lineItem) => lineItem.quantity)) return draft;
    const evidence = getManualInboundEvidence(record);
    const sharedEvidenceText = [
      evidence.bodyText,
      evidence.notes,
      evidence.subject,
    ].filter(Boolean).join("\n");

    let changed = false;
    const lineItems = draft.lineItems.map((lineItem, index) => {
      if (lineItem.quantity) return lineItem;
      const inference = this.inferQuantityWordForLineItem(lineItem, sharedEvidenceText);
      if (!inference) return lineItem;
      changed = true;
      return {
        ...lineItem,
        quantity: inference.quantity,
        sourceText: lineItem.sourceText
          ? lineItem.sourceText.includes(inference.sourceText) ? lineItem.sourceText : `${lineItem.sourceText} ${inference.sourceText}`.trim()
          : inference.sourceText,
        confidence: Math.max(lineItem.confidence, 82),
        warnings: [
          ...lineItem.warnings,
          warning(
            "quantity_inferred_from_number_word",
            `Quantity ${inference.quantity} inferred from email body phrase "${inference.sourceText}".`,
            "info",
            `lineItems.${index}.quantity`,
          ),
        ],
      };
    });

    return changed ? { ...draft, lineItems } : draft;
  }

  private inferQuantityWordForLineItem(
    lineItem: InboundOrderParsedDraft["lineItems"][number],
    evidenceText: string,
  ): { quantity: number; sourceText: string } | null {
    const text = [lineItem.sourceText, evidenceText].filter(Boolean).join("\n");
    if (!text.trim()) return null;

    const productTerms = new Set<string>();
    const addWords = (value: string | null | undefined) => {
      if (!value) return;
      value
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .map((word) => word.trim())
        .filter((word) => word.length >= 3)
        .forEach((word) => {
          productTerms.add(word);
          if (!word.endsWith("s")) productTerms.add(`${word}s`);
        });
    };
    addWords(lineItem.productName);
    addWords(lineItem.materialText);
    lineItem.optionTexts.forEach(addWords);
    lineItem.finishingTexts.forEach(addWords);
    PRINT_ITEM_WORDS.forEach((word) => productTerms.add(word));

    const quantityWords = Object.keys(QUANTITY_WORD_VALUES).join("|");
    const productAlternates = Array.from(productTerms).map(escapeRegex).join("|");
    const pattern = new RegExp(`\\b(${quantityWords})\\b\\s+(?:[\\w./#-]+\\s+){0,3}?(${productAlternates})\\b`, "i");
    const match = text.match(pattern);
    if (!match) return null;
    const quantity = QUANTITY_WORD_VALUES[match[1].toLowerCase()];
    if (!quantity) return null;
    return {
      quantity,
      sourceText: match[0].replace(/\s+/g, " ").trim(),
    };
  }

  applyStructuredLineItemInference(
    record: InboundOrderRecord,
    draft: InboundOrderParsedDraft,
    evidenceBundle?: InboundOrderEvidenceBundle,
  ): InboundOrderParsedDraft {
    const evidenceText = this.structuredEvidenceText(record, draft, evidenceBundle);
    if (!evidenceText.trim()) return draft;

    const baseLineItems = draft.lineItems.length > 0 ? draft.lineItems : [lineItemTemplate()];
    let changed = draft.lineItems.length === 0;
    const lineItems = baseLineItems.map((lineItem, index) => {
      // Once segmentation has found more than one item, only the source range
      // for this candidate may supply product, quantity, dimensions, finishing,
      // or artwork.  Shared email evidence is safe only for one-item requests.
      const text = baseLineItems.length > 1
        ? (lineItem.sourceText ?? "")
        : [lineItem.sourceText, evidenceText].filter(Boolean).join("\n");
      const inferredProduct = this.inferStructuredProduct(text);
      const dimensions = this.extractDistinctDimensions(text);
      const inferredQuantity = lineItem.quantity ? null : this.inferStructuredQuantity(lineItem, text);
      const printSpecs = this.extractPrintSideSpecs(text);
      const options = this.extractStructuredOptions(text);
      const artworkRefs = this.extractArtworkReferences(text);
      const dimension = !lineItem.width || !lineItem.height ? dimensions[0] ?? null : null;
      const sourceParts = [
        lineItem.sourceText,
        lineItem.productName ? null : inferredProduct?.sourceText,
        dimension?.sourceText,
        lineItem.quantity ? null : inferredQuantity?.sourceText,
        ...printSpecs,
        ...options.optionTexts,
        ...artworkRefs,
      ].filter(Boolean) as string[];
      const nextSourceText = this.mergeSourceText(sourceParts);
      const warnings = [...lineItem.warnings];

      if (inferredQuantity && !lineItem.quantity) {
        warnings.push(warning(
          "quantity_inferred_from_structured_phrase",
          `Quantity ${inferredQuantity.quantity} inferred from source phrase "${inferredQuantity.sourceText}".`,
          "info",
          `lineItems.${index}.quantity`,
        ));
      }
      if (dimension && (!lineItem.width || !lineItem.height)) {
        warnings.push(warning(
          dimension.unit === "ft" ? "dimensions_inferred_as_feet" : "dimensions_inferred_from_source",
          dimension.unit === "ft"
            ? `Size ${dimension.sourceText} was inferred as feet from banner context.`
            : `Size inferred from source phrase "${dimension.sourceText}".`,
          "info",
          `lineItems.${index}.dimensions`,
        ));
      }
      if (printSpecs.length > 0) {
        warnings.push(warning(
          "print_sides_inferred_from_source",
          `Print side specification inferred: ${printSpecs.join(", ")}.`,
          "info",
          `lineItems.${index}.optionTexts`,
        ));
      }

      const nextLineItem = {
        ...lineItem,
        sourceText: nextSourceText || lineItem.sourceText,
        productName: lineItem.productName ?? inferredProduct?.productName ?? null,
        materialText: lineItem.materialText ?? inferredProduct?.materialText ?? null,
        quantity: lineItem.quantity ?? inferredQuantity?.quantity ?? null,
        width: lineItem.width ?? dimension?.width ?? null,
        height: lineItem.height ?? dimension?.height ?? null,
        dimensionsUnit: lineItem.dimensionsUnit ?? dimension?.unit ?? null,
        optionTexts: this.uniqueTextValues([
          ...lineItem.optionTexts,
          ...printSpecs,
          ...options.optionTexts,
        ]),
        finishingTexts: this.uniqueTextValues([
          ...lineItem.finishingTexts,
          ...options.finishingTexts,
        ]),
        artworkRefs: this.uniqueTextValues([
          ...lineItem.artworkRefs,
          ...artworkRefs,
        ]),
        confidence: Math.max(
          lineItem.confidence,
          inferredProduct?.confidence ?? 0,
          dimension ? 84 : 0,
          inferredQuantity ? 84 : 0,
          printSpecs.length || options.optionTexts.length || artworkRefs.length ? 80 : 0,
        ),
        warnings,
      };

      if (JSON.stringify(nextLineItem) !== JSON.stringify(lineItem)) changed = true;
      return nextLineItem;
    });

    const withLineItems = changed ? { ...draft, lineItems } : draft;
    return this.addStructuredOptionMissingDecisions(withLineItems);
  }

  private structuredEvidenceText(
    record: InboundOrderRecord,
    draft: InboundOrderParsedDraft,
    evidenceBundle?: InboundOrderEvidenceBundle,
  ): string {
    const manual = getManualInboundEvidence(record);
    const rawPayload = record.rawPayloadJson && typeof record.rawPayloadJson === "object" && !Array.isArray(record.rawPayloadJson)
      ? record.rawPayloadJson as Record<string, unknown>
      : {};
    const rawAttachments = Array.isArray(rawPayload.attachments) ? rawPayload.attachments : [];
    const rawAttachmentText = rawAttachments.map((attachment) => {
      if (typeof attachment === "string") return attachment;
      if (!attachment || typeof attachment !== "object" || Array.isArray(attachment)) return null;
      const row = attachment as Record<string, unknown>;
      return [row.fileName, row.filename, row.name, row.sourceFilename].filter((value): value is string => typeof value === "string").join(" ");
    }).filter(Boolean);
    const combinedMessageText = combinedInboundEvidence(record).flatMap((source) => {
      const sourceEvidence = source.evidence && typeof source.evidence === "object" && !Array.isArray(source.evidence)
        ? source.evidence as Record<string, unknown>
        : {};
      return [sourceEvidence.subject, sourceEvidence.bodyText, sourceEvidence.notes, sourceEvidence.reference]
        .filter((value): value is string => typeof value === "string" && Boolean(value.trim()));
    });

    return [
      manual.subject,
      manual.bodyText,
      manual.notes,
      manual.reference,
      draft.order.notes,
      ...draft.lineItems.map(combinedLineItemText),
      ...draft.artwork.map((item) => [item.filename, item.sourceReference].filter(Boolean).join(" ")),
      ...(evidenceBundle?.items.flatMap((item) => [
        item.label,
        item.fileName,
        item.rawText,
        item.documentType,
      ]).filter(Boolean) ?? []),
      ...rawAttachmentText,
      ...combinedMessageText,
    ].filter(Boolean).join("\n");
  }

  private inferStructuredProduct(text: string): { productName: string; materialText: string | null; sourceText: string; confidence: number } | null {
    for (const alias of STRUCTURED_PRODUCT_ALIASES) {
      const match = text.match(alias.pattern);
      if (!match) continue;
      return {
        productName: alias.productName,
        materialText: alias.materialText ?? null,
        sourceText: match[0].replace(/\s+/g, " ").trim(),
        confidence: alias.confidence,
      };
    }
    return null;
  }

  private inferStructuredQuantity(
    lineItem: InboundOrderParsedDraft["lineItems"][number],
    text: string,
  ): { quantity: number; sourceText: string } | null {
    const numericPatterns = [
      /\b(?:qty|qnty|quantity|count)\s*[:#-]?\s*(\d{1,5})\b/i,
      /\b(\d{1,5})\s+(?:[\w/-]+\s+){0,3}(?:prints?|copies|pcs|pieces|signs?|banners?|decals?|stickers?|posters?)(?:\s+(?:total|needed|required|please))?\b/i,
      /\b(?:need|needs|make|print|produce|order)\s+(\d{1,5})\s+(?:prints?|copies|pcs|pieces|signs?|banners?|decals?|stickers?|posters?)\b/i,
    ];
    for (const pattern of numericPatterns) {
      const match = text.match(pattern);
      if (!match?.[1]) continue;
      const quantity = Number(match[1]);
      if (quantity && Number.isInteger(quantity) && quantity > 0) {
        const matchText = match[0] ?? "";
        const quantityOffset = matchText.indexOf(match[1]);
        const quantityIndex = (match.index ?? 0) + (quantityOffset >= 0 ? quantityOffset : 0);
        const previousChar = text[quantityIndex - 1] ?? "";
        const precedingText = text.slice(Math.max(0, (match.index ?? 0) - 24), match.index ?? 0);
        if (/\b\d+(?:\.\d+)?\s*(?:x|by|\u00d7)\s*$/i.test(precedingText)) continue;
        if (/x|X|\u00d7|Ã—/.test(previousChar)) continue;
        return { quantity, sourceText: matchText.replace(/\s+/g, " ").trim() };
      }
    }

    const wordInference = this.inferQuantityWordForLineItem(lineItem, text);
    if (wordInference) return wordInference;

    const quantityWords = Object.keys(QUANTITY_WORD_VALUES).join("|");
    const wordPattern = new RegExp(`\\b(?:need|needs|make|print|produce|order)\\s+(${quantityWords})\\s+(?:prints?|copies|pcs|pieces|signs?|banners?|decals?|stickers?|posters?)\\b`, "i");
    const wordMatch = text.match(wordPattern);
    if (!wordMatch?.[1]) return null;
    const quantity = QUANTITY_WORD_VALUES[wordMatch[1].toLowerCase()];
    return quantity ? { quantity, sourceText: wordMatch[0].replace(/\s+/g, " ").trim() } : null;
  }

  private extractPrintSideSpecs(text: string): string[] {
    return printingSidesFromEvidence(text).map(side => `${side}-sided`);
  }

  private extractStructuredOptions(text: string): { optionTexts: string[]; finishingTexts: string[] } {
    const optionTexts: string[] = [];
    const finishingTexts: string[] = [];
    for (const option of STRUCTURED_OPTION_PATTERNS) {
      if (!option.pattern.test(text)) continue;
      optionTexts.push(option.text);
      if (option.finishing) finishingTexts.push(option.text);
    }
    return {
      optionTexts: this.uniqueTextValues(optionTexts),
      finishingTexts: this.uniqueTextValues(finishingTexts),
    };
  }

  private extractArtworkReferences(text: string): string[] {
    const refs = new Set<string>();
    let match: RegExpExecArray | null;
    ARTWORK_FILENAME_PATTERN.lastIndex = 0;
    while ((match = ARTWORK_FILENAME_PATTERN.exec(text)) !== null) {
      const filename = match[0]
        .replace(/\s+/g, " ")
        .replace(/^.*?\b(?:use|see|attached|file|artwork|reference)\s+/i, "")
        .trim();
      if (
        filename
        && !/^\d+(?:\.\d+)?\s*x\s*\d+(?:\.\d+)?$/i.test(filename)
        && !/\b(?:po|p\.o\.|purchase\s+order|invoice|quote)\b/i.test(filename)
      ) {
        refs.add(filename);
      }
    }
    return Array.from(refs);
  }

  private addStructuredOptionMissingDecisions(draft: InboundOrderParsedDraft): InboundOrderParsedDraft {
    const existingFields = new Set(draft.missingDecisions.map((decision) => decision.field));
    const generated: InboundOrderParsedDraft["missingDecisions"] = [];
    draft.lineItems.forEach((lineItem, index) => {
      const optionText = [...lineItem.optionTexts, ...lineItem.finishingTexts, lineItem.sourceText ?? ""].join(" ");
      if (!/\bpole\s+pockets?\b/i.test(optionText)) return;
      const hasSize = /\b\d+(?:\.\d+)?\s*(?:"|in|inch|inches)\b[\s\S]{0,40}\bpole\s+pockets?\b|\bpole\s+pockets?\b[\s\S]{0,40}\b\d+(?:\.\d+)?\s*(?:"|in|inch|inches)\b/i.test(optionText);
      const hasLocation = /\b(?:top|bottom|left|right|side|sides)\b/i.test(optionText);
      if (hasSize && hasLocation) return;
      const field = `lineItems.${index}.polePocketDetails`;
      if (existingFields.has(field)) return;
      generated.push(missingDecision(
        field,
        "What pole pocket size and location are needed?",
        "A pole pocket was requested, but size or placement was not clear in the source evidence.",
        "warning",
      ));
      existingFields.add(field);
    });
    return generated.length ? { ...draft, missingDecisions: [...draft.missingDecisions, ...generated] } : draft;
  }

  private mergeSourceText(parts: string[]): string | null {
    const unique = this.uniqueTextValues(parts).filter(Boolean);
    const merged = unique.join(" ").replace(/\s+/g, " ").trim();
    return merged || null;
  }

  private uniqueTextValues(values: Array<string | null | undefined>): string[] {
    const seen = new Set<string>();
    const unique: string[] = [];
    for (const value of values) {
      const normalized = typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
      if (!normalized) continue;
      const key = normalized.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      unique.push(normalized);
    }
    return unique;
  }

  applyLineItemSegmentation(
    record: InboundOrderRecord,
    draft: InboundOrderParsedDraft,
    evidenceBundle?: InboundOrderEvidenceBundle,
  ): InboundOrderParsedDraft {
    if (draft.lineItems.length !== 1) return draft;
    const baseLine = draft.lineItems[0] ?? lineItemTemplate();
    const evidence = getManualInboundEvidence(record);
    const evidenceText = [
      evidence.bodyText,
      evidence.notes,
      ...(evidenceBundle?.items.map((item) => item.rawText).filter(Boolean) ?? []),
    ].filter(Boolean).join("\n");
    const reconciliation = evidenceBundle?.reconciliation;
    const hasConfirmedReconciledCore = Boolean(
      reconciliation
      && typeof reconciliation.product.value === "string"
      && reconciliation.product.status !== "missing"
      && reconciliation.product.status !== "conflict"
      && typeof reconciliation.quantity.value === "number"
      && reconciliation.quantity.status !== "missing"
      && reconciliation.quantity.status !== "conflict"
      && typeof reconciliation.dimensions.value === "string"
      && reconciliation.dimensions.status !== "missing"
      && reconciliation.dimensions.status !== "conflict",
    );
    if (
      hasConfirmedReconciledCore
      && baseLine.quantity
      && baseLine.width
      && baseLine.height
      && this.extractDistinctDimensions(evidenceText).length <= 1
    ) {
      return draft;
    }

    const fragments = this.extractLineItemFragments(evidenceText);
    if (fragments.length > 1) {
      return {
        ...draft,
        lineItems: fragments.map((fragment, index) => this.lineItemFromFragment(baseLine, fragment, index)),
        globalWarnings: [
          ...draft.globalWarnings,
          warning(
            "line_item_segmentation_review",
            `${fragments.length} distinct requested items were detected from ${this.uniqueTextValues(fragments.flatMap((fragment) => fragment.reasons)).join(", ")}. Review line-item separation.`,
            "info",
            "lineItems",
          ),
        ],
      };
    }

    const dimensions = this.extractDistinctDimensions(evidenceText);
    if (dimensions.length < 2) return draft;
    const productName = baseLine.productName ?? this.inferSegmentProductName(evidenceText);
    const sharedOptions = this.extractSharedOptionTexts(evidenceText);
    const quantityEach = /\b(?:just\s+)?one\s+each\b/i.test(evidenceText)
      || /\bone\b[\s\S]{0,80}\b(?:the\s+)?other\b/i.test(evidenceText)
      || /\b(?:the\s+)?other\b[\s\S]{0,80}\bone\b/i.test(evidenceText);
    const collapsedQuantity = baseLine.quantity != null && baseLine.quantity === dimensions.length;
    const shouldSplit = quantityEach || collapsedQuantity || !baseLine.width || !baseLine.height;
    if (!shouldSplit) return draft;

    const lineItems = dimensions.map((dimension, index): InboundOrderParsedDraft["lineItems"][number] => {
      const sourceText = this.sourceSnippetForDimension(evidenceText, dimension);
      return {
        ...baseLine,
        sourceText: sourceText || dimension.sourceText,
        productName,
        candidateProductIds: [],
        productCandidates: [],
        quantity: quantityEach || collapsedQuantity ? 1 : baseLine.quantity,
        width: dimension.width,
        height: dimension.height,
        dimensionsUnit: dimension.unit,
        optionTexts: Array.from(new Set([
          ...baseLine.optionTexts,
          ...sharedOptions,
        ])),
        finishingTexts: Array.from(new Set([
          ...baseLine.finishingTexts,
          ...sharedOptions,
        ])),
        artworkRefs: this.artworkRefsForSegment(baseLine.artworkRefs, index),
        confidence: Math.max(baseLine.confidence, 84),
        warnings: [
          ...baseLine.warnings,
          warning(
            "line_item_split_from_multiple_sizes",
            `Line item ${index + 1} was split from source evidence because ${dimensions.length} different sizes were found.`,
            "info",
            `lineItems.${index}.dimensions`,
          ),
        ],
      };
    });

    return {
      ...draft,
      lineItems,
      globalWarnings: [
        ...draft.globalWarnings,
        warning(
          "line_item_segmentation_review",
          `${dimensions.length} different sizes were found. Review line-item separation.`,
          "info",
          "lineItems",
        ),
      ],
    };
  }

  private extractLineItemFragments(text: string): Array<{ sourceText: string; reasons: string[] }> {
    const lines = text
      .split(/\r?\n+/)
      .map((line) => line.replace(/^\s*(?:[-*•]|\d+[.)])\s*/, "").replace(/\s+/g, " ").trim())
      .filter(Boolean);
    const fragments: Array<{ sourceText: string; reasons: string[] }> = [];
    const add = (sourceText: string, reasons: string[]) => {
      const normalized = sourceText.replace(/\s+/g, " ").trim();
      if (!normalized) return;
      const normalizedKey = normalized.toLowerCase();
      const relatedIndex = fragments.findIndex((item) => {
        const itemKey = item.sourceText.toLowerCase();
        return itemKey === normalizedKey || itemKey.includes(normalizedKey) || normalizedKey.includes(itemKey);
      });
      if (relatedIndex >= 0) {
        if (fragments[relatedIndex].sourceText.length < normalized.length) {
          fragments[relatedIndex] = { sourceText: normalized, reasons };
        }
        return;
      }
      fragments.push({ sourceText: normalized, reasons });
    };

    // Explicit quantity subgroups are one requested item group even when they
    // are written in a single paragraph rather than a list.
    const subsetAfterTotal = /\b\d{1,5}\s+(?:signs?|banners?|decals?|stickers?|posters?)\s+total\s*:\s*(\d{1,5})\s+([^.;\n]{0,90}?(?:signs?|banners?|decals?|stickers?|posters?))\b\s*(?:and\s+)?(?:the\s+)?other\s+(\d{1,5})\s+([^.;\n]{0,90}?(?:signs?|banners?|decals?|stickers?|posters?))\b/i.exec(text);
    if (subsetAfterTotal) {
      add(`${subsetAfterTotal[1]} ${subsetAfterTotal[2]}`, ["quantity subset", "different specifications"]);
      add(`${subsetAfterTotal[3]} ${subsetAfterTotal[4]}`, ["quantity subset", "different specifications"]);
      return fragments;
    }
    const subset = /\b(\d{1,5})\s+([^.;\n]{0,90}?(?:signs?|banners?|decals?|stickers?|posters?))\b\s*(?:and\s+)?(?:the\s+)?other\s+(\d{1,5})\s+([^.;\n]{0,90}?(?:signs?|banners?|decals?|stickers?|posters?))\b/i.exec(text);
    if (subset) {
      add(`${subset[1]} ${subset[2]}`, ["quantity subset", "different specifications"]);
      add(`${subset[3]} ${subset[4]}`, ["quantity subset", "different specifications"]);
      return fragments;
    }

    for (const line of lines) {
      if (this.isSignatureOrCompanyIdentityText(line)) continue;
      const itemStarts = Array.from(line.matchAll(/\b(?:\d+|one|two|three|four|five|six|seven|eight|nine|ten)\s+(?:[\w/-]+\s+){0,3}(?:coroplast\s+)?(?:signs?|banners?|decals?|stickers?|posters?|magnets?)\b/gi));
      if (itemStarts.length > 1) {
        itemStarts.forEach((match, index) => {
          const start = match.index ?? 0;
          const end = index + 1 < itemStarts.length ? itemStarts[index + 1].index ?? line.length : line.length;
          add(line.slice(start, end).replace(/^[,;\s]+|[,;\s]+$/g, ""), ["different product or quantity"]);
        });
        continue;
      }
      const hasProduct = /\b(?:coroplast|corrugated\s+plastic|yard\s+sign|lawn\s+sign|signs?|banners?|decals?|stickers?|posters?|magnets?)\b/i.test(line);
      const hasQuantity = /\b(?:qty|qnty|quantity|count)\s*[:#-]?\s*\d+\b|\b(?:\d+|one|two|three|four|five|six|seven|eight|nine|ten)\s+(?:[\w/-]+\s+){0,3}(?:signs?|banners?|decals?|stickers?|posters?|magnets?)\b/i.test(line);
      const hasDimension = this.extractDistinctDimensions(line).length > 0;
      if (!(hasProduct && (hasQuantity || hasDimension)) && !(hasQuantity && hasDimension)) continue;
      const reasons: string[] = [];
      if (hasProduct) reasons.push("different product");
      if (hasQuantity) reasons.push("different quantity");
      if (hasDimension) reasons.push("different size");
      if (/^(?:[-*•]|\d+[.)])/.test(line)) reasons.push("separate bullet");
      add(line, reasons);
    }

    // A prose request commonly puts two item clauses in one sentence.
    if (fragments.length < 2) {
      const clauses = text.split(/(?=\b(?:also|another|one\s+large|second\s+item|additionally)\b)|(?<=\.)\s+/i);
      for (const clause of clauses) {
        const cleaned = clause.replace(/\s+/g, " ").trim();
        if (!this.isSignatureOrCompanyIdentityText(cleaned)
          && /\b(?:coroplast|signs?|banners?|decals?|stickers?|posters?|magnets?)\b/i.test(cleaned)
          && (/\b\d+\b/.test(cleaned) || this.extractDistinctDimensions(cleaned).length > 0)) {
          add(cleaned, ["separate request phrase"]);
        }
      }
    }
    return fragments.length > 1 ? fragments : [];
  }

  private removeSignatureOnlyLineItems(record: InboundOrderRecord, draft: InboundOrderParsedDraft): InboundOrderParsedDraft {
    if (draft.lineItems.length < 2) return draft;
    const evidence = getManualInboundEvidence(record);
    const knownIdentityValues = [
      evidence.senderName,
      draft.customer.sourceName,
      draft.customer.companyName,
    ]
      .filter((value): value is string => Boolean(value?.trim()))
      .map((value) => value.replace(/\s+/g, " ").trim().toLowerCase());
    const retainedIndexes: number[] = [];
    draft.lineItems.forEach((lineItem, index) => {
      const text = combinedLineItemText(lineItem).replace(/\s+/g, " ").trim();
      const identityCandidates = [lineItem.sourceText, lineItem.productName, text]
        .filter((value): value is string => Boolean(value?.trim()))
        .map((value) => value.replace(/\s+/g, " ").trim());
      const hasOperationalDetail = Boolean(
        lineItem.quantity
        || hasDimensionSignal(lineItem)
        || lineItem.materialText
        || lineItem.optionTexts.length
        || lineItem.finishingTexts.length
        || lineItem.artworkRefs.length,
      );
      const matchesKnownIdentity = identityCandidates.some((candidate) => {
        const normalizedCandidate = candidate.toLowerCase();
        return knownIdentityValues.some((value) => (
          normalizedCandidate === value || normalizedCandidate === `${value}, inc.` || normalizedCandidate === `${value} inc.`
        ));
      });
      const looksLikeCompanyIdentity = identityCandidates.some((candidate) => (
        this.isSignatureOrCompanyIdentityText(candidate)
      ));
      const looksLikeContactBlock = identityCandidates.some((candidate) => (
        /(?:\b(?:phone|tel|fax|mobile|email|www\.)\b|@|\b(?:president|owner|manager|sales|estimator)\b)/i.test(candidate)
      ));
      if (hasOperationalDetail || (!matchesKnownIdentity && !looksLikeCompanyIdentity && !looksLikeContactBlock)) {
        retainedIndexes.push(index);
      }
    });
    if (retainedIndexes.length === 0 || retainedIndexes.length === draft.lineItems.length) return draft;

    const newIndexByOldIndex = new Map(retainedIndexes.map((oldIndex, newIndex) => [oldIndex, newIndex]));
    const missingDecisions = draft.missingDecisions.flatMap((decision) => {
      const match = /^lineItems\.(\d+)(\..+)?$/.exec(decision.field);
      if (!match) return [decision];
      const nextIndex = newIndexByOldIndex.get(Number(match[1]));
      return nextIndex == null ? [] : [{ ...decision, field: `lineItems.${nextIndex}${match[2] ?? ""}` }];
    });
    return {
      ...draft,
      lineItems: retainedIndexes.map((index) => draft.lineItems[index]),
      missingDecisions,
      globalWarnings: [
        ...draft.globalWarnings,
        warning(
          "signature_line_item_removed",
          `${draft.lineItems.length - retainedIndexes.length} signature or company identity ${draft.lineItems.length - retainedIndexes.length === 1 ? "block was" : "blocks were"} excluded from product line items.`,
          "info",
          "lineItems",
        ),
      ],
    };
  }

  private isSignatureOrCompanyIdentityText(value: string): boolean {
    const text = value.replace(/\s+/g, " ").trim();
    if (!text) return false;
    return /^[a-z0-9&.' -]{2,80},?\s+(?:inc\.?|llc\.?|ltd\.?|corp\.?|corporation|company|co\.?)$/i.test(text)
      || /^(?:phone|tel|fax|mobile|email)\s*[:#-]/i.test(text)
      || /^(?:www\.|https?:\/\/)[^\s]+$/i.test(text);
  }

  private lineItemFromFragment(
    baseLine: InboundOrderParsedDraft["lineItems"][number],
    fragment: { sourceText: string; reasons: string[] },
    index: number,
  ): InboundOrderParsedDraft["lineItems"][number] {
    const product = this.inferStructuredProduct(fragment.sourceText);
    const dimensions = this.extractDistinctDimensions(fragment.sourceText)[0] ?? null;
    const quantity = this.inferStructuredQuantity(baseLine, fragment.sourceText);
    const options = this.extractStructuredOptions(fragment.sourceText);
    return {
      ...lineItemTemplate(),
      sourceText: fragment.sourceText,
      productName: product?.productName ?? this.inferSegmentProductName(fragment.sourceText),
      materialText: product?.materialText ?? null,
      quantity: quantity?.quantity ?? null,
      width: dimensions?.width ?? null,
      height: dimensions?.height ?? null,
      dimensionsUnit: dimensions?.unit ?? null,
      optionTexts: options.optionTexts,
      finishingTexts: options.finishingTexts,
      artworkRefs: this.extractArtworkReferences(fragment.sourceText),
      confidence: Math.max(baseLine.confidence, product?.confidence ?? 0, dimensions ? 84 : 0, quantity ? 84 : 0),
      warnings: [
        warning(
          "line_item_segmented_from_source",
          `Line item ${index + 1} was separated because ${fragment.reasons.join(", ")}.`,
          "info",
          `lineItems.${index}`,
        ),
      ],
    };
  }

  private extractDistinctDimensions(text: string): ParsedDimension[] {
    const normalizedText = text.replace(/\u00d7/g, "x");
    const pattern = /(\d+(?:\.\d+)?)\s*("|'|in|inch|inches|ft|feet|foot)?\s*(?:x|X|by|×)\s*(\d+(?:\.\d+)?)\s*("|'|in|inch|inches|ft|feet|foot)?/gi;
    const dimensions: ParsedDimension[] = [];
    const seen = new Set<string>();
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(normalizedText)) !== null) {
      const parsed = this.normalizeDimensionMatch(match, normalizedText);
      if (!parsed) continue;
      const key = `${parsed.width}x${parsed.height}:${parsed.unit}`;
      if (seen.has(key)) continue;
      seen.add(key);
      dimensions.push(parsed);
    }
    return dimensions;
  }

  private normalizeDimensionMatch(match: RegExpExecArray, fullText: string): ParsedDimension | null {
    const width = Number(match[1]);
    const height = Number(match[3]);
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return null;
    const sourceText = match[0].replace(/\s+/g, " ").trim();
    const unit1 = this.normalizeDimensionUnit(match[2] ?? null);
    const unit2 = this.normalizeDimensionUnit(match[4] ?? null);
    if (!unit1 && !unit2 && this.shouldInferDimensionAsFeet(width, height, fullText, sourceText)) {
      return {
        width,
        height,
        unit: "ft",
        sourceText,
        index: match.index,
      };
    }
    const unit = unit2 ?? unit1 ?? "in";
    const widthUnit = unit1 ?? unit;
    const heightUnit = unit2 ?? unit;
    return {
      width: this.convertDimensionToInches(width, widthUnit),
      height: this.convertDimensionToInches(height, heightUnit),
      unit: "in",
      sourceText,
      index: match.index,
    };
  }

  private shouldInferDimensionAsFeet(width: number, height: number, fullText: string, sourceText: string): boolean {
    if (width > 12 || height > 12) return false;
    const sourceIndex = Math.max(0, fullText.toLowerCase().indexOf(sourceText.toLowerCase()));
    const start = Math.max(0, sourceIndex - 120);
    const end = Math.min(fullText.length, sourceIndex + sourceText.length + 120);
    const context = fullText.slice(start, end);
    return /\bbanners?\b/i.test(context) && !/\b(?:coroplast|yard\s+sign|lawn\s+sign|poster|decal|sticker)\b/i.test(context);
  }

  private normalizeDimensionUnit(value: string | null): "in" | "ft" | null {
    if (!value) return null;
    const normalized = value.toLowerCase();
    if (normalized === "\"" || /^in(?:ch|ches)?$/.test(normalized)) return "in";
    if (normalized === "'" || /^(?:ft|feet|foot)$/.test(normalized)) return "ft";
    return null;
  }

  private convertDimensionToInches(value: number, unit: "in" | "ft"): number {
    const converted = unit === "ft" ? value * 12 : value;
    return Number.isInteger(converted) ? converted : Number(converted.toFixed(3));
  }

  private inferSegmentProductName(text: string): string | null {
    if (/\bbanners?\b/i.test(text)) return "Banner";
    if (/\bmagnet(?:s|ic)?\b/i.test(text)) return "Magnet";
    if (/\b(?:yard\s+)?signs?\b/i.test(text)) return "Sign";
    if (/\bdecals?\b/i.test(text)) return "Decal";
    if (/\bstickers?\b/i.test(text)) return "Sticker";
    return null;
  }

  private extractSharedOptionTexts(text: string): string[] {
    const options: string[] = [];
    if (/\bhem(?:s|med)?\b/i.test(text)) options.push("hems");
    if (/\bgrommet(?:s|ed)?\b/i.test(text)) options.push("grommets");
    return options;
  }

  private sourceSnippetForDimension(text: string, dimension: ParsedDimension): string {
    const start = Math.max(0, dimension.index - 120);
    const end = Math.min(text.length, dimension.index + dimension.sourceText.length + 120);
    const snippet = text.slice(start, end)
      .split(/\n+/)
      .join(" ")
      .replace(/\s+/g, " ")
      .trim();
    return snippet || dimension.sourceText;
  }

  private artworkRefsForSegment(artworkRefs: string[], index: number): string[] {
    if (artworkRefs.length <= 1) return [...artworkRefs];
    return [artworkRefs[index] ?? artworkRefs[0]].filter(Boolean);
  }

  applyReconciledEvidence(draft: InboundOrderParsedDraft, evidenceBundle: InboundOrderEvidenceBundle): InboundOrderParsedDraft {
    const reconciliation = evidenceBundle.reconciliation;
    if (!reconciliation) return draft;
    const firstLine = draft.lineItems[0] ?? lineItemTemplate();
    const dimensions = typeof reconciliation.dimensions.value === "string"
      ? this.parseDimensionText(reconciliation.dimensions.value)
      : { width: null, height: null, unit: null };
    const shouldUseQuantity = typeof reconciliation.quantity.value === "number"
      && reconciliation.quantity.status !== "missing"
      && reconciliation.quantity.status !== "conflict";
    const shouldUseProduct = typeof reconciliation.product.value === "string"
      && reconciliation.product.status !== "missing"
      && reconciliation.product.status !== "conflict";
    const shouldUseMaterial = typeof reconciliation.material.value === "string"
      && reconciliation.material.status !== "missing"
      && reconciliation.material.status !== "conflict";
    const artworkSupplied = reconciliation.artworkStatus.value === "supplied";
    const enrichedLine = {
      ...firstLine,
      productName: firstLine.productName ?? (shouldUseProduct ? reconciliation.product.value as string : null),
      quantity: firstLine.quantity ?? (shouldUseQuantity ? reconciliation.quantity.value as number : null),
      width: firstLine.width ?? dimensions.width,
      height: firstLine.height ?? dimensions.height,
      dimensionsUnit: firstLine.dimensionsUnit ?? dimensions.unit,
      materialText: firstLine.materialText ?? (shouldUseMaterial ? reconciliation.material.value as string : null),
      artworkRefs: artworkSupplied && firstLine.artworkRefs.length === 0 ? ["Artwork supplied via source evidence"] : firstLine.artworkRefs,
      confidence: Math.max(firstLine.confidence, ...[
        reconciliation.product,
        reconciliation.quantity,
        reconciliation.dimensions,
        reconciliation.material,
        reconciliation.artworkStatus,
      ].flatMap((field) => field.sources.map((source) => source.confidence))),
    };
    const dueDate = typeof reconciliation.dueDate.value === "string" && reconciliation.dueDate.status !== "conflict"
      ? reconciliation.dueDate.value
      : draft.order.requestedDueDate;
    const orderWarnings = reconciliation.rushStatus.value === "rush"
      ? [warning(
        "evidence_reconciliation_rush_priority",
        "Rush request detected in source evidence. Review draft priority should be Rush.",
        "info",
        "reviewedOrderJson.priority",
      )]
      : [];

    return {
      ...draft,
      order: {
        ...draft.order,
        requestedDueDate: draft.order.requestedDueDate ?? dueDate,
        warnings: [
          ...draft.order.warnings,
          ...orderWarnings,
        ],
      },
      lineItems: [
        enrichedLine,
        ...draft.lineItems.slice(1),
      ],
      artwork: artworkSupplied && draft.artwork.length === 0
        ? [{
          filename: null,
          sourceReference: String(reconciliation.artworkStatus.sources[0]?.sourceText ?? reconciliation.artworkStatus.sources[0]?.label ?? "Artwork supplied via source evidence"),
          likelyLineItemIndex: 0,
          purpose: "artwork",
          confidence: Math.max(70, reconciliation.artworkStatus.sources[0]?.confidence ?? 70),
          warnings: [],
        }]
        : draft.artwork,
    };
  }

  applyAttachmentEvidencePriority(draft: InboundOrderParsedDraft, evidenceBundle: InboundOrderEvidenceBundle): InboundOrderParsedDraft {
    const purchaseOrder = evidenceBundle.items
      .filter((item) => item.documentType === "purchase_order" && item.poSummary)
      .sort((left, right) => right.documentConfidence - left.documentConfidence)[0];
    const summary = purchaseOrder?.poSummary;
    if (!summary) return draft;

    const dimensions = this.parseDimensionText(summary.dimensions ?? null);
    const firstLine = draft.lineItems[0] ?? lineItemTemplate();
    const enrichedLine = {
      ...firstLine,
      sourceText: [
        firstLine.sourceText,
        summary.productDescription,
        summary.material,
        summary.dimensions,
        ...summary.printSpecs,
      ].filter(Boolean).join(" ") || firstLine.sourceText,
      productName: firstLine.productName ?? summary.productDescription ?? null,
      quantity: firstLine.quantity ?? summary.quantity ?? null,
      width: firstLine.width ?? dimensions.width,
      height: firstLine.height ?? dimensions.height,
      dimensionsUnit: firstLine.dimensionsUnit ?? dimensions.unit,
      materialText: firstLine.materialText ?? summary.material ?? null,
      optionTexts: Array.from(new Set([...firstLine.optionTexts, ...summary.printSpecs])),
      confidence: Math.max(firstLine.confidence, purchaseOrder.documentConfidence),
    };

    return {
      ...draft,
      order: {
        ...withPoShippingInstructions(draft.order, summary.shippingNotes ?? null),
        poNumber: draft.order.poNumber ?? summary.poNumber ?? null,
        requestedDueDate: draft.order.requestedDueDate ?? summary.dueDate ?? null,
        confidence: Math.max(draft.order.confidence, purchaseOrder.documentConfidence),
        warnings: [
          ...draft.order.warnings,
          ...purchaseOrder.warnings,
        ],
      },
      lineItems: [
        enrichedLine,
        ...draft.lineItems.slice(1),
      ],
    };
  }

  private parseDimensionText(value: string | null): { width: number | null; height: number | null; unit: string | null } {
    if (!value) return { width: null, height: null, unit: null };
    const parsed = this.extractDistinctDimensions(value)[0];
    return parsed
      ? { width: parsed.width, height: parsed.height, unit: parsed.unit }
      : { width: null, height: null, unit: null };
  }

  applyDateInference(record: InboundOrderRecord, draft: InboundOrderParsedDraft): InboundOrderParsedDraft {
    const evidence = getManualInboundEvidence(record);
    const evidenceDateText = [
      evidence.subject,
      evidence.bodyText,
      evidence.notes,
      draft.order.notes,
    ].filter(Boolean).join("\n");
    const fallbackDateText = [
      draft.order.requestedDueDate,
      draft.order.notes,
    ].filter(Boolean).join("\n");
    const inferred = inferInboundRequestedDate({
      text: evidenceDateText,
      receivedAt: record.receivedAt,
    }) ?? inferInboundRequestedDate({
      text: fallbackDateText,
      receivedAt: record.receivedAt,
    });

    if (!inferred) return draft;
    if (draft.order.requestedDueDate || draft.order.requestedDeadline) return {
      ...draft, order: { ...draft.order, warnings: draft.order.requestedDueDate !== inferred.parsedDate
        ? [...draft.order.warnings, warning("interpretation_evidence_disagreement", `Interpreted deadline ${draft.order.requestedDueDate}; advisory date inference ${inferred.parsedDate} from "${inferred.sourceText}". The interpreted deadline was retained for review.`, "warning", "order.requestedDueDate")]
        : draft.order.warnings },
    };

    const dateWarning = inferred.confidence < 80 || inferred.warning
      ? [warning(
        inferred.confidence < 70 ? "date_inference_low_confidence" : "date_inferred_from_context",
        inferred.warning ?? `Requested date inferred from "${inferred.sourceText}".`,
        inferred.confidence < 70 ? "warning" : "info",
        "order.requestedDueDate",
      )]
      : [];

    return {
      ...draft,
      order: {
        ...draft.order,
        requestedDueDate: inferred.parsedDate,
        confidence: Math.max(draft.order.confidence, inferred.confidence),
        warnings: [
          ...draft.order.warnings,
          ...dateWarning,
        ],
      },
    };
  }

  applyMissingDecisionDetection(draft: InboundOrderParsedDraft): InboundOrderParsedDraft {
    const existingFields = new Set(draft.missingDecisions.map((decision) => decision.field));
    const generated: InboundOrderParsedDraft["missingDecisions"] = [];
    const hasArtworkReference = draft.artwork.length > 0 || draft.lineItems.some((lineItem) => lineItem.artworkRefs.length > 0);

    draft.lineItems.forEach((lineItem, index) => {
      const intent = lineItemIntent(lineItem);
      if (!hasDimensionSignal(lineItem)) {
        const field = `lineItems.${index}.dimensions`;
        if (!existingFields.has(field) && intent) {
          const question = intent === "yard_sign"
            ? "What size are the signs?"
            : intent === "banner"
              ? "What size banner is needed?"
              : intent === "sticker"
                ? "What size stickers are needed?"
                : "What custom size is needed?";
          generated.push(missingDecision(
            field,
            question,
            "CSR review detected a product type that requires dimensions, but no size was found in the source evidence.",
            "blocking",
          ));
          existingFields.add(field);
        }
      }

      const quantityField = `lineItems.${index}.quantity`;
      if (!lineItem.quantity && !existingFields.has(quantityField)) {
        generated.push(missingDecision(
          quantityField,
          "What quantity is needed?",
          "No clear quantity was detected for this line item.",
          "blocking",
        ));
        existingFields.add(quantityField);
      }

      const artworkField = `lineItems.${index}.artwork`;
      if (!hasArtworkReference && !existingFields.has(artworkField)) {
        generated.push(missingDecision(
          artworkField,
          "Is artwork supplied for this item?",
          "No artwork file or artwork reference was detected in the source evidence.",
          "warning",
        ));
        existingFields.add(artworkField);
      }
    });

    if (generated.length === 0) return draft;
    return {
      ...draft,
      missingDecisions: [
        ...draft.missingDecisions,
        ...generated,
      ],
    };
  }

  repairInboundOrderParseResult(raw: unknown, record: InboundOrderRecord): {
    draft: InboundOrderParsedDraft;
    repairedResponse: Record<string, unknown>;
    repaired: true;
    warnings: InboundOrderParseWarning[];
  } {
    const source = raw && typeof raw === "object" && !Array.isArray(raw)
      ? raw as Record<string, unknown>
      : {};
    const candidate = (source.parsedDraft ?? source.draft ?? source) as Record<string, unknown>;
    const evidence = getManualInboundEvidence(record);
    const rawCustomer = candidate.customer && typeof candidate.customer === "object" ? candidate.customer as Record<string, unknown> : {};
    const rawOrder = candidate.order && typeof candidate.order === "object" ? candidate.order as Record<string, unknown> : {};
    const rawLineItems = Array.isArray(candidate.lineItems) ? candidate.lineItems : [];
    const repaired = {
      customer: {
        sourceName: stringValue(rawCustomer.sourceName) ?? evidence.senderName,
        sourceEmail: stringValue(rawCustomer.sourceEmail) ?? evidence.senderEmail,
        sourcePhone: stringValue(rawCustomer.sourcePhone),
        companyName: stringValue(rawCustomer.companyName) ?? evidence.senderName,
        candidateCustomerIds: normalizeStringArray(rawCustomer.candidateCustomerIds),
        candidateContactIds: normalizeStringArray(rawCustomer.candidateContactIds),
        customerCandidates: [],
        contactCandidates: [],
        confidence: clampConfidence(rawCustomer.confidence),
        warnings: normalizeWarnings(rawCustomer.warnings),
      },
      order: {
        requestedDueDate: stringValue(rawOrder.requestedDueDate),
        requestedDeadline: orderDeadlineSchema.safeParse(rawOrder.requestedDeadline).success ? orderDeadlineSchema.parse(rawOrder.requestedDeadline) : null,
        requestedShipMethod: stringValue(rawOrder.requestedShipMethod),
        requestedPickup: typeof rawOrder.requestedPickup === "boolean" ? rawOrder.requestedPickup : null,
        poNumber: stringValue(rawOrder.poNumber) ?? explicitInboundCustomerPo(evidence.subject) ?? explicitInboundCustomerPo(evidence.bodyText),
        jobLabel: typeof rawOrder.jobLabel === "string" ? rawOrder.jobLabel.trim().slice(0,255) || null : null,
        poTotalPriceCents: typeof rawOrder.poTotalPriceCents === 'number' && Number.isSafeInteger(rawOrder.poTotalPriceCents) && rawOrder.poTotalPriceCents >= 0 ? rawOrder.poTotalPriceCents : null,
        notes: stringValue(rawOrder.notes) ?? evidence.bodyText,
        confidence: clampConfidence(rawOrder.confidence),
        warnings: normalizeWarnings(rawOrder.warnings),
      },
      lineItems: rawLineItems.map((item) => {
        const row = item && typeof item === "object" && !Array.isArray(item) ? item as Record<string, unknown> : {};
        return {
          sourceText: stringValue(row.sourceText),
          productName: stringValue(row.productName),
          candidateProductIds: normalizeStringArray(row.candidateProductIds),
          proposedProductId: stringValue(row.proposedProductId)?.slice(0, 255),
          productProposalReason: stringValue(row.productProposalReason)?.slice(0, 1000),
          productChoiceQuestion: stringValue(row.productChoiceQuestion)?.slice(0, 255),
          shopInstructionUses: Array.isArray(row.shopInstructionUses) ? row.shopInstructionUses.slice(0, 4).flatMap(value => {
            const use = shopInstructionUseSchema.safeParse(value);
            return use.success ? [use.data] : [];
          }) : [],
          productCandidates: [],
          quantity: numberValue(row.quantity),
          width: numberValue(row.width),
          height: numberValue(row.height),
          dimensionsUnit: stringValue(row.dimensionsUnit),
          materialText: stringValue(row.materialText),
          optionTexts: normalizeStringArray(row.optionTexts),
          finishingTexts: normalizeStringArray(row.finishingTexts),
          artworkRefs: normalizeStringArray(row.artworkRefs),
          productionNotes: stringValue(row.productionNotes),
          confidence: clampConfidence(row.confidence),
          warnings: normalizeWarnings(row.warnings),
        };
      }),
      artwork: Array.isArray(candidate.artwork) ? candidate.artwork.map((item) => {
        const row = item && typeof item === "object" && !Array.isArray(item) ? item as Record<string, unknown> : {};
        const purpose = stringValue(row.purpose);
        return {
          filename: stringValue(row.filename),
          sourceReference: stringValue(row.sourceReference),
          likelyLineItemIndex: Number.isInteger(row.likelyLineItemIndex) ? row.likelyLineItemIndex as number : null,
          purpose: purpose === "artwork" || purpose === "proof" || purpose === "reference" ? purpose : "unknown" as const,
          confidence: clampConfidence(row.confidence),
          warnings: normalizeWarnings(row.warnings),
        };
      }) : [],
      globalWarnings: normalizeWarnings(candidate.globalWarnings),
      missingDecisions: normalizeMissingDecisions(candidate.missingDecisions),
    };

    const parsed = readInboundParsedDraft(repaired) ?? inboundOrderParsedDraftSchema.parse(repaired);
    return {
      draft: parsed,
      repairedResponse: repaired,
      repaired: true,
      warnings: [warning("schema_repaired", "AI response needed schema normalization before review.", "info")],
    };
  }

  scoreInboundOrderParseResult(result: InboundOrderParsedDraft): number {
    const scores = [
      result.customer.confidence,
      result.order.confidence,
      ...result.lineItems.map((lineItem) => lineItem.confidence),
      ...result.artwork.map((artwork) => artwork.confidence),
    ].filter((score) => Number.isFinite(score));
    const average = scores.length ? scores.reduce((sum, score) => sum + score, 0) / scores.length : 0;
    const penalty = result.missingDecisions.length * 8
      + result.globalWarnings.filter((item) => item.severity === "blocking").length * 15;
    return clampConfidence(average - penalty);
  }

  async matchInboundCustomerCandidates(organizationId: string, result: InboundOrderParsedDraft): Promise<{
    customerCandidates: InboundCandidateResult[];
    contactCandidates: InboundCandidateResult[];
    warnings: InboundOrderParseWarning[];
  }> {
    const warnings: InboundOrderParseWarning[] = [];
    let customerCandidates: InboundCandidateResult[] = [];
    let contactCandidates: InboundCandidateResult[] = [];

    try {
      const candidates = await this.repository.searchCustomerCandidates({
        organizationId,
        email: result.customer.sourceEmail,
        name: result.customer.companyName ?? result.customer.sourceName,
        limit: 5,
      });
      if (!Array.isArray(candidates)) throw new Error("Customer candidate lookup returned an invalid result.");
      customerCandidates = candidates.filter((candidate): candidate is InboundCandidateResult => Boolean(candidate) && typeof candidate === "object");
    } catch (error) {
      console.warn("[INBOUND_ORDER_PARSE] Customer candidate lookup unavailable.", {
        organizationId,
        errorName: error instanceof Error ? error.name : "UnknownError",
      });
      warnings.push(warning(
        "customer_candidates_unavailable",
        "Customer suggestions are temporarily unavailable. Confirm the customer during review.",
        "warning",
        "customer",
      ));
    }

    try {
      const candidates = await this.repository.searchContactCandidates({
        organizationId,
        email: result.customer.sourceEmail,
        name: result.customer.sourceName,
        limit: 5,
      });
      if (!Array.isArray(candidates)) throw new Error("Contact candidate lookup returned an invalid result.");
      contactCandidates = candidates.filter((candidate): candidate is InboundCandidateResult => Boolean(candidate) && typeof candidate === "object");
    } catch (error) {
      console.warn("[INBOUND_ORDER_PARSE] Contact candidate lookup unavailable.", {
        organizationId,
        errorName: error instanceof Error ? error.name : "UnknownError",
      });
      warnings.push(warning(
        "contact_candidates_unavailable",
        "Contact suggestions are temporarily unavailable. Confirm the contact during review.",
        "warning",
        "customer",
      ));
    }

    return { customerCandidates, contactCandidates, warnings };
  }

  async matchInboundProductCandidates(organizationId: string, result: InboundOrderParsedDraft): Promise<InboundOrderParsedDraft["lineItems"]> {
    const lineItems = [];
    for (let index = 0; index < result.lineItems.length; index += 1) {
      const lineItem = result.lineItems[index];
      try {
        const candidates = await this.repository.searchProductCandidates({
          organizationId,
          sourceText: lineItem.sourceText,
          width: lineItem.width, height: lineItem.height, dimensionsUnit: lineItem.dimensionsUnit,
          productName: lineItem.productName,
          materialText: lineItem.materialText,
          optionTexts: lineItem.optionTexts,
          finishingTexts: lineItem.finishingTexts,
          limit: 5,
        });
        if (!Array.isArray(candidates)) throw new Error("Product candidate lookup returned an invalid result.");
        const validCandidates = candidates.filter((candidate): candidate is InboundCandidateResult => Boolean(candidate) && typeof candidate === "object");
        lineItems.push({
          ...lineItem,
          productCandidates: validCandidates.map(candidateDto),
          candidateProductIds: uniqueIds(validCandidates),
        });
      } catch (error) {
        console.warn("[INBOUND_ORDER_PARSE] Product candidate lookup unavailable.", {
          organizationId,
          lineItemIndex: index,
          errorName: error instanceof Error ? error.name : "UnknownError",
        });
        lineItems.push({
          ...lineItem,
          productCandidates: [],
          candidateProductIds: [],
          warnings: [
            ...lineItem.warnings,
            warning(
              "product_candidates_unavailable",
              "Product suggestions are temporarily unavailable. Select a product during review.",
              "warning",
              `lineItems.${index}.product`,
            ),
          ],
        });
      }
    }
    return lineItems;
  }

  private assertParseAllowed(record: InboundOrderRecord) {
    if (record.createdQuoteId || record.createdOrderId || record.status === "submitted" || record.status === "approved") {
      throw new InboundOrderTransitionError("Converted inbound records cannot be parsed in Phase 2.");
    }
    if (record.status === "terminal" || record.reviewOutcome === "rejected") {
      throw new InboundOrderTransitionError("Rejected inbound records cannot be parsed in Phase 2.");
    }
  }

  private async addCandidateMatches(organizationId: string, draft: InboundOrderParsedDraft): Promise<InboundOrderParsedDraft> {
    const { customerCandidates, contactCandidates, warnings } = await this.matchInboundCustomerCandidates(organizationId, draft);
    const lineItems = await this.matchInboundProductCandidates(organizationId, draft);
    const missingDecisions = [...draft.missingDecisions];
    const existingFields = new Set(missingDecisions.map((decision) => decision.field));
    if (warnings.length > 0 && !existingFields.has("customer")) {
      missingDecisions.push(missingDecision(
        "customer",
        "Confirm the customer and contact before creating a quote or order.",
        "Candidate lookup was unavailable, so the source sender details must be reviewed.",
        "warning",
      ));
      existingFields.add("customer");
    }
    lineItems.forEach((lineItem, index) => {
      const field = `lineItems.${index}.product`;
      if (lineItem.productChoiceQuestion && !lineItem.proposedProductId) {
        const decision = missingDecision(field, "Choose the print product", lineItem.productChoiceQuestion, "blocking");
        const existing = missingDecisions.findIndex(item => item.field === field);
        if (existing >= 0) missingDecisions[existing] = decision;
        else missingDecisions.push(decision);
        existingFields.add(field);
      } else if (lineItem.candidateProductIds.length === 0 && !existingFields.has(field)) {
        missingDecisions.push(missingDecision(
          field,
          "Select the product for this line item.",
          "No product candidate was resolved from the source evidence.",
          "warning",
        ));
        existingFields.add(field);
      }
    });
    return {
      ...draft,
      customer: {
        ...draft.customer,
        customerCandidates: customerCandidates.map(candidateDto),
        contactCandidates: contactCandidates.map(candidateDto),
        candidateCustomerIds: uniqueIds(customerCandidates),
        candidateContactIds: uniqueIds(contactCandidates),
        warnings: [...draft.customer.warnings, ...warnings],
      },
      lineItems,
      missingDecisions,
    };
  }

  private async attachCustomerIntelligence(organizationId: string, draft: InboundOrderParsedDraft): Promise<InboundOrderParsedDraft> {
    if (draft.customerIntelligence) return draft;
    try {
      const summary = await this.customerIntelligence.buildSummaryForParsedDraft({ organizationId, draft });
      return summary ? { ...draft, customerIntelligence: summary } : draft;
    } catch (error) {
      console.warn("[INBOUND_ORDER_PARSE] Customer intelligence unavailable after candidate resolution.", {
        organizationId,
        errorName: error instanceof Error ? error.name : "UnknownError",
      });
      return {
        ...draft,
        globalWarnings: [
          ...draft.globalWarnings,
          warning(
            "customer_intelligence_unavailable",
            "Customer history suggestions are temporarily unavailable. Source evidence remains available for review.",
            "info",
          ),
        ],
      };
    }
  }

  private resolveParsedRecordStatus(draft: InboundOrderParsedDraft, score: number): InboundOrderRecordStatus {
    const hasBlocking = [
      ...draft.globalWarnings,
      ...draft.customer.warnings,
      ...draft.order.warnings,
      ...draft.lineItems.flatMap((lineItem) => lineItem.warnings),
      ...draft.artwork.flatMap((artwork) => artwork.warnings),
    ].some((item) => item.severity === "blocking");
    const structurallyComplete = draft.lineItems.length > 0
      && draft.lineItems.every((lineItem) => Boolean(lineItem.productName || lineItem.sourceText) && Boolean(lineItem.quantity));
    if (structurallyComplete && !hasBlocking && draft.missingDecisions.length === 0 && score >= 70) {
      return "ready";
    }
    return "needs_review";
  }

  private async storeAttemptAndUpdateRecord(args: {
    parseOperationId: string;
    automaticProcessing?: InboundEmailProcessingClaim;
    evidenceFingerprint?: string | null;
    organizationId: string;
    inboundRecordId: string;
    actorUserId: string;
    previousStatus: InboundOrderRecordStatus;
    attempt: CreateInboundOrderParseAttemptValues;
    finalStatus: InboundOrderRecordStatus;
    reviewRequiredReason: string | null;
  }): Promise<InboundOrderParseAttempt> {
    const persistence = new InboundParseDeadline(args, INBOUND_PARSE_PERSIST_MS, undefined, args.parseOperationId);
    try { return await persistence.run("result_persistence", () => this.repository.transaction(async (_tx, repository) => {
    const attempt = await repository.createParseAttempt({ ...args.attempt, id: args.parseOperationId,
      rawResponse: { ...(args.attempt.rawResponse ?? {}), inboundEvidenceFingerprint: args.evidenceFingerprint ?? null },
    });
    const currentRecord = args.attempt.parsedDraft
      ? await repository.getRecord(args.organizationId, args.inboundRecordId)
      : null;
    const currentNormalizedPayload = currentRecord?.normalizedPayloadJson
      && typeof currentRecord.normalizedPayloadJson === "object"
      && !Array.isArray(currentRecord.normalizedPayloadJson)
      ? currentRecord.normalizedPayloadJson as Record<string, unknown>
      : null;
    const completed = await repository.updateRecordWithEvent({
      automaticProcessing: args.automaticProcessing,
      parsedEvidenceFingerprint: args.evidenceFingerprint,
      organizationId: args.organizationId,
      inboundRecordId: args.inboundRecordId,
      patch: {
        status: args.finalStatus,
        ...(args.attempt.parsedDraft ? { parsedAt: new Date() } : {}),
        ...(currentNormalizedPayload?.reparseRecommended
          ? {
            normalizedPayloadJson: {
              ...currentNormalizedPayload,
              reparseRecommended: false,
              reparsedAt: new Date().toISOString(),
            },
          }
          : {}),
        requiresHumanDecision: args.finalStatus !== "ready",
        reviewRequiredReason: args.reviewRequiredReason,
      },
      event: {
        actorUserId: args.actorUserId,
        actorType: "user",
        eventType: "parse.completed",
        fromStatus: args.previousStatus,
        toStatus: args.finalStatus,
        message: args.reviewRequiredReason,
        metadataJson: {
          parseOperationId: args.parseOperationId,
          parseAttemptId: attempt.id,
          parseStatus: attempt.status,
          confidence: attempt.confidence,
          warningCount: Array.isArray(attempt.warnings) ? attempt.warnings.length : 0,
          errorCount: Array.isArray(attempt.errors) ? attempt.errors.length : 0,
          failureCodes: Array.isArray(attempt.errors)
            ? attempt.errors
              .map((error) => error && typeof error === "object" && !Array.isArray(error)
                ? stringValue((error as Record<string, unknown>).code)
                : null)
              .filter((code): code is string => Boolean(code))
            : [],
          warningCodes: Array.isArray(attempt.warnings)
            ? attempt.warnings
              .map((item) => item && typeof item === "object" && !Array.isArray(item)
                ? stringValue((item as Record<string, unknown>).code)
                : null)
              .filter((code): code is string => Boolean(code))
            : [],
          parseResultSummary: parseResultSummary(args.attempt.parsedDraft),
          reviewOnly: true,
        },
      },
    });
    if (!completed) throw new InboundEvidenceConflictError("The request was linked or dismissed before parsing completed. Late suggestions were ignored; staff decisions are unchanged.");
    return attempt;
    })); } finally { persistence.dispose(); }
  }

  private async resultFromAttempt(
    organizationId: string,
    inboundRecordId: string,
    latestAttempt: InboundOrderParseAttempt,
  ): Promise<InboundOrderParseResult> {
    const readback = new InboundParseDeadline({organizationId,inboundRecordId}, INBOUND_PARSE_PERSIST_MS, undefined, latestAttempt.id);
    let record:InboundOrderRecord|null;
    try { record = await readback.run('result_readback', () => this.repository.getRecord(organizationId, inboundRecordId)); }
    finally { readback.dispose(); }
    if (!record) {
      throw new InboundOrderTransitionError("Inbound order record not found after parse", 404);
    }
    return {
      draft: this.parsedDraftFromAttempt(latestAttempt),
      latestAttempt,
      record,
    };
  }

  private parsedDraftFromAttempt(attempt: InboundOrderParseAttempt | null): InboundOrderParsedDraft | null {
    return readInboundParsedDraft(attempt?.parsedDraft);
  }

  private responseForStorage(response: AiProviderResponse, rawObject: unknown): Record<string, unknown> {
    return {
      parsedJson: rawObject,
      provider: response.provider,
      model: response.model,
      requestMetadata: response.requestMetadata,
    };
  }
}

export const inboundOrderParsingService = new InboundOrderParsingService();
