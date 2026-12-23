import { shopInstructionUseSchema } from "./shopInstructions";
import { orderDeadlineSchema, orderDeadlineStateSchema } from "./orderDeadline";
import { z } from "zod";
import { inboundPriceOverrideModes } from "./inboundOrderPricing";
import {
  inboundEmailIgnoreRuleTypeSchema,
  inboundEmailTrustRuleTypeSchema,
  inboundOrderRecordStatusSchema,
  inboundOrderSourceTypeSchema,
  type InboundEmailIgnoreRule,
  type InboundEmailIgnoreRuleType,
  type InboundEmailTrustRule,
  type InboundEmailTrustRuleType,
  type InboundOrderParseAttempt,
  type InboundOrderDecisionFlag,
  type InboundOrderEvent,
  type InboundOrderFile,
  type InboundOrderLineItem,
  type InboundOrderRecord,
  type InboundOrderRecordStatus,
  type InboundOrderReviewSnapshot,
  type InboundOrderSource,
  type InboundOrderSourceType,
  type InboundOrderWarning,
} from "./schema";
import type { LineItemOptionSelectionsV2, OptionTreeV2 } from "./optionTreeV2";
import type { InboundPbv2OptionSuggestion, InboundPbv2RequiredOption } from "./inboundOrderPbv2Options";
import { inboundAttachmentClassificationValues } from "./inboundAttachmentClassification";

export const inboundOrderStatusGroupSchema = z.enum([
  "active",
  "needs_review",
  "waiting",
  "ready",
  "converted",
  "rejected",
  "ignored",
]);

export const inboundOrderListQuerySchema = z.object({
  status: inboundOrderRecordStatusSchema.optional(),
  statusGroup: inboundOrderStatusGroupSchema.optional(),
  trustFilter: z.enum(["all", "trusted", "untrusted", "unknown", "pending_attachment_trust"]).optional(),
  reviewOutcome: z.string().trim().min(1).max(100).optional(),
  sourceType: inboundOrderSourceTypeSchema.optional(),
  sourceId: z.string().trim().min(1).optional(),
  assignedToUserId: z.string().trim().min(1).optional(),
  hasWarnings: z.enum(["true", "false"]).transform((value) => value === "true").optional(),
  hasDecisionFlags: z.enum(["true", "false"]).transform((value) => value === "true").optional(),
  converted: z.enum(["true", "false"]).transform((value) => value === "true").optional(),
  linkedQuoteStatus: z.enum(["draft", "pending_approval", "pending", "active", "canceled"]).optional(),
  search: z.string().trim().min(1).max(255).optional(),
  sort: z.enum([
    "received_desc",
    "received_asc",
    "customer_asc",
    "customer_desc",
    "subject_asc",
    "subject_desc",
    "due_date_asc",
    "due_date_desc",
  ]).default("received_desc"),
  limit: z.coerce.number().int().min(1).max(100).default(25),
  offset: z.coerce.number().int().min(0).default(0),
});

export const manualInboundOrderCreateSchema = z.object({
  reference: z.string().trim().max(255).optional().nullable(),
  senderName: z.string().trim().max(255).optional().nullable(),
  senderEmail: z.string().trim().email().max(255).optional().nullable(),
  subject: z.string().trim().max(500).optional().nullable(),
  bodyText: z.string().trim().min(1, "Body text is required.").max(50000),
  notes: z.string().trim().max(10000).optional().nullable(),
});

export const inboundOrderStatusUpdateSchema = z.object({
  expectedEvidenceFingerprint: z.string().trim().min(1).max(100).optional().nullable(),
  status: z.union([
    inboundOrderRecordStatusSchema,
    z.enum(["waiting", "converted", "rejected", "ignored"]),
  ]),
});

export const inboundEmailIgnoreRuleCreateSchema = z.object({
  ruleType: inboundEmailIgnoreRuleTypeSchema,
  ruleValue: z.string().trim().min(1).max(500),
  notes: z.string().trim().max(2000).optional().nullable(),
  enabled: z.boolean().optional(),
  resolveConflict: z.enum(["disable_conflicting_rule"]).optional(),
});

export const inboundEmailIgnoreRuleUpdateSchema = z.object({
  ruleType: inboundEmailIgnoreRuleTypeSchema.optional(),
  ruleValue: z.string().trim().min(1).max(500).optional(),
  enabled: z.boolean().optional(),
  notes: z.string().trim().max(2000).optional().nullable(),
  resolveConflict: z.enum(["disable_conflicting_rule"]).optional(),
});

export const inboundEmailTrustRuleCreateSchema = z.object({
  ruleType: inboundEmailTrustRuleTypeSchema,
  ruleValue: z.string().trim().min(1).max(500),
  notes: z.string().trim().max(2000).optional().nullable(),
  enabled: z.boolean().optional(),
  resolveConflict: z.enum(["disable_conflicting_rule"]).optional(),
});

export const inboundEmailTrustRuleUpdateSchema = z.object({
  ruleType: inboundEmailTrustRuleTypeSchema.optional(),
  ruleValue: z.string().trim().min(1).max(500).optional(),
  enabled: z.boolean().optional(),
  notes: z.string().trim().max(2000).optional().nullable(),
  resolveConflict: z.enum(["disable_conflicting_rule"]).optional(),
});

export const inboundAttachmentTrustActionSchema = z.object({
  action: z.enum(["trust_sender_and_download", "trust_domain_and_download", "download_once", "keep_blocked"]),
  note: z.string().trim().max(2000).optional().nullable(),
});

export const inboundRecordTrustActionSchema = z.object({
  action: z.enum([
    "trust_sender",
    "trust_domain",
    "trust_sender_and_download",
    "trust_domain_and_download",
  ]),
  note: z.string().trim().max(2000).optional().nullable(),
  resolveConflict: z.enum(["disable_conflicting_rule"]).optional(),
});

export const inboundOrderIgnoreActionSchema = z.object({
  expectedEvidenceFingerprint: z.string().trim().min(1).max(100).optional().nullable(),
  action: z.enum([
    "ignore_once",
    "ignore_sender",
    "ignore_domain",
    "ignore_subject",
    "ignore_sender_subject",
  ]),
  note: z.string().trim().max(2000).optional().nullable(),
  resolveConflict: z.enum(["disable_conflicting_rule"]).optional(),
});

export const inboundOrderBulkActionSchema = z.object({
  expectedEvidenceFingerprints: z.record(z.string().trim().min(1).max(100).nullable()).optional(),
  recordIds: z.array(z.string().trim().min(1)).min(1).max(100),
  action: z.enum([
    "trust_sender",
    "trust_domain",
    "ignore_once",
    "ignore_sender",
    "ignore_domain",
    "ignore_subject",
    "ignore_sender_subject",
    "delete",
    "reject",
  ]),
  note: z.string().trim().max(2000).optional().nullable(),
  resolveConflict: z.enum(["disable_conflicting_rule"]).optional(),
});

export const inboundOrderParseAttemptStatusValues = ["success", "failed", "repaired", "fallback"] as const;
export const inboundOrderParseAttemptStatusSchema = z.enum(inboundOrderParseAttemptStatusValues);
export const inboundOrderAttachmentClassificationSchema = z.enum(inboundAttachmentClassificationValues);

export const inboundOrderParseWarningSchema = z.object({
  code: z.string().trim().min(1).max(100).default("parse_warning"),
  message: z.string().trim().min(1).max(1000),
  severity: z.enum(["info", "warning", "blocking"]).default("warning"),
  fieldPath: z.string().trim().max(255).optional().nullable(),
});

export const inboundOrderCandidateSchema = z.object({
  id: z.string().trim().min(1),
  label: z.string().trim().min(1),
  confidence: z.number().min(0).max(100),
  reason: z.string().trim().max(1000).optional().nullable(),
  metadata: z.record(z.unknown()).default({}),
});

export const inboundOrderEvidenceItemSchema = z.object({
  type: z.enum(["EMAIL_SUBJECT", "EMAIL_BODY", "THREAD_MESSAGE", "PDF_ATTACHMENT", "TEXT_ATTACHMENT", "MANUAL_NOTES"]),
  label: z.string().trim().min(1).max(255),
  sourceId: z.string().trim().max(255).optional().nullable(),
  fileName: z.string().trim().max(512).optional().nullable(),
  mimeType: z.string().trim().max(255).optional().nullable(),
  rawText: z.string().trim().max(50000).optional().nullable(),
  pageCount: z.number().int().positive().optional().nullable(),
  artworkTrimBox: z.object({
    fileIdentity: z.string().min(1),
    widthIn: z.number().positive(),
    heightIn: z.number().positive(),
  }).optional(),
  documentType: z.enum(["purchase_order", "artwork_reference", "unknown"]).default("unknown"),
  documentConfidence: z.number().min(0).max(100).default(0),
  extractionStatus: z.enum(["successful", "failed", "not_attempted"]).default("not_attempted"),
  manualClassificationUsed: z.boolean().optional(),
  automaticClassification: inboundOrderAttachmentClassificationSchema.optional(),
  manualClassification: inboundOrderAttachmentClassificationSchema.optional(),
  finalClassification: inboundOrderAttachmentClassificationSchema.optional(),
  classificationInfluence: z.string().trim().max(1000).optional().nullable(),
  learningEvidence: z.record(z.unknown()).optional(),
  poSummary: z.object({
    poNumber: z.string().trim().max(255).optional().nullable(),
    customer: z.string().trim().max(255).optional().nullable(),
    contact: z.string().trim().max(255).optional().nullable(),
    dueDate: z.string().trim().max(80).optional().nullable(),
    quantity: z.number().positive().optional().nullable(),
    productDescription: z.string().trim().max(1000).optional().nullable(),
    material: z.string().trim().max(255).optional().nullable(),
    dimensions: z.string().trim().max(120).optional().nullable(),
    printSpecs: z.array(z.string().trim().min(1).max(255)).default([]),
    shippingNotes: z.string().trim().max(2000).optional().nullable(),
    price: z.string().trim().max(120).optional().nullable(),
    pricing: z.object({
      approvedPriceCents: z.number().int().min(0).nullable().default(null),
      unitPriceCents: z.number().int().min(0).nullable().default(null),
      extendedPriceCents: z.number().int().min(0).nullable().default(null),
      rushFeesCents: z.number().int().min(0).nullable().default(null),
      totalPriceCents: z.number().int().min(0).nullable().default(null),
      alternatePricingNotes: z.array(z.string().trim().min(1).max(500)).default([]),
      evidenceText: z.string().trim().max(1000).nullable().default(null),
      sourceDocument: z.string().trim().max(512).nullable().default(null),
    }).optional().nullable(),
    versionCount: z.number().positive().optional().nullable(),
    dateCandidates: z.array(z.object({
      parsedDate: z.string().trim().max(80),
      sourceText: z.string().trim().max(500),
      classification: z.enum(["PO_DATE", "ORDER_DATE", "DUE_DATE", "ARRIVAL_DATE", "SHIP_DATE", "EVENT_DATE", "UNKNOWN"]),
      confidence: z.number().min(0).max(100),
    })).default([]),
    fieldSources: z.record(z.object({
      value: z.union([z.string(), z.number(), z.boolean()]).nullable(),
      sourceType: z.enum(["EMAIL_SUBJECT", "EMAIL_BODY", "THREAD_MESSAGE", "PDF_ATTACHMENT", "TEXT_ATTACHMENT", "MANUAL_NOTES"]),
      sourceDocument: z.string().trim().max(512).optional().nullable(),
      sourceText: z.string().trim().max(1000).optional().nullable(),
      confidence: z.number().min(0).max(100),
    })).default({}),
  }).optional().nullable(),
  warnings: z.array(inboundOrderParseWarningSchema).default([]),
});

export const inboundOrderEvidenceSourceSchema = z.object({
  sourceType: z.enum(["EMAIL_SUBJECT", "EMAIL_BODY", "THREAD_MESSAGE", "PDF_ATTACHMENT", "TEXT_ATTACHMENT", "MANUAL_NOTES", "ARTWORK_LINK", "ATTACHMENT_METADATA"]),
  label: z.string().trim().min(1).max(255),
  sourceDocument: z.string().trim().max(512).optional().nullable(),
  sourceText: z.string().trim().max(1000).optional().nullable(),
  confidence: z.number().min(0).max(100).default(0),
});

export const inboundOrderEvidenceSummaryFieldSchema = z.object({
  value: z.union([z.string(), z.number(), z.boolean()]).nullable().default(null),
  status: z.enum(["confirmed", "candidate", "conflict", "missing"]).default("missing"),
  sources: z.array(inboundOrderEvidenceSourceSchema).default([]),
  conflicts: z.array(inboundOrderParseWarningSchema).default([]),
});

export const inboundOrderEvidenceReconciliationSchema = z.object({
  product: inboundOrderEvidenceSummaryFieldSchema,
  quantity: inboundOrderEvidenceSummaryFieldSchema,
  dimensions: inboundOrderEvidenceSummaryFieldSchema,
  material: inboundOrderEvidenceSummaryFieldSchema,
  dueDate: inboundOrderEvidenceSummaryFieldSchema,
  rushStatus: inboundOrderEvidenceSummaryFieldSchema,
  artworkStatus: inboundOrderEvidenceSummaryFieldSchema,
  pricingStatus: inboundOrderEvidenceSummaryFieldSchema,
});

const confidenceSchema = z.number().min(0).max(100).default(0);
const stringArraySchema = z.array(z.string().trim().min(1).max(500)).default([]);

export const inboundCustomerIntelligenceSummarySchema = z.object({
  customer: z.object({
    id: z.string().trim().min(1),
    companyName: z.string().trim().max(255),
    email: z.string().trim().max(255).nullable().default(null),
  }),
  scopeMonths: z.number().int().positive().default(24),
  maxRecords: z.number().int().positive().default(50),
  recordCount: z.number().int().min(0).default(0),
  generatedAt: z.string().trim().min(1),
  recentProducts: z.array(z.object({
    productId: z.string().trim().min(1).nullable().default(null),
    label: z.string().trim().min(1).max(255),
    lastSeenAt: z.string().trim().max(80).nullable().default(null),
  })).default([]),
  frequentProducts: z.array(z.object({
    productId: z.string().trim().min(1).nullable().default(null),
    label: z.string().trim().min(1).max(255),
    count: z.number().int().min(1),
    lastSeenAt: z.string().trim().max(80).nullable().default(null),
  })).default([]),
  frequentMaterials: z.array(z.object({
    label: z.string().trim().min(1).max(255),
    count: z.number().int().min(1),
    lastSeenAt: z.string().trim().max(80).nullable().default(null),
  })).default([]),
  frequentDimensions: z.array(z.object({
    label: z.string().trim().min(1).max(120),
    width: z.number().positive().nullable().default(null),
    height: z.number().positive().nullable().default(null),
    unit: z.string().trim().max(40).nullable().default(null),
    count: z.number().int().min(1),
    lastSeenAt: z.string().trim().max(80).nullable().default(null),
  })).default([]),
  frequentFinishing: z.array(z.object({
    label: z.string().trim().min(1).max(255),
    count: z.number().int().min(1),
    lastSeenAt: z.string().trim().max(80).nullable().default(null),
  })).default([]),
  commonTerminology: z.array(z.object({
    term: z.string().trim().min(1).max(120),
    count: z.number().int().min(1),
  })).default([]),
  recentOrderReferences: z.array(z.object({
    sourceType: z.enum(["order", "quote"]),
    sourceId: z.string().trim().min(1),
    reference: z.string().trim().min(1).max(120),
    createdAt: z.string().trim().max(80).nullable().default(null),
    productSummary: z.string().trim().max(255).nullable().default(null),
  })).default([]),
});

export const inboundOrderParsedDraftSchema = z.object({
  customer: z.object({
    sourceName: z.string().trim().max(255).nullable().default(null),
    sourceEmail: z.string().trim().max(255).nullable().default(null),
    sourcePhone: z.string().trim().max(80).nullable().default(null),
    companyName: z.string().trim().max(255).nullable().default(null),
    candidateCustomerIds: z.array(z.string()).default([]),
    candidateContactIds: z.array(z.string()).default([]),
    customerCandidates: z.array(inboundOrderCandidateSchema).default([]),
    contactCandidates: z.array(inboundOrderCandidateSchema).default([]),
    confidence: confidenceSchema,
    warnings: z.array(inboundOrderParseWarningSchema).default([]),
  }),
  order: z.object({
    jobLabel: z.string().trim().max(255).nullable().optional(),
    requestedDueDate: z.string().trim().max(80).nullable().default(null),
    requestedDeadline: orderDeadlineSchema.nullable().optional(),
    requestedShipMethod: z.string().trim().max(160).nullable().default(null),
    requestedPickup: z.boolean().nullable().default(null),
    poNumber: z.string().trim().max(255).nullable().default(null),
    // Source amount only; never a canonical price or an authorized override.
    poTotalPriceCents: z.number().int().nonnegative().nullable().default(null),
    notes: z.string().trim().max(10000).nullable().default(null),
    confidence: confidenceSchema,
    warnings: z.array(inboundOrderParseWarningSchema).default([]),
  }),
  lineItems: z.array(z.object({
    sourceText: z.string().trim().max(5000).nullable().default(null),
    productName: z.string().trim().max(255).nullable().default(null),
    candidateProductIds: z.array(z.string()).default([]),
    proposedProductId: z.string().trim().max(255).nullable().optional(),
    productProposalReason: z.string().trim().max(1000).nullable().optional(),
    productChoiceQuestion: z.string().trim().min(1).max(255).nullable().optional(),
    shopInstructionUses: z.array(shopInstructionUseSchema).max(4).optional(),
    productCandidates: z.array(inboundOrderCandidateSchema).default([]),
    quantity: z.number().positive().nullable().default(null),
    width: z.number().positive().nullable().default(null),
    height: z.number().positive().nullable().default(null),
    dimensionsUnit: z.string().trim().max(40).nullable().default(null),
    materialText: z.string().trim().max(255).nullable().default(null),
    optionTexts: stringArraySchema,
    finishingTexts: stringArraySchema,
    artworkRefs: stringArraySchema,
    productionNotes: z.string().trim().max(10000).nullish(),
    confidence: confidenceSchema,
    warnings: z.array(inboundOrderParseWarningSchema).default([]),
  })).default([]),
  artwork: z.array(z.object({
    filename: z.string().trim().max(512).nullable().default(null),
    sourceReference: z.string().trim().max(512).nullable().default(null),
    likelyLineItemIndex: z.number().int().min(0).nullable().default(null),
    purpose: z.enum(["artwork", "proof", "reference", "unknown"]).default("unknown"),
    confidence: confidenceSchema,
    warnings: z.array(inboundOrderParseWarningSchema).default([]),
  })).default([]),
  globalWarnings: z.array(inboundOrderParseWarningSchema).default([]),
  missingDecisions: z.array(z.object({
    field: z.string().trim().min(1).max(255),
    label: z.string().trim().min(1).max(255),
    reason: z.string().trim().min(1).max(1000),
    severity: z.enum(["info", "warning", "blocking"]).default("warning"),
  })).default([]),
  evidence: z.object({
    items: z.array(inboundOrderEvidenceItemSchema).default([]),
    conflicts: z.array(inboundOrderParseWarningSchema).default([]),
    reconciliation: inboundOrderEvidenceReconciliationSchema.nullable().default(null),
  }).default({ items: [], conflicts: [], reconciliation: null }),
  customerIntelligence: inboundCustomerIntelligenceSummarySchema.nullable().default(null),
});

export const inboundOrderReviewDraftStatusValues = ["draft", "ready_to_convert", "rejected"] as const;
export const inboundOrderReviewDraftStatusSchema = z.enum(inboundOrderReviewDraftStatusValues);

export const inboundOrderReviewDecisionStatusValues = ["resolved", "acknowledged", "still_blocking"] as const;
export const inboundOrderReviewDecisionStatusSchema = z.enum(inboundOrderReviewDecisionStatusValues);

export const inboundOrderArtworkReviewStatusValues = ["supplied", "to_follow", "missing", "not_required"] as const;
export const inboundOrderArtworkReviewStatusSchema = z.enum(inboundOrderArtworkReviewStatusValues);

const nullableTextSchema = z.string().trim().max(10000).optional().nullable();
export const inboundOrderReviewValueSourceSchema = z.enum([
  "ai_inferred",
  "crm_match",
  "catalog_match",
  "entry_default",
  "source_evidence",
  "staff_selected",
]);

export const inboundOrderReviewedCustomerSchema = z.object({
  buyerMatch: z.object({
    companyName: z.string(),
    source: z.enum(["po", "extracted"]),
    candidates: z.array(z.object({ customerId: z.string().min(1), customerName: z.string(), email: z.string().nullable() })),
  }).nullable().optional(),
  senderMatch: z.object({
    email: z.string().max(255).nullable(),
    status: z.enum(["matched", "ambiguous", "none"]),
    candidates: z.array(z.object({ customerId: z.string().min(1), customerName: z.string(), contactId: z.string().nullable(), contactName: z.string().nullable() })),
  }).nullable().default(null),
  sourceName: z.string().trim().max(255).nullable().default(null),
  sourceEmail: z.string().trim().max(255).nullable().default(null),
  sourcePhone: z.string().trim().max(80).nullable().default(null),
  companyName: z.string().trim().max(255).nullable().default(null),
  selectedCustomerId: z.string().trim().min(1).nullable().default(null),
  selectedCustomerSource: z.enum(["interpreted_customer_match", "ai_inferred", "crm_match", "staff_selected"]).nullable().default(null),
  selectedCustomerReason: z.string().trim().max(1000).nullable().default(null),
  selectedCustomerConfidence: z.number().min(0).max(100).nullable().default(null),
  selectedContactId: z.string().trim().min(1).nullable().default(null),
  selectedContactSource: z.enum(["interpreted_contact_match", "ai_inferred", "crm_match", "staff_selected"]).nullable().default(null),
  selectedContactReason: z.string().trim().max(1000).nullable().default(null),
  selectedContactConfidence: z.number().min(0).max(100).nullable().default(null),
  unresolvedCustomer: z.boolean().default(false),
  unresolvedContact: z.boolean().default(false),
  notes: nullableTextSchema.default(null),
});

export const inboundOrderReviewedOrderSchema = z.object({
  jobLabel: z.string().trim().max(255).nullable().optional(),
  intent: z.enum(["quote", "order", "unknown"]).default("unknown"),
  intentSource: z.enum(['staff_selected','intake_classification']).optional(),
  poNumber: z.string().trim().max(255).nullable().default(null),
  dueDate: z.string().trim().max(80).nullable().default(null),
  deadlineJson: orderDeadlineStateSchema.nullable().optional(),
  priority: z.enum(["rush", "normal", "low"]).default("normal"),
  shipMethod: z.string().trim().max(160).nullable().default(null),
  fulfillmentType: z.enum(["pickup", "shipping", "unknown"]).default("unknown"),
  internalNotes: nullableTextSchema.default(null),
  customerNotes: nullableTextSchema.default(null),
});

export const inboundOrderArtworkLinkSourceValues = ["ai_suggested", "staff_selected", "staff_removed", "unresolved"] as const;
export const inboundOrderArtworkLinkSourceSchema = z.enum(inboundOrderArtworkLinkSourceValues);

export const inboundOrderArtworkAttachmentRoleValues = ["artwork", "po", "reference", "ignore_inline", "other"] as const;
export const inboundOrderArtworkAttachmentRoleSchema = z.enum(inboundOrderArtworkAttachmentRoleValues);
export const inboundOrderAttachmentClassificationSourceSchema = z.enum(["automatic", "manual_override"]);
export const inboundOrderArtworkAssignmentSideSchema = z.enum(["front", "back", "both", "unassigned"]);

export const inboundOrderArtworkLinkSchema = z.object({
  fileId: z.string().trim().min(1),
  fileRecordId: z.string().trim().min(1).nullable().default(null),
  filename: z.string().trim().max(512).nullable().default(null),
  mimeType: z.string().trim().max(255).nullable().default(null),
  sizeBytes: z.number().int().min(0).nullable().default(null),
  role: inboundOrderArtworkAttachmentRoleSchema.default("artwork"),
  // Explicit production intent. `both` means the same source file is used for
  // front and back; it is not inferred from attachment order.
  assignmentSide: inboundOrderArtworkAssignmentSideSchema.default("unassigned"),
  // Explicit production instruction. Null means the file is attached but not
  // allocated yet; a reference-only link must always remain null.
  productionQuantity: z.number().int().positive().nullable().default(null),
  productionGroupId: z.string().trim().min(1).max(128).nullable().default(null),
  source: inboundOrderArtworkLinkSourceSchema.default("ai_suggested"),
  confidence: z.number().min(0).max(100).nullable().default(null),
  reason: z.string().trim().max(1000).nullable().default(null),
  classification: inboundOrderAttachmentClassificationSchema.optional(),
  classificationConfidence: z.number().min(0).max(100).nullable().optional(),
  classificationReasons: z.array(z.string().trim().min(1).max(300)).default([]),
  classificationSource: inboundOrderAttachmentClassificationSourceSchema.default("automatic"),
  automaticClassification: inboundOrderAttachmentClassificationSchema.optional(),
  automaticClassificationConfidence: z.number().min(0).max(100).nullable().optional(),
  automaticClassificationReasons: z.array(z.string().trim().min(1).max(300)).default([]),
  classificationBreakdown: z.object({
    filename: z.array(z.string().trim().min(1).max(300)).default([]),
    content: z.array(z.string().trim().min(1).max(300)).default([]),
    metadata: z.array(z.string().trim().min(1).max(300)).default([]),
    manual: z.array(z.string().trim().min(1).max(300)).default([]),
    scores: z.record(z.number()).default({}),
  }).optional(),
  manualOverride: z.boolean().default(false),
  learningEvidence: z.object({
    inboundRecordId: z.string().trim().min(1),
    attachmentKey: z.string().trim().min(1).max(255),
    attachmentId: z.string().trim().min(1).nullable().default(null),
    fileRecordId: z.string().trim().min(1).nullable().default(null),
    senderEmail: z.string().trim().max(255).nullable().default(null),
    senderDomain: z.string().trim().max(255).nullable().default(null),
    subject: z.string().trim().max(500).nullable().default(null),
    filename: z.string().trim().max(512).nullable().default(null),
    extension: z.string().trim().max(40).nullable().default(null),
    originalAutomaticClassification: inboundOrderAttachmentClassificationSchema,
    correctedManualClassification: inboundOrderAttachmentClassificationSchema,
    automaticConfidence: z.number().min(0).max(100).nullable().default(null),
    automaticReasons: z.array(z.string().trim().min(1).max(300)).default([]),
    capturedAt: z.string().trim().min(1),
    userId: z.string().trim().min(1).nullable().default(null),
    note: z.string().trim().max(500).default("Manual correction captured for future classification learning."),
  }).optional(),
});

export const inboundOrderPoPriceResolutionSchema = z.enum([
  "accept_system_price",
  "honor_po_price",
  "pricing_exception",
]);

export const inboundOrderLinePricingReviewSchema = z.object({
  status: z.enum(["not_available", "matched", "mismatch", "resolved"]).default("not_available"),
  message: z.string().trim().max(500).nullable().default(null),
  acknowledged: z.boolean().default(false),
  resolution: inboundOrderPoPriceResolutionSchema.nullable().default(null),
  resolutionNote: nullableTextSchema.default(null),
  poPriceCents: z.number().int().min(0).nullable().default(null),
  poUnitPriceCents: z.number().int().min(0).nullable().default(null),
  poExtendedPriceCents: z.number().int().min(0).nullable().default(null),
  poRushFeesCents: z.number().int().min(0).nullable().default(null),
  poTotalPriceCents: z.number().int().min(0).nullable().default(null),
  systemPriceCents: z.number().int().min(0).nullable().default(null),
  systemUnitPriceCents: z.number().int().min(0).nullable().default(null),
  differenceCents: z.number().int().nullable().default(null),
  comparisonType: z.enum(["total", "unit", "approved", "extended"]).nullable().default(null),
  sourceEvidence: z.array(z.string().trim().min(1).max(500)).default([]),
  alternatePricingNotes: z.array(z.string().trim().min(1).max(500)).default([]),
  evaluatedAt: z.string().trim().max(80).nullable().default(null),
  priceOverrideMode: z.enum(inboundPriceOverrideModes).nullable().default(null),
  priceOverrideValueCents: z.number().int().min(0).nullable().default(null),
  priceOverrideSource: z.enum(["staff", "po"]).nullable().default(null),
  effectiveUnitPriceCents: z.number().int().min(0).nullable().default(null),
  effectiveTotalCents: z.number().int().min(0).nullable().default(null),
});

export const inboundOrderCombineSchema = z.object({
  recordIds: z.array(z.string().trim().min(1)).min(2).max(20),
  primaryRecordId: z.string().trim().min(1),
  confirmCustomerMismatch: z.boolean().optional().default(false),
  confirmMultipleDrafts: z.boolean().optional().default(false),
});

export function inboundPurchaseOrderRevisionTargets<T extends {
  role?: string | null;
  orderLineItemId?: string | null;
  customerPoCurrent?: boolean | null;
}>(attachments: readonly T[]): T[] {
  return attachments.filter(file => file.role === "customer_po" && !file.orderLineItemId && file.customerPoCurrent !== false);
}

export const inboundOrderAttachToOrderSchema = z.object({
  expectedEvidenceFingerprint: z.string().trim().min(1).max(100).optional().nullable(),
  orderId: z.string().trim().min(1),
  replacesPurchaseOrderAttachmentId: z.string().trim().min(1).optional().nullable(),
  includeMessageHistory: z.boolean().optional().default(true),
  includeAttachments: z.boolean().optional().default(true),
  includeParsedNotes: z.boolean().optional().default(true),
  includeJunkAttachments: z.boolean().optional().default(false),
  confirmCustomerMismatch: z.boolean().optional().default(false),
  artworkAssignments: z.array(z.object({
    fileId: z.string().trim().min(1),
    orderLineItemId: z.string().trim().min(1).nullable().default(null),
    side: z.enum(["front", "back", "na"]).optional().default("na"),
  })).default([]),
});

export const inboundOrderArtworkQuantityModeSchema = z.enum([
  "one_each_per_file",
  "same_quantity_each",
]);

export const inboundOrderReviewedLineItemSchema = z.object({
  sourceLineItemId: z.string().trim().min(1).nullable().default(null),
  sourceLineItemIndex: z.number().int().nonnegative().optional(),
  sourceText: z.string().trim().max(5000).nullable().default(null),
  productName: z.string().trim().max(255).nullable().default(null),
  selectedProductId: z.string().trim().min(1).nullable().default(null),
  selectedProductSource: inboundOrderReviewValueSourceSchema.nullable().default(null),
  interpretedProductId: z.string().trim().min(1).nullable().default(null),
  interpretedProductReason: z.string().trim().max(1000).nullable().default(null),
  interpretedProductConfidence: z.number().min(0).max(100).nullable().default(null),
  productUnresolved: z.boolean().default(false),
  quantity: z.number().positive().nullable().default(null),
  quantitySource: inboundOrderReviewValueSourceSchema.nullable().default(null),
  width: z.number().positive().nullable().default(null),
  height: z.number().positive().nullable().default(null),
  dimensionsUnit: z.string().trim().max(40).nullable().default(null),
  dimensionsSource: inboundOrderReviewValueSourceSchema.nullable().default(null),
  dimensionsArtworkFileId: z.string().min(1).nullable().optional(),
  materialText: z.string().trim().max(255).nullable().default(null),
  materialSource: inboundOrderReviewValueSourceSchema.nullable().default(null),
  printSpecs: z.array(z.string().trim().min(1).max(255)).default([]),
  printSpecsSource: inboundOrderReviewValueSourceSchema.nullable().default(null),
  optionTexts: stringArraySchema,
  optionTextsSource: inboundOrderReviewValueSourceSchema.nullable().default(null),
  finishingTexts: stringArraySchema,
  finishingTextsSource: inboundOrderReviewValueSourceSchema.nullable().default(null),
  optionSelectionsJson: z.object({
    schemaVersion: z.literal(2).default(2),
    selected: z.record(z.object({
      value: z.unknown(),
      note: z.string().trim().max(1000).optional(),
      origin: z.enum(["DEFAULT", "AI_INFERRED", "SOURCE_EVIDENCE", "USER_SELECTED"]).optional(),
      evidence: z.string().trim().max(1000).nullable().optional(),
    })).default({}),
    resolved: z.record(z.unknown()).optional(),
  }).nullable().default(null),
  pbv2TreeVersionId: z.string().trim().min(1).nullable().default(null),
  pbv2OptionSuggestions: z.array(z.object({
    selectionKey: z.string().trim().min(1),
    nodeId: z.string().trim().min(1),
    label: z.string().trim().min(1),
    value: z.unknown(),
    choiceLabel: z.string().trim().min(1),
    source: z.enum(["product_default", "source_evidence", "deterministic_print_spec_rule", "customer_history", "staff_selected"]).default("source_evidence"),
    origin: z.enum(["DEFAULT", "AI_INFERRED", "SOURCE_EVIDENCE", "USER_SELECTED"]).default("SOURCE_EVIDENCE"),
    evidence: z.string().trim().max(1000).nullable().default(null),
    conflictsWithDefault: z.boolean().default(false),
    defaultChoiceLabel: z.string().trim().max(255).nullable().default(null),
    confidence: z.number().min(0).max(100),
    reason: z.string().trim().min(1).max(1000),
  })).default([]),
  pricingReviewJson: inboundOrderLinePricingReviewSchema.nullable().default(null),
  artworkLinks: z.array(inboundOrderArtworkLinkSchema).default([]),
  // Existing line items represent one specification shared by every linked
  // artwork file, so retain that behavior unless staff explicitly chooses
  // one finished item per artwork file.
  artworkQuantityMode: inboundOrderArtworkQuantityModeSchema.default("same_quantity_each"),
  productionNotes: z.string().max(10000).nullish(),
  notes: nullableTextSchema.default(null),
});

export const inboundOrderReviewedArtworkSchema = z.object({
  status: inboundOrderArtworkReviewStatusSchema.default("missing"),
  refs: z.array(z.object({
    filename: z.string().trim().max(512).nullable().default(null),
    sourceReference: z.string().trim().max(512).nullable().default(null),
    likelyLineItemIndex: z.number().int().min(0).nullable().default(null),
    purpose: z.enum(["artwork", "proof", "reference", "unknown"]).default("unknown"),
  })).default([]),
  unassignedAttachments: z.array(inboundOrderArtworkLinkSchema).default([]),
  notes: nullableTextSchema.default(null),
});

export const inboundOrderReviewedMissingDecisionSchema = z.object({
  field: z.string().trim().min(1).max(255),
  label: z.string().trim().min(1).max(255),
  reason: z.string().trim().min(1).max(1000),
  severity: z.enum(["info", "warning", "blocking"]).default("warning"),
  status: inboundOrderReviewDecisionStatusSchema.default("still_blocking"),
  resolutionNote: nullableTextSchema.default(null),
});

export const inboundOrderReviewedWarningSchema = inboundOrderParseWarningSchema.extend({
  acknowledged: z.boolean().default(false),
  acknowledgementNote: nullableTextSchema.default(null),
});

export const inboundOrderUnsupportedRequestFindingSchema = z.object({
  type: z.literal("UNSUPPORTED_REQUEST"),
  requestedText: z.string().trim().min(1).max(1000),
  category: z.string().trim().min(1).max(100),
  matchedProduct: z.string().trim().max(255).nullable().default(null),
  reason: z.string().trim().min(1).max(1000),
  severity: z.literal("review_required").default("review_required"),
  suggestedAction: z.string().trim().min(1).max(1000),
});

export const inboundOrderReviewDraftPayloadSchema = z.object({
  status: inboundOrderReviewDraftStatusSchema.default("draft"),
  reviewedCustomerJson: inboundOrderReviewedCustomerSchema,
  reviewedOrderJson: inboundOrderReviewedOrderSchema,
  reviewedLineItemsJson: z.array(inboundOrderReviewedLineItemSchema).default([]),
  reviewedArtworkJson: inboundOrderReviewedArtworkSchema,
  missingDecisionsJson: z.array(inboundOrderReviewedMissingDecisionSchema).default([]),
  warningsJson: z.array(inboundOrderReviewedWarningSchema).default([]),
  unsupportedRequestsJson: z.array(inboundOrderUnsupportedRequestFindingSchema).default([]),
  customerIntelligenceJson: inboundCustomerIntelligenceSummarySchema.nullable().default(null),
  reviewNotes: nullableTextSchema.default(null),
  // Written only by the server review command; previous snapshots preserve history.
  reviewResolutionsJson: z.array(z.object({
    issueId: z.string(), field: z.string(), evidenceIdentity: z.string(),
    action: z.enum(['accept_source', 'confirm_current', 'interpretation_incorrect', 'dismiss']),
    originalInterpretation: z.unknown(), confirmedValue: z.unknown(),
    evidenceFingerprint: z.string().nullable(), actorUserId: z.string(), createdAt: z.string(), reason: z.string().nullable(),
  })).optional(),
});

export const inboundOrderManualDraftSchema = z.object({
  action: z.enum(["initialize", "review_evidence", "review_pages"]),
  expectedSnapshotId: z.string().min(1).nullable(),
  expectedEvidenceFingerprint: z.string().min(1).max(100).nullable(),
}).strict();
export type InboundOrderManualDraftRequest = z.infer<typeof inboundOrderManualDraftSchema>;

export const inboundOrderReviewDraftSaveSchema = inboundOrderReviewDraftPayloadSchema.omit({ status: true, reviewResolutionsJson: true }).extend({
  status: z.literal("draft").optional().default("draft"),
  expectedSnapshotId: z.string().min(1).nullable().optional(),
  expectedEvidenceFingerprint: z.string().min(1).nullable().optional(),
  reviewAction: z.object({
    issueId: z.string().min(1).max(600),
    action: z.enum(['accept_source', 'confirm_current', 'interpretation_incorrect', 'dismiss']),
    reason: z.string().trim().max(2000).nullable().optional(),
  }).optional(),
});

export type InboundOrderReviewDraftStatus = z.infer<typeof inboundOrderReviewDraftStatusSchema>;
export type InboundOrderReviewDecisionStatus = z.infer<typeof inboundOrderReviewDecisionStatusSchema>;
export type InboundOrderArtworkReviewStatus = z.infer<typeof inboundOrderArtworkReviewStatusSchema>;
export type InboundOrderReviewValueSource = z.infer<typeof inboundOrderReviewValueSourceSchema>;
export type InboundOrderReviewDraftPayload = z.infer<typeof inboundOrderReviewDraftPayloadSchema>;
export type InboundOrderLinePricingReview = z.infer<typeof inboundOrderLinePricingReviewSchema>;
export type InboundCustomerIntelligenceSummary = z.infer<typeof inboundCustomerIntelligenceSummarySchema>;
export type InboundOrderUnsupportedRequestFinding = z.infer<typeof inboundOrderUnsupportedRequestFindingSchema>;
export type InboundOrderArtworkLink = z.infer<typeof inboundOrderArtworkLinkSchema>;
export type InboundOrderReviewDraftSaveRequest = Omit<z.infer<typeof inboundOrderReviewDraftSaveSchema>, "unsupportedRequestsJson" | "customerIntelligenceJson"> & {
  unsupportedRequestsJson?: InboundOrderUnsupportedRequestFinding[];
  customerIntelligenceJson?: InboundCustomerIntelligenceSummary | null;
};

export type InboundOrderReviewReadinessScore = {
  overall: number;
  customer: number;
  contact: number;
  product: number;
  options: number;
  artwork: {
    score: number;
    status: InboundOrderArtworkReviewStatus;
    label: string;
  };
};

export type InboundOrderInterpretationConfidence = {
  product: number;
  options: number;
  overall: number;
};

export type InboundOrderReviewDraftDto = InboundOrderReviewDraftPayload & {
  reviewInterpretation?: InboundOrderParsedDraft | null;
  id: string | null;
  snapshotId: string | null;
  snapshotVersion: number | null;
  inboundOrderRecordId: string;
  organizationId: string;
  sourceParseAttemptId: string | null;
  sourceParseAttemptCreatedAt: string | null;
  latestParseAttemptId: string | null;
  latestParseAttemptCreatedAt: string | null;
  hasNewerParse: boolean;
  evidenceFingerprint?: string | null;
  currentEvidenceFingerprint?: string | null;
  evidenceReviewRequired?: boolean;
  initializedFromParse: boolean;
  createdByUserId: string | null;
  updatedByUserId: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  validationErrors: string[];
  readinessScore: InboundOrderReviewReadinessScore;
  interpretationConfidence: InboundOrderInterpretationConfidence;
};

export type InboundOrderParseAttemptStatus = z.infer<typeof inboundOrderParseAttemptStatusSchema>;
export type InboundOrderParsedDraft = z.infer<typeof inboundOrderParsedDraftSchema>;
export type InboundOrderParseWarning = z.infer<typeof inboundOrderParseWarningSchema>;
export type InboundOrderCandidate = z.infer<typeof inboundOrderCandidateSchema>;
export type InboundOrderEvidenceItem = z.infer<typeof inboundOrderEvidenceItemSchema>;
export type InboundOrderEvidenceReconciliation = z.infer<typeof inboundOrderEvidenceReconciliationSchema>;

export type ManualInboundOrderCreateRequest = z.infer<typeof manualInboundOrderCreateSchema>;
export type InboundOrderStatusUpdateRequest = z.infer<typeof inboundOrderStatusUpdateSchema>;
export type InboundOrderListQuery = z.infer<typeof inboundOrderListQuerySchema>;
export type InboundOrderStatusGroup = z.infer<typeof inboundOrderStatusGroupSchema>;

export type InboundEmailPullDiagnosticsResponse = {
  success: boolean;
  data: {
    organizationId: string;
    generatedAt: string;
    subject: string | null;
    enabledMailboxCount: number;
    mailboxes: Array<{
      id: string;
      provider: string;
      name: string;
      emailAddress: string;
      enabled: boolean;
      isDefault: boolean;
      lastPulledAt: string | null;
      lastPullStatus: string | null;
      lastPullError: string | null;
      latestPullSummary: unknown | null;
    }>;
      latestPullSummary: unknown | null;
      recentFailedMessageDiagnostics: Array<Record<string, unknown>>;
      recentPullMessageDiagnostics: Array<Record<string, unknown>>;
      recentIgnoredMessageDiagnostics: Array<Record<string, unknown>>;
    recentCreatedInboundRecords: Array<Record<string, unknown>>;
    recentInboundFiles: Array<Record<string, unknown>>;
    recentGmailListedMessages: Array<Record<string, unknown>>;
    recentGmailProcessedMessages?: Array<Record<string, unknown>>;
    recentGmailSkippedMessages?: Array<Record<string, unknown>>;
    recentGmailIgnoredMessages?: Array<Record<string, unknown>>;
    recentGmailFailedMessages?: Array<Record<string, unknown>>;
    ignoreRuleCount: number;
    ruleConflicts?: Array<Record<string, unknown>>;
    activeIgnoreRules: Array<{
      id: string;
      ruleType: InboundEmailIgnoreRuleTypeValue;
      ruleValuePreview: string;
      enabled: boolean;
      matchCount: number;
      lastMatchedAt: string | null;
      notes: string | null;
    }>;
    subjectSearch: {
      provided: boolean;
      found: boolean;
      matchingRecords: Array<Record<string, unknown>>;
        matchingFiles: Array<Record<string, unknown>>;
        matchingIgnoreRules: Array<Record<string, unknown>>;
        matchingGmailListedMessages: Array<Record<string, unknown>>;
        matchingProcessedMessages?: Array<Record<string, unknown>>;
        matchingSkippedMessages?: Array<Record<string, unknown>>;
        matchingIgnoredMessages?: Array<Record<string, unknown>>;
        matchingFailedMessages?: Array<Record<string, unknown>>;
        notReturnedByGmailListQuery: boolean;
        gmailListMessage: string | null;
        gmailPayloadDiagnostics?: Array<Record<string, unknown>>;
        duplicateDetection: {
        durableSkippedMessageLogsStored: boolean;
        possibleDuplicateRecords: Array<Record<string, unknown>>;
      };
    };
    storageNotes: {
      latestPullSummaryStored: boolean;
      perMessageFailureDiagnosticsStored: boolean;
      ignoredMessageDiagnosticsStored: boolean;
      duplicateSkipDiagnosticsStored: boolean;
    };
  };
  message?: string;
};

export type InboundOrderConvertToOrderResponse = {
  success: boolean;
  data: {
    orderId: string;
    orderNumber: string;
    inboundOrderId: string;
    convertedAt: string;
    alreadyConverted?: boolean;
    order?: unknown;
    inbound?: InboundOrderDetail;
  };
  errors?: string[];
  message?: string;
};

export type InboundOrderProductOptionsResponse = {
  success: boolean;
  data: {
    productId: string;
    productName: string | null;
    requiresEnteredDimensions: boolean;
    fixedDimensions: { widthIn: number; heightIn: number; unit: "in"; label?: string; source?: string; confidence?: number } | null;
    activeTreeVersionId: string | null;
    treeJson: OptionTreeV2 | null;
    requiredOptions: InboundPbv2RequiredOption[];
    suggestedSelections: LineItemOptionSelectionsV2;
    suggestions: InboundPbv2OptionSuggestion[];
  };
  message?: string;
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

export type InboundProductSearchResponse = {
  success: boolean;
  data: InboundProductSearchResult[];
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

export type InboundSenderTrustStatus =
  | "trusted_sender"
  | "trusted_domain"
  | "trusted_contact"
  | "trusted_customer_domain"
  | "ignored"
  | "untrusted"
  | "unknown";

export type InboundAttachmentDownloadPolicy =
  | "auto_download_allowed"
  | "pending_trust"
  | "blocked_file_type_only"
  | "no_attachments";

export type InboundSenderTrustSummary = {
  senderTrustStatus: InboundSenderTrustStatus;
  matchedTrustRuleId: string | null;
  trustRuleType: InboundEmailTrustRuleTypeValue | null;
  trustReason: string | null;
  canAutoDownloadAttachments: boolean;
  attachmentDownloadPolicy: InboundAttachmentDownloadPolicy;
};

export type InboundOrderRecordWithTrust = InboundOrderRecord & InboundSenderTrustSummary & {
  accountabilityBucket?: import("./inboundAccountability").InboundQueueBucket;
  pendingPurchaseOrders?: import("./inboundAccountability").InboundPendingPurchaseOrder[];
  classifiedPurchaseOrderCount?: number;
  documentOrderCount?: number;
  hasUnresolvedAttachments?: boolean;
  hasNewEvidence?: boolean;
  linkedParentOrderId?: string | null;
  linkedOrderNumber?: string | null;
};

export type InboundEmailIgnoreRuleDto = Omit<InboundEmailIgnoreRule, "createdAt" | "updatedAt" | "lastMatchedAt"> & {
  createdAt: string;
  updatedAt: string;
  lastMatchedAt: string | null;
};

export type InboundEmailIgnoreRuleListResponse = {
  success: true;
  data: {
    rules: InboundEmailIgnoreRuleDto[];
  };
};

export type InboundEmailIgnoreRuleMutationResponse = {
  success: true;
  data: InboundEmailIgnoreRuleDto;
};

export type InboundEmailTrustRuleDto = Omit<InboundEmailTrustRule, "createdAt" | "updatedAt" | "lastMatchedAt"> & {
  createdAt: string;
  updatedAt: string;
  lastMatchedAt: string | null;
};

export type InboundEmailTrustRuleListResponse = {
  success: true;
  data: {
    rules: InboundEmailTrustRuleDto[];
    canManage?: boolean;
  };
};

export type InboundEmailTrustRuleMutationResponse = {
  success: true;
  data: InboundEmailTrustRuleDto;
};

export type InboundEmailIgnoreRuleCreateRequest = z.infer<typeof inboundEmailIgnoreRuleCreateSchema>;
export type InboundEmailIgnoreRuleUpdateRequest = z.infer<typeof inboundEmailIgnoreRuleUpdateSchema>;
export type InboundEmailIgnoreRuleTypeValue = InboundEmailIgnoreRuleType;
export type InboundEmailTrustRuleCreateRequest = z.infer<typeof inboundEmailTrustRuleCreateSchema>;
export type InboundEmailTrustRuleUpdateRequest = z.infer<typeof inboundEmailTrustRuleUpdateSchema>;
export type InboundEmailTrustRuleTypeValue = InboundEmailTrustRuleType;
export type InboundAttachmentTrustActionRequest = z.infer<typeof inboundAttachmentTrustActionSchema>;
export type InboundRecordTrustActionRequest = z.infer<typeof inboundRecordTrustActionSchema>;
export type InboundOrderIgnoreActionRequest = z.infer<typeof inboundOrderIgnoreActionSchema>;
export type InboundOrderBulkActionRequest = z.infer<typeof inboundOrderBulkActionSchema>;
export type InboundOrderCombineRequest = z.infer<typeof inboundOrderCombineSchema>;
export type InboundOrderAttachToOrderRequest = z.infer<typeof inboundOrderAttachToOrderSchema>;

export type InboundMatchedCustomerSummary = {
  id: string;
  companyName: string;
  email: string | null;
  phone: string | null;
  status: string | null;
};

export type InboundMatchedContactSummary = {
  id: string;
  customerId: string | null;
  name: string;
  email: string | null;
  phone: string | null;
  mobile: string | null;
};

export type InboundLinkedQuoteSummary = {
  id: string;
  quoteNumber: number | null;
  reference: string;
  status: string;
  createdAt: Date;
  updatedAt: Date;
  customerId: string | null;
  contactId: string | null;
  customerName: string | null;
};

export type InboundQuoteActivityProjection = {
  syncStatus: "quote_missing" | "quote_exists" | "quote_deleted_or_inaccessible" | "quote_status_changed";
  lastQuoteUpdatedAt: Date | null;
  currentQuoteStatus: string | null;
  originalQuoteStatus: string | null;
  divergedFromReviewSnapshot: boolean;
  divergenceReasons: string[];
  lastSyncEventAt: Date | null;
};

export type InboundPurchaseOrderReview = {
  id: string;
  sourceFileId: string;
  filename: string | null;
  purpose: "order" | "revision";
  orderId: string | null;
  orderNumber: string | null;
};

export type InboundOrderDetail = {
  record: InboundOrderRecordWithTrust;
  purchaseOrderReviews?: InboundPurchaseOrderReview[];
  source: InboundOrderSource | null;
  lineItems: InboundOrderLineItem[];
  files: InboundOrderFile[];
  warnings: InboundOrderWarning[];
  decisionFlags: InboundOrderDecisionFlag[];
  events: InboundOrderEvent[];
  reviewSnapshots: InboundOrderReviewSnapshot[];
  latestReviewSnapshot: InboundOrderReviewSnapshot | null;
  linkedOrder?: { id: string; orderNumber: string; prepressLineItemId: string | null } | null;
  linkedQuote: InboundLinkedQuoteSummary | null;
  quoteActivity: InboundQuoteActivityProjection;
  matchedCustomer: InboundMatchedCustomerSummary | null;
  matchedContact: InboundMatchedContactSummary | null;
};

export type InboundOrdersListResponse = {
  success: true;
  data: InboundOrderRecordWithTrust[];
  summary: InboundOrderQueueSummary;
  pagination: {
    limit: number;
    offset: number;
  };
};

export type InboundOrderDetailResponse = {
  success: true;
  data: InboundOrderDetail;
};

export type ManualInboundOrderCreateResponse = {
  success: true;
  data: {
    record: InboundOrderRecord;
    event: InboundOrderEvent;
  };
};

export type InboundOrderStatusUpdateResponse = InboundOrderDetailResponse;

export type InboundOrderParseAttemptDto = Omit<InboundOrderParseAttempt, "createdAt"> & {
  createdAt: string;
};

export type InboundOrderDraftPreviewResponse = {
  success: true;
  data: {
    draft: InboundOrderParsedDraft | null;
    latestAttempt: InboundOrderParseAttemptDto | null;
  };
};

export type InboundOrderParseResponse = {
  success: true;
  data: {
    draft: InboundOrderParsedDraft | null;
    latestAttempt: InboundOrderParseAttemptDto;
    record: InboundOrderRecord;
    reviewDraft?: InboundOrderReviewDraftDto | null;
  };
};

export type InboundOrderParseAttemptsResponse = {
  success: true;
  data: InboundOrderParseAttemptDto[];
};

export type InboundOrderReviewDraftResponse = {
  success: true;
  data: InboundOrderReviewDraftDto;
};

export function normalizeInboundOrderStatusForStorage(
  status: InboundOrderStatusUpdateRequest["status"],
): InboundOrderRecordStatus {
  if (status === "waiting") return "waiting_on_customer";
  if (status === "converted") return "submitted";
  if (status === "rejected") return "terminal";
  if (status === "ignored") return "ignored";
  return status;
}

export function getManualInboundEvidence(record: Pick<InboundOrderRecord, "rawPayloadJson" | "normalizedPayloadJson" | "externalReference">) {
  const raw = record.rawPayloadJson ?? {};
  const normalized = record.normalizedPayloadJson ?? {};
  return {
    reference: stringFromPath(raw, "reference") ?? record.externalReference ?? null,
    senderName: stringFromPath(raw, "sender.name") ?? stringFromPath(normalized, "sender.name") ?? null,
    senderEmail: stringFromPath(raw, "sender.email") ?? stringFromPath(normalized, "sender.email") ?? null,
    subject: stringFromPath(raw, "subject") ?? stringFromPath(normalized, "subject") ?? null,
    bodyText: stringFromPath(raw, "bodyText") ?? stringFromPath(normalized, "bodyText") ?? null,
    notes: stringFromPath(raw, "notes") ?? stringFromPath(normalized, "notes") ?? null,
  };
}

function stringFromPath(source: unknown, path: string): string | null {
  const value = path.split(".").reduce<unknown>((current, key) => {
    if (!current || typeof current !== "object" || Array.isArray(current)) return undefined;
    return (current as Record<string, unknown>)[key];
  }, source);
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

export type InboundOrderRecordDto = InboundOrderRecord & {
  receivedAt: string;
  submittedAt: string | null;
  createdAt: string;
  updatedAt: string;
  rejectedAt: string | null;
};

export type InboundOrderSourceTypeValue = InboundOrderSourceType;
