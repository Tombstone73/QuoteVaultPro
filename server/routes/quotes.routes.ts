import { OrderDeadlineValidationError } from "../services/orderDeadlineService";
import { orderDeadlineStateSchema } from "@shared/orderDeadline";
import { prepareLineCreateRequest, readLineCreateResult, runLineCreateRequest } from "../services/lineCreateRequests";
import { QuotesRepository } from "../storage/quotes.repo";
import { countPendingApprovalQuotes } from "../services/approvalBadgeCount";
import { canListPendingApprovals } from "../storage/quoteSearch";
import { defineStaffRead, defineStaffProtected, staffActorFromRequest, staffOperationsFor, StaffOperationError, type StaffOperationTransaction } from "../operations";
import { boundedStaffDocument } from '../operations/boundedStaffDocument';
import { buildOrderCreationFingerprint } from './helpers/orderCreationIdempotency.helpers';
import { createHash } from 'node:crypto';
import { isQuoteLocked } from '@shared/quoteWorkflow';
import { quoteListOperation, quoteListQuery, adminQuotes, adminQuoteCsv, quoteCsv, quotePdf, projectQuoteRow, internalQuoteRole, quoteTarget } from "../operations/quotes";
import { quoteDecision, quoteWorkflowRead } from "../operations/quoteWorkflow";
import { quoteDraftOperations } from "../operations/quoteDrafts";
import { quoteConfiguration, quoteEditorState } from '../operations/quoteChoices';
/**
 * quotes.routes.ts
 *
 * Quote domain routes extracted from server/routes.ts.
 *
 * Routes:
 *   POST   /api/quotes/calculate
 *   POST   /api/quotes
 *   GET    /api/quotes/pending-approvals
 *   GET    /api/quotes
 *   GET    /api/quotes/export.csv
 *   GET    /api/quotes/:id/pdf
 *   GET    /api/quotes/:id
 *   PATCH  /api/quotes/:id
 *   DELETE /api/quotes/:id
 *   GET    /api/quotes/:id/list-note
 *   PUT    /api/quotes/:id/list-note
 *   POST   /api/quotes/:id/transition
 *   GET    /api/quotes/:id/workflow
 *   POST   /api/quotes/:id/request-changes
 *   POST   /api/quotes/:id/approve
 *   POST   /api/quotes/:id/reject
 *   POST   /api/quotes/:id/duplicate
 *   POST   /api/quotes/:id/revise
 *   POST   /api/quotes/:id/line-items
 *   POST   /api/line-items/temp
 *   PATCH  /api/quotes/:id/line-items/:lineItemId
 *   DELETE /api/quotes/:id/line-items/:lineItemId
 *   GET    /api/admin/quotes
 *   GET    /api/admin/quotes/export
 *
 * Placement: server/routes/quotes.routes.ts
 * Registered by: server/routes.ts via registerQuoteRoutes
 */

import type { Express } from "express";
import { db } from "../db";
import {
  customers,
  quotes,
  organizations,
  customerContacts,
  customerContactLinks,
  quoteLineItems,
  products,
  pbv2TreeVersions,
  auditLogs,
  quoteListNotes,
} from "@shared/schema";
import { resolvePbv2RuntimeDimensions } from "@shared/pbv2/fixedDimensions";
import { dimensionsForProductPricing } from "@shared/productMeasurementMode";
import { getProductWorkflowDefaults } from "@shared/productWorkflowIntent";
import { buildProofApprovalManualOverrideAuditEvent } from "@shared/proofApprovalLock";
import { eq, desc, and, inArray, ne, sql } from "drizzle-orm";
import { storage } from "../storage";
import { persistQuoteLineOrder } from "../storage/quoteLineOrder.repo";
import { inboundOrdersRepository } from "../storage/inboundOrders.repo";
import { getRequestOrganizationId } from "../tenantContext";
import { calculateQuoteOrderTotals, getOrganizationTaxSettings, type LineItemInput } from "../quoteOrderPricing";
import {
  isValidTransition,
  getTransitionBlockReason,
  workflowStateToDb,
  DB_TO_WORKFLOW,
  type QuoteStatusDB,
  transitionRequestSchema,
} from "@shared/quoteWorkflow";
import {
  getQuoteWorkflowState,
  assertQuoteEditable,
  assertValidTransition,
  getOrgPreferences,
  cloneQuoteToDraft,
} from "./helpers/quoteWorkflow.helpers";
import { calculateQuoteAggregateTotals } from "./helpers/quoteTotals.helpers";
import { z } from "zod";
import { fromZodError } from "zod-validation-error";
import { ensureCustomerForUser } from "../db/syncUsersToCustomers";
import {
  normalizeQuoteCreateLineItem,
  QuoteCreateLineItemValidationError,
} from "../lib/quoteCreateLineItemNormalizer";
import {
  enrichLineItemWithEffectivePricing,
  buildQuoteLineItemPriceOverridePersistencePatch,
  coerceLineItemOverrideAt,
  haveLineItemPricingDriversChanged,
  LineItemPriceOverrideValidationError,
} from "../lib/lineItemPricingPersistence";
import { generateQuotePdfBytes, QuotePdfEligibilityError } from "../lib/quotePdf";
import { getQuotePdfArtworkThumbnails } from "../services/quotePdfArtwork";
import { skipsRequiredPrintOptionValidation } from "@shared/productPricingValidation";
import { normalizeRole } from "@shared/roleAccess";
import { parentBundlePricingUpdate } from "../services/lineItemBundles";
import { assertValidParentLink } from "../services/lineItemParentLinking";
import { canonicalQuoteOperations, CanonicalQuoteOperationError } from "../services/quotes/canonicalQuoteOperations";
import { snapshotCustomerData } from "../services/quotes/quoteCustomerSnapshot";
import { normalizeDeadlineFields } from "../services/orderDeadlineService";

function getUserId(user: any): string | undefined {
  return user?.claims?.sub || user?.id;
}

const TITAN_GRAPHICS_ORGANIZATION_ID = "org_titan_001";

function savedQuotesVisibleInPortalByDefault(settings: unknown, organizationId: string): boolean {
  const preferences = (settings as any)?.preferences;
  const configured = preferences?.quotes?.savedQuotesVisibleInPortalByDefault;
  if (typeof configured === "boolean") return configured;
  return organizationId === TITAN_GRAPHICS_ORGANIZATION_ID;
}

function getAuditUserName(user: any): string | null {
  return `${user?.firstName || ""} ${user?.lastName || ""}`.trim() || user?.email || null;
}

async function createProofApprovalManualOverrideAuditLog(args: {
  organizationId: string;
  userId: string | null | undefined;
  userName: string | null | undefined;
  entityType: "quote_line_item" | "order_line_item";
  entityId: string;
  entityName?: string | null;
  executor?: Pick<typeof db, "insert">;
}) {
  const auditEvent = buildProofApprovalManualOverrideAuditEvent({
    entityType: args.entityType,
    entityId: args.entityId,
    entityName: args.entityName,
  });
  await (args.executor ?? db).insert(auditLogs).values({
    organizationId: args.organizationId,
    userId: args.userId ?? null,
    userName: args.userName ?? null,
    ...auditEvent,
  });
}

function hasExplicitPriceOverrideMetadata(value: any): boolean {
  const override = value?.priceOverride;
  const overrideRecord = override && typeof override === "object" && !Array.isArray(override) ? override : null;
  const mode = overrideRecord?.mode ?? overrideRecord?.priceOverrideMode ?? value?.priceOverrideMode;
  const hasMode = typeof mode === "string" && mode.trim().length > 0;
  const hasValue =
    overrideRecord?.valueCents !== undefined ||
    overrideRecord?.priceOverrideValueCents !== undefined ||
    overrideRecord?.value !== undefined ||
    value?.priceOverrideValueCents !== undefined ||
    value?.priceOverrideValuePercent !== undefined;

  return hasMode && hasValue;
}

function hasQuoteLineItemOverridePatch(value: any): boolean {
  return (
    value?.priceOverride !== undefined ||
    value?.priceOverrideMode !== undefined ||
    value?.priceOverrideValueCents !== undefined ||
    value?.priceOverrideValuePercent !== undefined ||
    value?.overridePriceCents !== undefined
  );
}

export class QuoteEditorSaveError extends Error {
  constructor(readonly code: "QUOTE_LINE_STALE" | "QUOTE_LINE_DUPLICATE" | "QUOTE_LINE_REQUIRED" | "QUOTE_LINE_PRODUCT_NOT_FOUND" | "QUOTE_LINE_DIMENSIONS_INVALID", message: string, readonly statusCode: number) {
    super(message);
  }
}

async function refreshQuoteAggregateTotals(organizationId: string, quoteId: string, executor: Pick<typeof db, "select" | "update"> = db) {
  const [quoteRow] = await executor
    .select({
      discountAmount: quotes.discountAmount,
      taxRate: quotes.taxRate,
      shippingCents: quotes.shippingCents,
      subtotal: quotes.subtotal,
      taxableSubtotal: quotes.taxableSubtotal,
      taxAmount: quotes.taxAmount,
      totalPrice: quotes.totalPrice,
    })
    .from(quotes)
    .where(and(eq(quotes.id, quoteId), eq(quotes.organizationId, organizationId)))
    .limit(1);

  if (!quoteRow) return null;

  const lineRows = await executor
    .select({
      status: quoteLineItems.status,
      linePrice: quoteLineItems.linePrice,
      isTaxableSnapshot: quoteLineItems.isTaxableSnapshot,
      quantity: quoteLineItems.quantity,
      specsJson: quoteLineItems.specsJson,
      pbv2SnapshotJson: quoteLineItems.pbv2SnapshotJson,
      overridePriceCents: quoteLineItems.overridePriceCents,
      parentLineItemId: quoteLineItems.parentLineItemId,
      lineItemRole: quoteLineItems.lineItemRole,
    })
    .from(quoteLineItems)
    .where(eq(quoteLineItems.quoteId, quoteId));

  const totals = calculateQuoteAggregateTotals({
    lineItems: lineRows,
    discountAmount: quoteRow.discountAmount,
    taxRate: quoteRow.taxRate,
    shippingCents: quoteRow.shippingCents,
  });

  const nextTotals = {
    subtotal: totals.subtotal.toFixed(2),
    taxableSubtotal: totals.taxableSubtotal.toFixed(2),
    taxAmount: totals.taxAmount.toFixed(2),
    totalPrice: totals.totalPrice.toFixed(2),
  };
  const hasSameAmount = (current: string | null, next: string) =>
    current !== null && Number.isFinite(Number(current)) && Number(current).toFixed(2) === next;
  if (
    hasSameAmount(quoteRow.subtotal, nextTotals.subtotal) &&
    hasSameAmount(quoteRow.taxableSubtotal, nextTotals.taxableSubtotal) &&
    hasSameAmount(quoteRow.taxAmount, nextTotals.taxAmount) &&
    hasSameAmount(quoteRow.totalPrice, nextTotals.totalPrice)
  ) {
    return {
      subtotal: quoteRow.subtotal,
      taxableSubtotal: quoteRow.taxableSubtotal,
      taxAmount: quoteRow.taxAmount,
      totalPrice: quoteRow.totalPrice,
    };
  }

  const [updated] = await executor
    .update(quotes)
    .set(nextTotals)
    .where(and(eq(quotes.id, quoteId), eq(quotes.organizationId, organizationId)))
    .returning({
      subtotal: quotes.subtotal,
      taxableSubtotal: quotes.taxableSubtotal,
      taxAmount: quotes.taxAmount,
      totalPrice: quotes.totalPrice,
    });

  return updated ?? null;
}

/** The same persistence projection is used by editor review and native save. */
export function quoteBundleParentPersistencePatch(parent: Parameters<typeof parentBundlePricingUpdate>[0], children: Parameters<typeof parentBundlePricingUpdate>[1]) {
  const pricing = parentBundlePricingUpdate(parent, children);
  return {
    childCalculatedTotalCents: pricing.childCalculatedTotalCents,
    linePrice: pricing.totalPrice.toFixed(2),
    formulaLinePrice: pricing.totalPrice.toFixed(2),
    priceBreakdown: { basePrice: pricing.totalPrice, optionsPrice: 0, total: pricing.totalPrice, formula: "bundle" },
  };
}

async function recalculateQuoteBundleParent(parentLineItemId: string, executor: Pick<typeof db, "select" | "update"> = db) {
  const [parent] = await executor.select().from(quoteLineItems).where(eq(quoteLineItems.id, parentLineItemId)).limit(1);
  if (!parent || parent.lineItemRole !== "parent") return null;
  const children = await executor.select().from(quoteLineItems).where(eq(quoteLineItems.parentLineItemId, parent.id));
  const [updated] = await executor.update(quoteLineItems).set(quoteBundleParentPersistencePatch(parent, children)).where(eq(quoteLineItems.id, parent.id)).returning();
  return updated ?? null;
}

async function repriceQuotePbv2LineItems(organizationId: string, quoteId: string) {
  const lineRows = await db
    .select()
    .from(quoteLineItems)
    .where(eq(quoteLineItems.quoteId, quoteId));

  const { priceLineItem } = await import("../services/pricing/PricingService");

  for (const line of lineRows) {
    if (line.status === "canceled") continue;
    if (!line.productId) continue;
    if (!line.pbv2TreeVersionId && !(line.pbv2SnapshotJson as any)?.pricingSystem) continue;

    const product = await storage.getProductById(organizationId, line.productId);
    if (!product) throw new Error(`Cannot reprice PBV2 quote line item ${line.id}: product no longer exists`);
    const { widthIn: width, heightIn: height } = dimensionsForProductPricing(product, line.width, line.height);
    const quantity = Number(line.quantity);
    if (!Number.isFinite(width) || width <= 0 || !Number.isFinite(height) || height <= 0 || !Number.isFinite(quantity) || quantity <= 0) {
      throw new Error(`Cannot reprice PBV2 quote line item ${line.id}: missing width, height, or quantity`);
    }

    const optionSelectionsJson = (line.optionSelectionsJson ?? {}) as any;
    const pricingResult = await priceLineItem({
      organizationId,
      productId: line.productId,
      quantity,
      widthIn: width,
      heightIn: height,
      pbv2ExplicitSelections: optionSelectionsJson.selected || {},
      pbv2TreeVersionIdOverride: undefined,
    });

    const baseLinePrice = pricingResult.lineTotalCents / 100;
    const basePriceBreakdown = {
      basePrice: pricingResult.breakdown.baseCents / 100,
      optionsPrice: pricingResult.breakdown.optionsCents / 100,
      total: baseLinePrice,
      formula: "",
      nestingDetails: pricingResult.breakdown.nestingDetails ?? null,
      pricingMethod: pricingResult.breakdown.pricingMethod,
    };
    const effectivePatch = buildQuoteLineItemPriceOverridePersistencePatch({
      existingLineItem: {
        ...line,
        linePrice: baseLinePrice,
        pbv2SnapshotJson: pricingResult.pbv2SnapshotJson,
        priceBreakdown: basePriceBreakdown,
      },
      incomingUpdate: {},
      baseCalculatedTotalCents: pricingResult.lineTotalCents,
    });

    await db
      .update(quoteLineItems)
      .set({
        pbv2TreeVersionId: pricingResult.pbv2TreeVersionId,
        pbv2SnapshotJson: pricingResult.pbv2SnapshotJson,
        selectedOptions: pricingResult.pbv2SnapshotJson.selectedOptions || [],
        pricedAt: new Date(),
        specsJson: effectivePatch.specsJson,
        linePrice: effectivePatch.linePrice.toFixed(2),
        priceBreakdown: {
          ...basePriceBreakdown,
          total: effectivePatch.linePrice,
        } as any,
        formulaLinePrice: effectivePatch.formulaLinePrice?.toFixed(2) ?? null,
        priceOverride: null,
        overridePriceCents: effectivePatch.overridePriceCents,
      })
      .where(eq(quoteLineItems.id, line.id));
  }
}

async function syncInboundCompletionForQuote(args: {
  organizationId: string;
  quoteId: string;
  actorUserId?: string | null;
  quoteStatus: string;
  completionSource: "quote_status" | "quote_staff_approval";
}) {
  if (args.completionSource === "quote_status" && args.quoteStatus === "draft") return;

  await inboundOrdersRepository.markLinkedQuoteCompleted({
    organizationId: args.organizationId,
    quoteId: args.quoteId,
    actorUserId: args.actorUserId ?? null,
    quoteStatus: args.quoteStatus,
    completionSource: args.completionSource,
  });
}

const quoteShipToFields = [
  "shipToCompany", "shipToName", "shipToEmail", "shipToPhone",
  "shipToAddress1", "shipToAddress2", "shipToCity", "shipToState",
  "shipToPostalCode", "shipToCountry",
] as const;

function explicitQuoteShipTo(input: Record<string, unknown>): Record<string, unknown> {
  const fields: Record<string, unknown> = {};
  for (const field of quoteShipToFields) {
    if (input[field] !== undefined) fields[field] = input[field];
  }
  return fields;
}

class QuoteIdentityError extends Error {
  constructor(
    readonly code: "QUOTE_IDENTITY_REQUIRED" | "CUSTOMER_NOT_FOUND" | "CONTACT_NOT_FOUND" | "CONTACT_CUSTOMER_CONFLICT",
    message: string,
    readonly statusCode: number,
  ) {
    super(message);
  }
}

async function validateQuoteIdentity(
  organizationId: string,
  customerId: string | null | undefined,
  contactId: string | null | undefined,
  executor: Pick<typeof db, "select"> = db,
): Promise<void> {
  const normalizedCustomerId = customerId || null;
  const normalizedContactId = contactId || null;
  if (!normalizedCustomerId && !normalizedContactId) {
    throw new QuoteIdentityError("QUOTE_IDENTITY_REQUIRED", "A quote must have a customer, a contact, or both.", 400);
  }

  if (normalizedCustomerId) {
    const [customer] = await executor
      .select({ id: customers.id })
      .from(customers)
      .where(and(eq(customers.id, normalizedCustomerId), eq(customers.organizationId, organizationId)))
      .limit(1);
    if (!customer) {
      throw new QuoteIdentityError("CUSTOMER_NOT_FOUND", "Customer was not found for this organization.", 404);
    }
  }

  let contact: typeof customerContacts.$inferSelect | null = null;
  if (normalizedContactId) {
    const [foundContact] = await executor
      .select()
      .from(customerContacts)
      .where(and(eq(customerContacts.id, normalizedContactId), eq(customerContacts.organizationId, organizationId)))
      .limit(1);
    if (!foundContact) {
      throw new QuoteIdentityError("CONTACT_NOT_FOUND", "Contact was not found for this organization.", 404);
    }
    contact = foundContact;
  }

  if (!normalizedCustomerId || !contact) return;

  const linkRows = await executor
    .select({ customerId: customerContactLinks.customerId })
    .from(customerContactLinks)
    .where(and(
      eq(customerContactLinks.organizationId, organizationId),
      eq(customerContactLinks.contactId, contact.id),
      ne(customerContactLinks.status, "removed"),
    ));
  const associatedCustomerIds = new Set<string>(linkRows.map((row) => row.customerId));
  if (contact.customerId) associatedCustomerIds.add(contact.customerId);
  if (associatedCustomerIds.size > 0 && !associatedCustomerIds.has(normalizedCustomerId)) {
    throw new QuoteIdentityError("CONTACT_CUSTOMER_CONFLICT", "Contact is not linked to the selected customer.", 409);
  }
}

export const quoteEditorHeaderSchema = z.object({
  customerId: z.string().nullable().optional(), contactId: z.string().nullable().optional(),
  customerName: z.string().nullable().optional(), label: z.string().nullable().optional(),
  deadlineJson: orderDeadlineStateSchema.nullable().optional(),
  requestedDueDate: z.string().nullable().optional(), shippingMethod: z.enum(["pickup", "ship", "deliver"]).optional(),
  shippingCents: z.number().int().nonnegative().nullable().optional(),
  shippingInstructions: z.string().nullable().optional(), customerNotes: z.string().nullable().optional(),
  discountAmount: z.number().nonnegative().optional(), taxRate: z.number().min(0).max(1).optional(),
  visibleInCustomerPortal: z.boolean().optional(), tags: z.array(z.string()).optional(),
  shipToCompany: z.string().nullable().optional(), shipToName: z.string().nullable().optional(),
  shipToEmail: z.string().nullable().optional(), shipToPhone: z.string().nullable().optional(),
  shipToAddress1: z.string().nullable().optional(), shipToAddress2: z.string().nullable().optional(),
  shipToCity: z.string().nullable().optional(), shipToState: z.string().nullable().optional(),
  shipToPostalCode: z.string().nullable().optional(), shipToCountry: z.string().nullable().optional(),
}).strip();
export const quoteEditorLineSchema = z.object({
  productId: z.string().min(1), productName: z.string().optional(),
  variantId: z.string().nullable().optional(), variantName: z.string().nullable().optional(),
  productType: z.string().optional(), width: z.coerce.number().nonnegative(),
  height: z.coerce.number().nonnegative(), quantity: z.coerce.number().int().positive(),
  specsJson: z.record(z.unknown()).nullable().optional(), optionSelectionsJson: z.unknown().optional(),
  description: z.string().nullable().optional(), productionNotes: z.string().nullable().optional(),
  status: z.enum(["draft", "active", "canceled"]).optional(),
  requiresDesign: z.boolean().optional(), requiresPrepress: z.boolean().nullable().optional(),
  requiresProofApproval: z.boolean().nullable().optional(), displayOrder: z.number().int().optional(),
  priceOverride: z.unknown().optional(), priceOverrideMode: z.string().nullable().optional(),
  priceOverrideValueCents: z.number().nullable().optional(), priceOverrideValuePercent: z.number().nullable().optional(),
  overridePriceCents: z.number().int().nullable().optional(), overrideReason: z.string().nullable().optional(),
  overrideAt: z.union([z.string(), z.number(), z.null()]).optional(), overrideByUserId: z.string().nullable().optional(),
}).strip();
export const quoteEditorSaveBodySchema = z.object({
  expectedRevision: z.number().int().positive(), header: quoteEditorHeaderSchema,
  lines: z.object({
    create: z.array(z.object({ clientKey: z.string().min(1), data: quoteEditorLineSchema })).default([]),
    update: z.array(z.object({ id: z.string().min(1), data: quoteEditorLineSchema })).default([]),
    delete: z.array(z.string().min(1)).default([]),
  }).strict(),
}).strict();

/** Native customer/destination snapshot semantics, shared with proposal review. */
export async function projectQuoteEditorHeader(organizationId: string, existing: typeof quotes.$inferSelect, header: z.infer<typeof quoteEditorHeaderSchema>, executor: Pick<typeof db, "select"> = db) {
  const ownerChanged = (header.customerId !== undefined && header.customerId !== existing.customerId) ||
    (header.contactId !== undefined && header.contactId !== existing.contactId);
  const { tags: _tags, ...headerFields } = header;
  if (!ownerChanged) delete headerFields.customerName;
  const nextHeader: Record<string, unknown> = {};
  if (ownerChanged && (header.customerId ?? existing.customerId)) {
    Object.assign(nextHeader, await snapshotCustomerData(organizationId, header.customerId ?? existing.customerId!, header.contactId ?? existing.contactId, header.shippingMethod ?? existing.shippingMethod, existing.shippingMode, executor));
    if (quoteShipToFields.some((field) => Boolean(existing[field]))) {
      for (const field of quoteShipToFields) nextHeader[field] = existing[field];
    }
  }
  Object.assign(nextHeader, headerFields, explicitQuoteShipTo(header));
  if (header.deadlineJson !== undefined || header.requestedDueDate !== undefined) {
    Object.assign(nextHeader, await normalizeDeadlineFields(organizationId, header, existing, executor, true));
  }
  return nextHeader;
}

export async function saveQuoteEditor(input: { organizationId: string; actorUserId: string; quoteId: string; transaction?: Parameters<Parameters<typeof db.transaction>[0]>[0]; body: z.infer<typeof quoteEditorSaveBodySchema>; onSaved?: (tx: Parameters<Parameters<typeof db.transaction>[0]>[0], result: { quote: typeof quotes.$inferSelect; created: Array<{ clientKey: string; id: string }>; changed: boolean }) => Promise<void> }) {
  const { organizationId, actorUserId, quoteId } = input;
  const { header, lines, expectedRevision } = input.body;
  return await canonicalQuoteOperations.runEditableTransaction({
    organizationId, actorUserId, quoteId, expectedRevision, transaction: input.transaction,
    auditDescription: "Saved Quote header and line changes.",
    apply: async (tx, existing) => {
      const repo = new QuotesRepository(tx);
      const currentLines = await tx.select().from(quoteLineItems).where(eq(quoteLineItems.quoteId, quoteId));
      const byId = new Map(currentLines.map((line) => [line.id, line]));
      const touchedIds = [...lines.delete, ...lines.update.map((line) => line.id)];
      if (new Set(touchedIds).size !== touchedIds.length || touchedIds.some((id) => !byId.has(id))) {
        throw new QuoteEditorSaveError("QUOTE_LINE_STALE", "A line item changed or does not belong to this Quote. Reload before saving.", 409);
      }
      if (new Set(lines.create.map((line) => line.clientKey)).size !== lines.create.length) {
        throw new QuoteEditorSaveError("QUOTE_LINE_DUPLICATE", "Duplicate new line identities are not allowed.", 400);
      }
      if (currentLines.length - lines.delete.length + lines.create.length < 1) {
        throw new QuoteEditorSaveError("QUOTE_LINE_REQUIRED", "At least one line item is required to save a Quote.", 400);
      }
      const ownerChanged = (header.customerId !== undefined && header.customerId !== existing.customerId) ||
        (header.contactId !== undefined && header.contactId !== existing.contactId);
      if (ownerChanged) await validateQuoteIdentity(organizationId, header.customerId ?? existing.customerId, header.contactId ?? existing.contactId, tx);
      const { tags } = header;
      const nextHeader = await projectQuoteEditorHeader(organizationId, existing, header, tx);
      const changes: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(nextHeader)) {
        if (value === undefined) continue;
        const before = existing[key as keyof typeof existing];
        const comparable = (item: unknown) => key === "requestedDueDate" && item
          ? new Date(String(item)).toISOString().slice(0, 10)
          : ["discountAmount", "taxRate", "shippingCents"].includes(key) && item !== null
            ? Number(item) : item;
        if (JSON.stringify(comparable(before)) !== JSON.stringify(comparable(value))) changes[key] = value;
      }
      let changed = Object.keys(changes).length > 0;
      if (changed) await repo.updateQuote(organizationId, quoteId, changes as Parameters<typeof repo.updateQuote>[2]);
      const affectedBundleParents = new Set(touchedIds.map((id) => byId.get(id)?.parentLineItemId).filter((id): id is string => Boolean(id)));
      for (const id of lines.delete) {
        await repo.deleteLineItem(id);
        changed = true;
      }
      const { priceLineItem } = await import("../services/pricing/PricingService");
      const created: Array<{ clientKey: string; id: string }> = [];
      for (const item of lines.update) {
        const previous = byId.get(item.id)!;
        const incoming = item.data;
        const pricingChanged = haveLineItemPricingDriversChanged({ existingLineItem: previous, incomingUpdate: incoming, pbv2ExplicitSelections: (incoming.optionSelectionsJson as any)?.selected });
        const update: Record<string, unknown> = {
          productId: incoming.productId, productName: incoming.productName,
          variantId: incoming.variantId, variantName: incoming.variantName,
          productType: incoming.productType, width: incoming.width, height: incoming.height,
          quantity: incoming.quantity, optionSelectionsJson: incoming.optionSelectionsJson,
          specsJson: incoming.specsJson,
          description: incoming.description, productionNotes: incoming.productionNotes,
          status: incoming.status, requiresDesign: incoming.requiresDesign,
          requiresPrepress: incoming.requiresPrepress, requiresProofApproval: incoming.requiresProofApproval,
          overrideReason: incoming.overrideReason, displayOrder: incoming.displayOrder,
        };
        if (pricingChanged) {
          const product = await storage.getProductById(organizationId, incoming.productId);
          if (!product) throw new QuoteEditorSaveError("QUOTE_LINE_PRODUCT_NOT_FOUND", "Line product was not found for this organization.", 404);
          const dimensions = dimensionsForProductPricing(product, incoming.width, incoming.height);
          if (dimensions.widthIn <= 0 || dimensions.heightIn <= 0) throw new QuoteEditorSaveError("QUOTE_LINE_DIMENSIONS_INVALID", "Line dimensions must be positive.", 400);
          const priced = await priceLineItem({ organizationId, productId: incoming.productId, quantity: incoming.quantity, widthIn: dimensions.widthIn, heightIn: dimensions.heightIn, pbv2ExplicitSelections: (incoming.optionSelectionsJson as any)?.selected || {}, pbv2TreeVersionIdOverride: undefined });
          Object.assign(update, { pbv2TreeVersionId: priced.pbv2TreeVersionId, pbv2SnapshotJson: priced.pbv2SnapshotJson, pricedAt: new Date(), selectedOptions: priced.pbv2SnapshotJson.selectedOptions || [], isTaxableSnapshot: product.isTaxable ?? true, linePrice: priced.lineTotalCents / 100, priceBreakdown: { basePrice: priced.breakdown.baseCents / 100, optionsPrice: priced.breakdown.optionsCents / 100, total: priced.lineTotalCents / 100, formula: "", nestingDetails: priced.breakdown.nestingDetails ?? null, pricingMethod: priced.breakdown.pricingMethod }, formulaLinePrice: null, overridePriceCents: null, overrideAt: null, overrideByUserId: null });
        }
        const clearsOverride = incoming.priceOverride === null || incoming.priceOverrideMode === null || incoming.overridePriceCents === null;
        const explicitOverride = hasExplicitPriceOverrideMetadata(incoming);
        if (hasQuoteLineItemOverridePatch(incoming) && !clearsOverride && !explicitOverride) {
          throw new LineItemPriceOverrideValidationError("Invalid price override payload");
        }
        if (clearsOverride || explicitOverride) {
          const baseLine = { ...previous, ...update };
          const overridePatch = buildQuoteLineItemPriceOverridePersistencePatch({
            existingLineItem: baseLine,
            incomingUpdate: incoming,
            baseCalculatedTotalCents: pricingChanged ? Math.round(Number(update.linePrice) * 100) : null,
          });
          Object.assign(update, {
            specsJson: overridePatch.specsJson, linePrice: overridePatch.linePrice,
            formulaLinePrice: overridePatch.formulaLinePrice, overridePriceCents: overridePatch.overridePriceCents,
            priceBreakdown: { ...overridePatch.priceBreakdown, total: overridePatch.linePrice },
            overrideAt: explicitOverride ? coerceLineItemOverrideAt(incoming.overrideAt) ?? new Date() : null,
            overrideByUserId: explicitOverride ? incoming.overrideByUserId ?? actorUserId : null,
          });
        }
        await repo.updateLineItem(item.id, Object.fromEntries(Object.entries(update).filter(([, value]) => value !== undefined)) as Parameters<typeof repo.updateLineItem>[1]);
        changed = true;
      }
      for (const item of lines.create) {
        const incoming = item.data;
        const product = await storage.getProductById(organizationId, incoming.productId);
        if (!product) throw new QuoteEditorSaveError("QUOTE_LINE_PRODUCT_NOT_FOUND", "Line product was not found for this organization.", 404);
        const dimensions = dimensionsForProductPricing(product, incoming.width, incoming.height);
        if (dimensions.widthIn <= 0 || dimensions.heightIn <= 0) throw new QuoteEditorSaveError("QUOTE_LINE_DIMENSIONS_INVALID", "Line dimensions must be positive.", 400);
        const priced = await priceLineItem({ organizationId, productId: incoming.productId, quantity: incoming.quantity, widthIn: dimensions.widthIn, heightIn: dimensions.heightIn, pbv2ExplicitSelections: (incoming.optionSelectionsJson as any)?.selected || {}, pbv2TreeVersionIdOverride: undefined });
        const clearsOverride = incoming.priceOverride === null || incoming.priceOverrideMode === null || incoming.overridePriceCents === null;
        const explicitOverride = hasExplicitPriceOverrideMetadata(incoming);
        if (hasQuoteLineItemOverridePatch(incoming) && !clearsOverride && !explicitOverride) {
          throw new LineItemPriceOverrideValidationError("Invalid price override payload");
        }
        const baseBreakdown = { basePrice: priced.breakdown.baseCents / 100, optionsPrice: priced.breakdown.optionsCents / 100, total: priced.lineTotalCents / 100, formula: "" };
        const overridePatch = explicitOverride
          ? buildQuoteLineItemPriceOverridePersistencePatch({
              existingLineItem: { linePrice: priced.lineTotalCents / 100, priceBreakdown: baseBreakdown, specsJson: incoming.specsJson ?? {}, quantity: incoming.quantity, pbv2SnapshotJson: priced.pbv2SnapshotJson },
              incomingUpdate: incoming,
              baseCalculatedTotalCents: priced.lineTotalCents,
            })
          : null;
        const selectedOptions = Array.isArray(priced.pbv2SnapshotJson.selectedOptions) ? priced.pbv2SnapshotJson.selectedOptions : [];
          const createdLine = await repo.addLineItem(quoteId, { productId: incoming.productId, productName: incoming.productName || product.name, variantId: incoming.variantId ?? null, variantName: incoming.variantName ?? null, productType: incoming.productType || "wide_roll", width: incoming.width, height: incoming.height, quantity: incoming.quantity, specsJson: (overridePatch?.specsJson ?? incoming.specsJson ?? {}) as Parameters<typeof repo.addLineItem>[1]["specsJson"], optionSelectionsJson: (incoming.optionSelectionsJson ?? null) as Parameters<typeof repo.addLineItem>[1]["optionSelectionsJson"], selectedOptions: selectedOptions as Parameters<typeof repo.addLineItem>[1]["selectedOptions"], linePrice: overridePatch?.linePrice ?? priced.lineTotalCents / 100, priceBreakdown: (overridePatch?.priceBreakdown ?? baseBreakdown) as Parameters<typeof repo.addLineItem>[1]["priceBreakdown"], isTaxableSnapshot: product.isTaxable ?? true, overridePriceCents: overridePatch?.overridePriceCents ?? null, overrideReason: incoming.overrideReason ?? null, displayOrder: incoming.displayOrder ?? 0, pbv2TreeVersionId: priced.pbv2TreeVersionId, pbv2SnapshotJson: priced.pbv2SnapshotJson, pricedAt: new Date(), status: incoming.status ?? "active", description: incoming.description ?? null, requiresDesign: incoming.requiresDesign ?? false, requiresPrepress: incoming.requiresPrepress ?? null, requiresProofApproval: incoming.requiresProofApproval ?? null });
        // addLineItem's legacy insert omits productionNotes. Persist this editor
        // field here in the same native transaction, without a second workflow refresh.
        if (incoming.productionNotes !== undefined) await tx.update(quoteLineItems).set({ productionNotes: incoming.productionNotes }).where(and(eq(quoteLineItems.id, createdLine.id), eq(quoteLineItems.quoteId, quoteId)));
        created.push({ clientKey: item.clientKey, id: createdLine.id });
        changed = true;
      }
      for (const parentId of Array.from(affectedBundleParents)) await recalculateQuoteBundleParent(parentId, tx);
      const commercialChanged = changed;
      const normalizedTags = tags ? tags.map((tag) => tag.trim()).filter(Boolean).join(", ") || null : null;
      if (tags !== undefined) {
        const [note] = await tx.select({ listLabel: quoteListNotes.listLabel }).from(quoteListNotes).where(and(eq(quoteListNotes.organizationId, organizationId), eq(quoteListNotes.quoteId, quoteId))).limit(1);
        if ((note?.listLabel ?? null) !== normalizedTags) {
          await tx.insert(quoteListNotes).values({ organizationId, quoteId, listLabel: normalizedTags, updatedByUserId: actorUserId }).onConflictDoUpdate({ target: [quoteListNotes.organizationId, quoteListNotes.quoteId], set: { listLabel: normalizedTags, updatedByUserId: actorUserId, updatedAt: new Date() } });
          if (!commercialChanged) await tx.update(quotes).set({ updatedAt: new Date() }).where(and(eq(quotes.id, quoteId), eq(quotes.organizationId, organizationId)));
          changed = true;
        }
      }
      if (changed) await refreshQuoteAggregateTotals(organizationId, quoteId, tx);
      const persisted = await repo.getQuoteById(organizationId, quoteId);
      if (!persisted) throw new Error("Quote disappeared during save.");
      const value = { quote: persisted, created, changed };
      if (input.onSaved) await input.onSaved(tx, value);
      return { changed, value };
    },
  });
}

export function registerQuoteRoutes(
  app: Express,
  middleware: {
    isAuthenticated: any;
    isAdmin: any;
    tenantContext: any;
  },
): void {
  const { isAuthenticated, isAdmin, tenantContext } = middleware;
  const operations = staffOperationsFor(app);
  const { createPricedQuote, savePricedQuoteEdit } = quoteDraftOperations();
  operations.register(createPricedQuote);
  operations.register(savePricedQuoteEdit);
  operations.register(quoteConfiguration);
  operations.register(quoteEditorState);
  const readChoices = (operation: { id: string }, byQuote = false) => async (req: any, res: import('express').Response) => {
    try { return res.json(await operations.read(operation.id, staffActorFromRequest(req), byQuote ? { quoteId: req.params.id } : req.query)); }
    catch (error) { return res.status(error instanceof StaffOperationError ? error.status : 500).json({ message: 'Failed to load quote choices' }); }
  };
  app.get('/api/quotes/configuration', isAuthenticated, tenantContext, readChoices(quoteConfiguration));
  app.get('/api/quotes/:id/editor', isAuthenticated, tenantContext, readChoices(quoteEditorState, true));

  // ────────────────────────────────────────────────────────────────────────────
  // Quote Pricing / Calculation
  // ────────────────────────────────────────────────────────────────────────────

  app.post("/api/quotes/calculate", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ message: "Missing organization context" });

      // Import PricingService for PBV2-only pricing
      const { priceLineItem } = await import("../services/pricing/PricingService");

      // Extract request fields
      const {
        productId,
        variantId,
        width,
        height,
        quantity,
        optionSelectionsJson, // PBV2 selections
        pbv2TreeVersionIdOverride, // Optional: specific tree version to use
        overridePriceCents, // Optional staff-entered effective total preview
      } = req.body;

      // PBV2_DEBUG: Log calculation entry point
      if (process.env.PBV2_DEBUG === "1") {
        console.log("[PBV2_CALC_ENTRY] " + JSON.stringify({
          productId,
          organizationId,
          hasOptionSelectionsJson: !!optionSelectionsJson,
          selectionKeys: Object.keys(optionSelectionsJson || {})
        }));
      }

      // Validation: required fields
      if (!productId) {
        return res.status(400).json({ message: "productId is required" });
      }
      if (!quantity || quantity <= 0) {
        return res.status(400).json({ message: "quantity must be a positive number" });
      }

      // Parse PBV2 selections from JSON string or use directly
      let pbv2ExplicitSelections: Record<string, any> = {};
      if (optionSelectionsJson) {
        try {
          pbv2ExplicitSelections = typeof optionSelectionsJson === 'string'
            ? JSON.parse(optionSelectionsJson)
            : optionSelectionsJson;
        } catch (parseError) {
          return res.status(400).json({
            message: "Invalid optionSelectionsJson format",
            error: (parseError as Error).message
          });
        }
      }

      // Validate selections structure (must be Record<string, any>)
      if (typeof pbv2ExplicitSelections !== 'object' || Array.isArray(pbv2ExplicitSelections)) {
        return res.status(400).json({
          message: "optionSelectionsJson must be an object mapping optionId -> selection"
        });
      }

      // Load product to validate PBV2-ready
      const [product] = await db
        .select({
          id: products.id,
          name: products.name,
          pbv2ActiveTreeVersionId: products.pbv2ActiveTreeVersionId,
          measurementMode: products.measurementMode,
          pricingProfileKey: products.pricingProfileKey,
        })
        .from(products)
        .where(
          and(
            eq(products.id, productId),
            eq(products.organizationId, organizationId)
          )
        )
        .limit(1);

      if (!product) {
        return res.status(404).json({ message: "Product not found" });
      }

      // Debug: Log what we actually fetched
      console.log(`[CALCULATE_DEBUG] productId=${productId} pbv2ActiveTreeVersionId=${product.pbv2ActiveTreeVersionId} hasOverride=${!!pbv2TreeVersionIdOverride}`);

      if (!product.pbv2ActiveTreeVersionId && !pbv2TreeVersionIdOverride) {
        console.warn(`[CALCULATE_PBV2_MISSING] productId=${productId} organizationId=${organizationId} - Product loaded but pbv2ActiveTreeVersionId is ${product.pbv2ActiveTreeVersionId}`);
        return res.status(400).json({
          message: "Product does not have PBV2 pricing configured (missing pbv2ActiveTreeVersionId)"
        });
      }

      const treeVersionIdForDimensions = pbv2TreeVersionIdOverride || product.pbv2ActiveTreeVersionId;
      let runtimeWidth = dimensionsForProductPricing(product, width, height).widthIn;
      let runtimeHeight = dimensionsForProductPricing(product, width, height).heightIn;
      if (product.measurementMode !== "quantity_only" && product.pricingProfileKey !== "fee" && treeVersionIdForDimensions) {
        const [treeVersionForDimensions] = await db
          .select({ treeJson: pbv2TreeVersions.treeJson })
          .from(pbv2TreeVersions)
          .where(
            and(
              eq(pbv2TreeVersions.id, treeVersionIdForDimensions),
              eq(pbv2TreeVersions.organizationId, organizationId)
            )
          )
          .limit(1);
        const resolvedDimensions = resolvePbv2RuntimeDimensions({
          treeJson: treeVersionForDimensions?.treeJson,
          widthIn: width,
          heightIn: height,
        });
        runtimeWidth = resolvedDimensions.widthIn;
        runtimeHeight = resolvedDimensions.heightIn;
      }

      if (!Number.isFinite(runtimeWidth) || runtimeWidth <= 0 || !Number.isFinite(runtimeHeight) || runtimeHeight <= 0) {
        return res.status(400).json({ message: "width and height must be positive" });
      }

      // Call unified PricingService with error handling
      let pricingResult;
      try {
        pricingResult = await priceLineItem({
          organizationId,
          productId,
          quantity,
          widthIn: runtimeWidth,
          heightIn: runtimeHeight,
          pbv2ExplicitSelections,
          pbv2TreeVersionIdOverride,
          overridePriceCents: Number.isFinite(Number(overridePriceCents))
            ? Math.max(0, Math.round(Number(overridePriceCents)))
            : undefined,
        });
      } catch (pricingError: any) {
        // Convert PBV2 schema version errors to 400 with friendly message
        if (pricingError.code === 'PBV2_E_SCHEMA_VERSION_MISMATCH') {
          console.warn(`[CALCULATE_PBV2_SCHEMA_MISMATCH] productId=${productId} schemaVersion=${pricingError.schemaVersion}`);
          return res.status(400).json({
            message: "This product's active PBV2 configuration is outdated (schema v" + (pricingError.schemaVersion || 1) + "). Open the product and re-save to upgrade, then activate.",
            code: "PBV2_E_SCHEMA_VERSION_MISMATCH",
            schemaVersion: pricingError.schemaVersion,
            details: pricingError.message,
          });
        }

        // Convert Zod validation errors to 400 with stable error code
        if (pricingError.name === 'ZodError') {
          console.warn(`[CALCULATE_PBV2_VALIDATION_ERROR] productId=${productId} zodErrors=${JSON.stringify(pricingError.issues)}`);
          return res.status(400).json({
            message: "Invalid PBV2 tree or selections format",
            code: "PBV2_E_INVALID_SELECTIONS",
            details: pricingError.issues ? pricingError.issues.map((issue: any) => `${issue.path.join('.')}: ${issue.message}`).join('; ') : pricingError.message,
          });
        }

        // Convert PBV2 missing required selections error to 422 with friendly message
        if (pricingError.code === 'PBV2_PRICING_MATRIX_ERROR') {
          return res.status(422).json({
            message: pricingError.message,
            code: 'PBV2_PRICING_MATRIX_ERROR',
            details: pricingError.details ?? [],
          });
        }

        if (pricingError.code === 'PBV2_FORMULA_ERROR') {
          return res.status(422).json({
            message: pricingError.message,
            code: 'PBV2_FORMULA_ERROR',
            details: pricingError.details ?? [],
            debug: pricingError.debug,
          });
        }

        if (pricingError.code === 'PRODUCT_PRICE_NOT_CONFIGURED') {
          return res.status(422).json({ message: pricingError.message, code: pricingError.code });
        }

        // Re-throw other pricing errors (will be caught by outer handler)
        throw pricingError;
      }

      // Format response. PBV2 pricing is authoritative.
      res.json({
        success: true,
        linePrice: pricingResult.lineTotalCents / 100,
        priceBreakdown: {
          basePriceCents: pricingResult.breakdown.baseCents,
          optionsPriceCents: pricingResult.breakdown.optionsCents,
          lineTotalCents: pricingResult.lineTotalCents,
          basePrice: pricingResult.breakdown.baseCents / 100,
          optionsPrice: pricingResult.breakdown.optionsCents / 100,
          total: pricingResult.lineTotalCents / 100,
          pricingMethod: pricingResult.breakdown.pricingMethod,
        },
        // PBV2 snapshot fields (for storage in quote/order line items)
        pbv2TreeVersionId: pricingResult.pbv2TreeVersionId,
        pbv2SnapshotJson: pricingResult.pbv2SnapshotJson,
        product: {
          id: product.id,
          name: product.name,
          pbv2ActiveTreeVersionId: product.pbv2ActiveTreeVersionId,
        },
        variant: null,
      });
    } catch (error) {
      console.error("Error calculating price:", error);
      console.error("Request body:", JSON.stringify(req.body, null, 2));
      console.error("Stack:", (error as Error).stack);
      res.status(500).json({ message: "Failed to calculate price", error: (error as Error).message });
    }
  });

  // ────────────────────────────────────────────────────────────────────────────
  // Quote Core CRUD / List / Export / Admin / List Note
  // ────────────────────────────────────────────────────────────────────────────

  async function prepareNativeQuoteForm(organizationId: string, userId: string, form: Record<string, any>, userName: string | null, quickCustomer?: string) {
      const {
        hasLineItems,
        hasCustomerId: _hasCustomerId,
        status: _statusFromClient,
        ...quotePayload
      } = form;

      const { customerId, contactId, customerName, source, lineItems } = quotePayload;
      const finalStatus: "draft" = "draft";

      if (!Array.isArray(lineItems) || lineItems.length === 0 || !hasLineItems) {
        throw Object.assign(new StaffOperationError(400, 'At least one line item is required to create a quote.'), { code:'QUOTE_LINE_ITEMS_REQUIRED' });
      }

      if (source !== "customer_quick_quote" && !customerId && !contactId) {
        throw Object.assign(new StaffOperationError(400, 'Customer or contact is required to create a quote.'), {code:'QUOTE_IDENTITY_REQUIRED'});
      }

      // Determine final customerId based on source
      let finalCustomerId = customerId;

      if (source === 'customer_quick_quote') {
        finalCustomerId = quickCustomer;
        if (!finalCustomerId) throw new StaffOperationError(400, 'A linked customer is required.');
      }

      const canonicalIdentity = await canonicalQuoteOperations.normalizeOwnerIdentity({
        organizationId,
        customerId: finalCustomerId ?? null,
        contactId: contactId ?? null,
      });
      finalCustomerId = canonicalIdentity.customerId;
      const finalContactId = canonicalIdentity.contactId;
      await validateQuoteIdentity(organizationId, finalCustomerId ?? null, finalContactId);

      // Load organization for tax settings
      const [org] = await db
        .select()
        .from(organizations)
        .where(eq(organizations.id, organizationId))
        .limit(1);

      if (!org) {
        throw new StaffOperationError(500, 'Organization not found');
      }

      const orgTaxSettings = getOrganizationTaxSettings(org);
      const requestedPortalVisibility =
        typeof quotePayload.visibleInCustomerPortal === "boolean"
          ? quotePayload.visibleInCustomerPortal
          : undefined;
      const visibleInCustomerPortal =
        requestedPortalVisibility ?? savedQuotesVisibleInPortalByDefault(org.settings, organizationId);

      // Load customer for tax calculation (if applicable)
      let customer = null;
      if (finalCustomerId) {
        [customer] = await db
          .select()
          .from(customers)
          .where(and(
            eq(customers.id, finalCustomerId),
            eq(customers.organizationId, organizationId)
          ))
          .limit(1);
      }

      // Load products for each line item to get isTaxable flag
      const rawLineItems = Array.isArray(lineItems) ? lineItems : [];
      const productIds = Array.from(new Set(rawLineItems.map((item: any) => item.productId)));
      const productMap = new Map<string, typeof products.$inferSelect>();
      for (const productId of productIds) {
        const [product] = await db
          .select()
          .from(products)
          .where(and(eq(products.id, productId), eq(products.organizationId, organizationId)))
          .limit(1);
        if (!product) throw Object.assign(new StaffOperationError(422, 'A Quote line Product is unavailable in this organization.'), {code:'QUOTE_PRODUCT_NOT_FOUND'});
        productMap.set(productId, product);
      }

      // Prepare line items with tax info (including tax category for SaaS tax)
      const lineItemsForTaxCalc: LineItemInput[] = rawLineItems.map((item: any) => {
        const product = productMap.get(item.productId);
        return {
          productId: item.productId,
          variantId: item.variantId || null,
          linePrice: parseFloat(item.linePrice),
          isTaxable: product?.isTaxable ?? true,
          taxCategoryId: (item as any).taxCategoryId || null,
        };
      });

      // Get ship-to address from customer if available (for SaaS tax zones)
      const shipTo = customer
        ? {
          country: (customer as any).country || "US",
          state: (customer as any).state || org.settings?.timezone?.split("/")[0] || "CA",
          city: (customer as any).city,
          postalCode: (customer as any).postalCode,
        }
        : null;

      // Calculate totals with tax (async for SaaS tax zone lookup)
      const totalsResult = await calculateQuoteOrderTotals(
        lineItemsForTaxCalc,
        orgTaxSettings,
        customer,
        null, // shipFrom - use org address if needed later
        shipTo
      );

      // Validate each line item, merge tax data, and preserve PBV2 pricing snapshots.
      const quoteCreateJsonChanges: Array<{ lineItemIndex: number; changes: unknown[] }> = [];
      const proofOverrideLines: (typeof quoteLineItems.$inferSelect)[] = [];
      const validatedLineItems = rawLineItems.map((item: any, index: number) => {
        const taxData = totalsResult.lineItemsWithTax[index] ?? { taxAmount: 0, isTaxableSnapshot: true };
        const normalized = normalizeQuoteCreateLineItem(item, index, taxData);
        if (normalized.jsonChanges.length > 0) {
          quoteCreateJsonChanges.push({ lineItemIndex: index, changes: normalized.jsonChanges });
        }
        return {
          ...normalized.lineItem,
          requiresProofApproval: typeof item.requiresProofApproval === "boolean" ? item.requiresProofApproval : undefined,
        };
      });

      if (quoteCreateJsonChanges.length > 0) {
        console.warn("[QUOTE CREATE] sanitized JSON values before persistence", {
          organizationId,
          userId,
          changes: quoteCreateJsonChanges,
        });
      }

      // Generate customer/shipping snapshot if customerId is provided
      let snapshotData: Record<string, any> = {};
      if (finalCustomerId) {
        try {
          snapshotData = await snapshotCustomerData(
            organizationId,
            finalCustomerId,
            finalContactId,
            quotePayload.shippingMethod || null,
            quotePayload.shippingMode || null
          );
        } catch (error) {
          console.error('[QuoteCreation] Snapshot failed:', error);
          // Continue without snapshot - fields will be null
        }
      }

      const payload = {
        ...quotePayload,
        userId,
        customerId: finalCustomerId,
        contactId: finalContactId || undefined,
        customerName: customerName || undefined,
        source: source || 'internal',
        visibleInCustomerPortal,
        status: finalStatus,
        label: quotePayload.label || undefined,
        lineItems: validatedLineItems,
        // Tax totals
        taxRate: totalsResult.taxRate,
        taxAmount: totalsResult.taxAmount,
        taxableSubtotal: totalsResult.taxableSubtotal,
        // Snapshot fields
        ...snapshotData,
        ...explicitQuoteShipTo(quotePayload),
        deadlineJson: quotePayload.deadlineJson,
        requestedDueDate: quotePayload.requestedDueDate || undefined,
        validUntil: quotePayload.validUntil || undefined,
        carrier: quotePayload.carrier || undefined,
        carrierAccountNumber: quotePayload.carrierAccountNumber || undefined,
        shippingInstructions: quotePayload.shippingInstructions || undefined,
        customerNotes: quotePayload.customerNotes ?? null,
      };
      // The original form carries its calculated native line snapshots. Do not
      // rebuild them through the structured product-choice adapter.
      return { payload, async persist(tx: StaffOperationTransaction) {
      const quote = await canonicalQuoteOperations.createDraft({organizationId,actorUserId:userId,transaction:tx,payload:payload as any,onProofOverride:line=>proofOverrideLines.push(line)});

      if (proofOverrideLines.length > 0) {
        for (const lineItem of proofOverrideLines) {
          await createProofApprovalManualOverrideAuditLog({
            organizationId,
            userId,
            userName,
            entityType: "quote_line_item",
            entityId: String(lineItem.id),
            entityName: lineItem.productName,
            executor: tx,
          });
        }
      }

      // Upsert flags/tags into quote_list_notes if provided (same as UPDATE path)
      const { tags: rawTags, listLabel } = quotePayload;
      // Sanitize tags: trim and remove empty strings
      const tags = Array.isArray(rawTags) ? rawTags.map((s: any) => String(s).trim()).filter(Boolean) : rawTags;
      let normalizedListLabel: string | null | undefined = undefined;
      if (Array.isArray(tags)) {
        normalizedListLabel = tags.length > 0
          ? tags.join(", ") || null
          : null;
      } else if (listLabel !== undefined) {
        normalizedListLabel = listLabel;
      }

      if (normalizedListLabel !== undefined) {
          await tx
            .insert(quoteListNotes)
            .values({
              organizationId,
              quoteId: quote.id,
              listLabel: normalizedListLabel,
              updatedByUserId: userId || null,
              updatedAt: new Date(),
            })
            .onConflictDoUpdate({
              target: [quoteListNotes.organizationId, quoteListNotes.quoteId],
              set: {
                listLabel: normalizedListLabel,
                updatedByUserId: userId || null,
                updatedAt: new Date(),
              },
            });
      }

      return { success:true, data:quote };
      } };
  }

  const objectDoc = boundedStaffDocument(z.record(z.unknown()));
  const atom=z.union([z.string(),z.boolean(),z.number(),z.null()]);
  const doc = z.union([objectDoc,z.array(z.union([objectDoc,atom])),atom]);
  const text = z.string().nullable().optional();
  const numeric = z.union([z.string(),z.number()]).nullable().optional();
  const line = quoteEditorLineSchema.extend({ productName:z.string(), linePrice:numeric, selectedOptions:doc.optional(), priceBreakdown:doc.optional(), materialUsages:doc.optional(), pbv2SnapshotJson:doc.optional(), pbv2TreeVersionId:text, pricedAt:text, taxCategoryId:text,
    specsJson:doc.optional(), optionSelectionsJson:doc.optional(), priceOverride:doc.optional() }).strict();
  const deadlineDoc=boundedStaffDocument(orderDeadlineStateSchema).nullable().optional();
  const formSchema = quoteEditorHeaderSchema.extend({deadlineJson:deadlineDoc, hasLineItems:z.boolean(), source:z.literal('internal').optional(), customerName:text, validUntil:text, shippingMode:text, carrier:text, carrierAccountNumber:text,
    shippingMethod:z.enum(['pickup','ship','deliver']).nullable().optional(), discountAmount:numeric, shippingCents:numeric, listLabel:text, lineItems:z.array(line), billToName:text,billToCompany:text,billToAddress1:text,billToAddress2:text,billToCity:text,billToState:text,billToPostalCode:text,billToCountry:text,billToEmail:text,billToPhone:text }).strict();
  const formCreate = defineStaffProtected({id:'quotes.create_form',version:'1',input:formSchema,transports:[{method:'POST',path:'/api/quotes'}],
    available:()=>true, authorize:()=>{}, description:'Create a draft from the native quote form with its saved calculation snapshots, proof choices, tax, destination and tags.',
    effects:['Create the draft quote and its calculated lines','Save proof policy, tags and quote audit'],
    async preview(a,i){const {payload}=await prepareNativeQuoteForm(a.organizationId,a.userId,i,a.email??null);
      const details={...payload,lineItems:payload.lineItems.map(({pricedAt:_clock,...item}:any)=>item)};
      return {revision:createHash('sha256').update(buildOrderCreationFingerprint(details)).digest('hex'),summary:`Create draft quote with ${details.lineItems.length} lines.`,details};},
    async execute(a,i,tx){return (await prepareNativeQuoteForm(a.organizationId,a.userId,i,a.email??null)).persist(tx);},
  });
  operations.register(formCreate);
  app.post("/api/quotes", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      const organizationId=getRequestOrganizationId(req),userId=getUserId(req.user);
      if (!organizationId || !userId) return res.sendStatus(401);
      if (req.body?.source === 'customer_quick_quote') {
        const customerId = await ensureCustomerForUser(userId);
        const prepared = await prepareNativeQuoteForm(organizationId,userId,req.body,getAuditUserName(req.user),customerId);
        return res.json(await db.transaction(tx=>prepared.persist(tx)));
      }
      const actor=staffActorFromRequest(req);
      if (req.body?.lines !== undefined && req.body.lineItems === undefined) return res.json(await db.transaction(tx=>operations.execute(createPricedQuote.id,actor,req.body,tx)));
      // Legacy form clients include calculated display-only fields; discard only
      // those ignored by the original persistence projection before strict dispatch.
      const form = formSchema.strip().extend({lineItems:z.array(line.strip())}).parse(req.body);
      return res.json(await db.transaction(tx=>operations.execute(formCreate.id,actor,form,tx)));
    } catch (error) {
      if (error instanceof StaffOperationError) return res.status(error.status).json({ success:false, message:error.message, code:(error as any).code });
      if (error instanceof OrderDeadlineValidationError) return res.status(400).json({code:error.code,message:error.message});
      if (error instanceof z.ZodError) {
        return res.status(400).json({ message: fromZodError(error).message });
      }
      if (error instanceof QuoteCreateLineItemValidationError) {
        console.warn("[QUOTE CREATE] invalid line item payload", {
          message: error.message,
          code: error.code,
          lineItemIndex: error.lineItemIndex,
          field: error.field,
          lineItemCount: Array.isArray(req.body?.lineItems) ? req.body.lineItems.length : 0,
        });
        return res.status(error.status).json({
          message: error.message,
          code: error.code,
          lineItemIndex: error.lineItemIndex,
          field: error.field,
        });
      }
      if (error instanceof QuoteIdentityError) {
        return res.status(error.statusCode).json({
          success: false,
          message: error.message,
          code: error.code,
        });
      }
      const err = error as any;
      console.error("[QUOTE CREATE] failed to create quote", {
        error: {
          name: err?.name,
          message: err?.message,
          code: err?.code,
          detail: err?.detail,
          constraint: err?.constraint,
          stack: err?.stack,
        },
        body: {
          status: req.body?.status,
          hasLineItems: Array.isArray(req.body?.lineItems),
          hasCustomerId: !!req.body?.customerId,
          lineItemCount: Array.isArray(req.body?.lineItems) ? req.body.lineItems.length : 0,
          lineItems: Array.isArray(req.body?.lineItems)
            ? req.body.lineItems.map((item: any, index: number) => ({
                index,
                productId: item?.productId,
                hasProductName: !!item?.productName,
                width: item?.width,
                height: item?.height,
                quantity: item?.quantity,
                linePrice: item?.linePrice,
                hasPbv2SnapshotJson: !!item?.pbv2SnapshotJson,
                pbv2TreeVersionId: item?.pbv2TreeVersionId,
              }))
            : [],
        },
      });
      res.status(500).json({ message: "Failed to create quote" });
    }
  });

  operations.register(quoteListOperation);
  for(const op of [adminQuotes,adminQuoteCsv,quoteCsv,quotePdf])operations.register(op);
  const quoteDetail=defineStaffRead({id:'quotes.detail',description:'Read quote details and configured lines. Non-internal users can read only their own quote.',transports:[{method:'GET',path:'/api/quotes/:id'}],input:quoteTarget,available:()=>true,authorize:()=>{},
    async read(a,{quoteId}){const creator=internalQuoteRole(a.organizationRole)?undefined:a.userId;
      const quote=await storage.getQuoteById(a.organizationId,quoteId,creator);
      if(!quote)throw new StaffOperationError(404,'Quote not found');
      await refreshQuoteAggregateTotals(a.organizationId,quoteId);
      return projectQuoteRow(await storage.getQuoteById(a.organizationId,quoteId,creator)??quote);
    },
  });
  operations.register(quoteDetail);
  function quoteRequestActor(req:any){
    if(req.user?.accountType!=='PORTAL_CUSTOMER' && req.user?.role!=='customer' && (req.actorOrgRole??req.orgRole)!=='customer')return staffActorFromRequest(req);
    const userId=getUserId(req.user),organizationId=getRequestOrganizationId(req);
    if(!userId || !organizationId)throw new StaffOperationError(403,'Authenticated quote context required');
    return {organizationId,userId,organizationRole:null,permissions:[]};
  }
  const approvalPolicy = {
    input: z.object({}).strict(), available: (actor: { organizationRole: string | null }) => canListPendingApprovals(actor.organizationRole),
    authorize: () => {}, // lookup rechecks availability before every read.
  };
  const approvalCount = defineStaffRead({ ...approvalPolicy, id: 'quotes.pending_approvals_count',
    transports: [{ method: 'GET', path: '/api/quotes/pending-approvals/count' }], description: 'Count quotes in the tenant-wide approval queue.',
    read: async ({ organizationId }) => ({ success: true, count: await countPendingApprovalQuotes(organizationId) }),
  });
  const approvalList = defineStaffRead({ ...approvalPolicy, id: 'quotes.pending_approvals',
    transports: [{ method: 'GET', path: '/api/quotes/pending-approvals' }], description: 'List the tenant-wide approval queue with requester details.',
    async read({ organizationId }) {
      // Query quotes with status='pending_approval' for this organization
      const pendingQuotes = await db
        .select({
          id: quotes.id,
          quoteNumber: quotes.quoteNumber,
          customerName: quotes.customerName,
          customerId: quotes.customerId,
          contactId: quotes.contactId,
          totalPrice: quotes.totalPrice,
          createdAt: quotes.createdAt,
          userId: quotes.userId,
          status: quotes.status,
          // Customer details
          customerCompanyName: customers.companyName,
          // Contact details
          contactFirstName: customerContacts.firstName,
          contactLastName: customerContacts.lastName,
          contactEmail: customerContacts.email,
        })
        .from(quotes)
        .leftJoin(customers, and(eq(quotes.customerId, customers.id), eq(customers.organizationId, organizationId)))
        .leftJoin(customerContacts, and(eq(quotes.contactId, customerContacts.id), eq(customerContacts.organizationId, organizationId)))
        .where(
          and(
            eq(quotes.organizationId, organizationId),
            eq(quotes.status, 'pending_approval')
          )
        )
        .orderBy(desc(quotes.createdAt));

      // Get quote IDs for audit log lookup
      const quoteIds = pendingQuotes.map(q => q.id);

      // Query audit logs to find who requested approval (most recent transition to pending_approval)
      const approvalRequestLogs = quoteIds.length > 0
        ? await db
          .select({
            entityId: auditLogs.entityId,
            userId: auditLogs.userId,
            userName: auditLogs.userName,
            createdAt: auditLogs.createdAt,
          })
          .from(auditLogs)
          .where(
            and(
              eq(auditLogs.organizationId, organizationId),
              eq(auditLogs.entityType, 'quote'),
              inArray(auditLogs.entityId, quoteIds),
              sql`${auditLogs.description} LIKE '%to pending_approval%'`
            )
          )
          .orderBy(desc(auditLogs.createdAt))
        : [];

      // Create map of quoteId -> requester info (use most recent transition)
      const requestersMap = new Map<string, { userId: string | null; userName: string | null; requestedAt: Date }>();
      for (const log of approvalRequestLogs) {
        if (log.entityId && !requestersMap.has(log.entityId)) {
          requestersMap.set(log.entityId, {
            userId: log.userId,
            userName: log.userName,
            requestedAt: log.createdAt,
          });
        }
      }

      // Format response
      const formattedQuotes = pendingQuotes.map(q => {
        const requester = requestersMap.get(q.id);
        return {
          id: q.id,
          quoteNumber: q.quoteNumber,
          customerName: q.customerName || q.customerCompanyName || 'Unknown',
          customerId: q.customerId,
          contactName: q.contactFirstName && q.contactLastName
            ? `${q.contactFirstName} ${q.contactLastName}`.trim()
            : null,
          contactEmail: q.contactEmail,
          totalPrice: q.totalPrice,
          createdAt: q.createdAt,
          updatedAt: requester?.requestedAt || q.createdAt,
          requestedBy: requester?.userName || requester?.userId || 'Unknown',
          requestedAt: requester?.requestedAt || q.createdAt,
          status: q.status,
        };
      });

      return {
        success: true,
        data: formattedQuotes,
        count: formattedQuotes.length,
      };
    }
  });
  operations.register(approvalCount);
  operations.register(approvalList);
  const readQuoteOperation = (operation: { id: string }) =>
    async (req: any, res: import('express').Response) => {
      try {
        if (!getUserId(req.user)) return res.sendStatus(401);
        const actor = staffActorFromRequest(req);
        return res.json(await operations.read(operation.id, actor, operation === quoteListOperation ? quoteListQuery(req.query) : {}));
      } catch (error) {
        if (error instanceof StaffOperationError) {
          if (operation !== quoteListOperation && error.status === 404) return res.status(403).json({ error: 'Only internal users can view pending approvals' });
          return res.status(error.status).json({ message: error.message });
        }
        console.error('Error reading quotes:', error);
        return res.status(500).json({ message: 'Failed to fetch quotes' });
      }
    };
  app.get('/api/quotes/pending-approvals/count', isAuthenticated, tenantContext, readQuoteOperation(approvalCount));
  app.get('/api/quotes/pending-approvals', isAuthenticated, tenantContext, readQuoteOperation(approvalList));
  app.get('/api/quotes', isAuthenticated, tenantContext, readQuoteOperation(quoteListOperation));

  app.get("/api/quotes/export.csv", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      const actor=quoteRequestActor(req);
      const exportQuery=quoteCsv.input.strip().parse(req.query);
      const descriptor=(actor.organizationRole?await operations.read(quoteCsv.id,actor,exportQuery):await quoteCsv.read(actor,exportQuery)) as {authenticatedUrl:string};
      const query=Object.fromEntries(new URL(descriptor.authenticatedUrl,'http://localhost').searchParams);
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ message: "Missing organization context" });
      const userId = getUserId(req.user);
      if (!userId) return res.status(401).json({ message: "Unauthorized" });
      // Keep export visibility identical to the Quotes list: use the active
      // organization membership role resolved by tenantContext.
      const userRole = normalizeRole(req.actorOrgRole ?? req.orgRole);

      const includeHeadersRaw = query.includeHeaders;
      const includeHeaders = includeHeadersRaw !== 'false' && includeHeadersRaw !== '0';
      const columnsRaw = query.columns || '';
      const columnKeys = columnsRaw
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);

      const sortBy = query.sortBy;
      const sortDir = query.sortDir === 'asc' ? 'asc' : 'desc';
      const status = query.status as any;

      const filters = {
        search: query.search?.trim(),searchCustomer:query.searchCustomer,searchProduct:query.searchProduct,
        startDate:query.startDate,endDate:query.endDate,minPrice:query.minPrice,maxPrice:query.maxPrice,
        userRole,
        source: query.source,
        status: status as any,
      };

      // Hard clamp for safety: this endpoint exports all matching.
      const pageSize = 200;
      let page = 1;
      let allItems: any[] = [];
      let totalPages = 1;

      // Page through results to avoid loading an unbounded array at once.
      do {
        const result = await storage.getUserQuotesPaginated(organizationId, userId, {
          ...filters,
          sortBy,
          sortDir,
          page,
          pageSize,
          includeThumbnails: false,
        });

        totalPages = result.totalPages;
        allItems = allItems.concat(result.items);
        page += 1;
      } while (page <= totalPages);

      const { buildCsv } = await import("@shared/csv");

      const defaultColumns: Array<{ key: string; label: string }> = [
        { key: 'quoteNumber', label: 'Quote #' },
        { key: 'label', label: 'Label' },
        { key: 'status', label: 'Status' },
        { key: 'date', label: 'Date' },
        { key: 'customer', label: 'Customer' },
        { key: 'items', label: 'Items' },
        { key: 'source', label: 'Source' },
        { key: 'createdBy', label: 'Created By' },
        { key: 'total', label: 'Total' },
      ];

      const selected = (columnKeys.length ? columnKeys : defaultColumns.map((c) => c.key))
        .map((key) => defaultColumns.find((c) => c.key === key) || { key, label: key });

      const headerRow = selected.map((c) => c.label);
      const rows = allItems.map((q) => {
        const workflowState = (q.workflowState || '') as string;
        const createdBy = q.user
          ? `${q.user.firstName || ''} ${q.user.lastName || ''}`.trim() || (q.user.email ?? '')
          : '';
        const date = q.createdAt ? new Date(q.createdAt).toISOString().slice(0, 10) : '';
        const itemsCount = (q.lineItemsCount ?? (q.lineItems?.length ?? 0)) as number;
        const total = q.totalPrice != null ? Number(q.totalPrice).toFixed(2) : '';

        const valueFor = (key: string) => {
          switch (key) {
            case 'quoteNumber':
              return q.quoteNumber ?? '';
            case 'label':
              return q.label ?? '';
            case 'status':
              return workflowState;
            case 'date':
              return date;
            case 'customer':
              return q.customerName ?? '';
            case 'items':
              return itemsCount;
            case 'source':
              return q.source ?? '';
            case 'createdBy':
              return createdBy;
            case 'total':
              return total;
            case 'thumbnails':
              return '';
            default:
              return '';
          }
        };

        return selected.map((c) => valueFor(c.key));
      });

      const csv = buildCsv([headerRow, ...rows], { includeHeaders });
      const timestamp = new Date().toISOString().slice(0, 10);

      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="quotes-export-${timestamp}.csv"`);
      return res.send(csv);
    } catch (error) {
      console.error("Error exporting quotes CSV:", error);
      return res.status(500).json({ message: "Failed to export quotes" });
    }
  });

  app.get("/api/quotes/:id/pdf", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ message: "Missing organization context" });

      const userRole = normalizeRole(req.actorOrgRole ?? req.orgRole);
      const isInternalUser = ["owner", "admin", "manager", "employee"].includes(String(userRole).toLowerCase());
      if (!isInternalUser) {
        return res.status(403).json({ message: "Quote PDF preview is available to staff only." });
      }

      const { id } = req.params;
      // Repair stale aggregate rows from older quote saves before rendering the
      // document. The aggregate resolver honors persisted line overrides.
      await operations.read(quotePdf.id,staffActorFromRequest(req),{quoteId:id,disposition:req.query.disposition==='download'?'download':'inline'});
      await refreshQuoteAggregateTotals(organizationId, id);
      const quote = await storage.getQuoteById(organizationId, id);
      if (!quote) {
        return res.status(404).json({ message: "Quote not found" });
      }

      const [organization] = await db
        .select()
        .from(organizations)
        .where(eq(organizations.id, organizationId))
        .limit(1);

      const companySettings = await storage.getCompanySettings(organizationId);
      const artworkThumbnails = await getQuotePdfArtworkThumbnails(organizationId, id);
      const pdfBytes = await generateQuotePdfBytes({ quote: quote as any, organization, companySettings: companySettings as any, artworkThumbnails });
      const quoteNumber = (quote as any).displayNumber || (quote as any).quoteNumber || "document";
      const safeQuoteNumber = String(quoteNumber).replace(/[^a-z0-9._-]+/gi, "-");

      res.setHeader("Content-Type", "application/pdf");
      const disposition = req.query.disposition === "download" ? "attachment" : "inline";
      res.setHeader("Content-Disposition", `${disposition}; filename="Quote-${safeQuoteNumber}.pdf"`);
      return res.status(200).send(Buffer.from(pdfBytes));
    } catch (error) {
      if(error instanceof StaffOperationError)return res.status(error.status).json({message:error.message});
      if (error instanceof QuotePdfEligibilityError) {
        return res.status(error.statusCode).json({ message: error.message });
      }
      console.error("Error generating quote PDF:", error);
      return res.status(500).json({ message: "Failed to generate quote PDF" });
    }
  });

  app.get("/api/quotes/:id", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      const actor=quoteRequestActor(req),input={quoteId:req.params.id};
      return res.json(actor.organizationRole?await operations.read(quoteDetail.id,actor,input):await quoteDetail.read(actor,input));
    } catch (error) {
      if(error instanceof StaffOperationError)return res.status(error.status).json({message:error.message});
      console.error("Error fetching quote:", error);
      res.status(500).json({ message: "Failed to fetch quote" });
    }
  });

  // Normal editor Save is one commercial transaction. Independent line routes
  // remain available for explicit line actions, uploads, and older clients.
  const editLine=quoteEditorLineSchema.extend({specsJson:objectDoc.nullable().optional(),optionSelectionsJson:doc.optional(),priceOverride:doc.optional()}).omit({overrideByUserId:true}).strict();
  const editorForm=quoteEditorSaveBodySchema.extend({ header:quoteEditorHeaderSchema.extend({deadlineJson:deadlineDoc}).strict(),lines:z.object({
    create:z.array(z.object({clientKey:z.string().min(1),data:editLine}).strict()).default([]),
    update:z.array(z.object({id:z.string().min(1),data:editLine}).strict()).default([]),delete:z.array(z.string().min(1)).default([]),
  }).strict() });
  const formEdit=defineStaffProtected({id:'quotes.editor_form',version:'1',input:z.object({quoteId:z.string().min(1),form:editorForm}).strict(),
    transports:[{method:'PATCH',path:'/api/quotes/:id/editor-save'}],available:a=>['owner','admin','manager','employee'].includes(a.organizationRole??''),
    description:'Save the original native editor form at its exact revision, including quantities, prices, overrides, workflow choices, addresses and tags.',effects:['Update quote header, configured lines, totals, tags and edit audit'],
    async authorize(a,i,tx){const query=(tx??db).select().from(quotes).where(and(eq(quotes.id,i.quoteId),eq(quotes.organizationId,a.organizationId))).limit(1);
      const [q]=await(tx?query.for('update'):query);if(!q)throw new CanonicalQuoteOperationError('QUOTE_NOT_FOUND','Quote not found.');
      if(isQuoteLocked(getQuoteWorkflowState(q)))throw new CanonicalQuoteOperationError('QUOTE_NOT_EDITABLE','This Quote is locked and cannot be edited.');
      if(q.revision!==i.form.expectedRevision)throw new CanonicalQuoteOperationError('QUOTE_STALE','The quote changed. Reload before saving.');},
    async authorizeReceipt(a,i,tx){const [q]=await(tx??db).select({id:quotes.id}).from(quotes).where(and(eq(quotes.organizationId,a.organizationId),eq(quotes.id,i.quoteId)));if(!q)throw new StaffOperationError(404,'Quote not found');},
    async preview(a,i,tx){ const ex=tx??db;
      const [q]=await ex.select().from(quotes).where(and(eq(quotes.id,i.quoteId),eq(quotes.organizationId,a.organizationId)));
      const current=await ex.select().from(quoteLineItems).where(eq(quoteLineItems.quoteId,q.id)).orderBy(quoteLineItems.id);
      const before=new Map(current.map(l=>[l.id,l])); const touched=[...i.form.lines.update.map(l=>l.id),...i.form.lines.delete];
      if(new Set(touched).size!==touched.length || touched.some(id=>!before.has(id)))throw new StaffOperationError(409,'A selected quote line is unavailable.');
      const changedLines=[...i.form.lines.create.map(l=>l.data),...i.form.lines.update.filter(l=>haveLineItemPricingDriversChanged({existingLineItem:before.get(l.id)!,incomingUpdate:l.data,pbv2ExplicitSelections:(l.data.optionSelectionsJson as any)?.selected})).map(l=>l.data)];
      const priced=await Promise.all(changedLines.map(async l=>{const product=await storage.getProductById(a.organizationId,l.productId);if(!product)throw new StaffOperationError(404,'Product unavailable.');const dimensions=dimensionsForProductPricing(product,l.width,l.height);
        const result=await (await import('../services/pricing/PricingService')).priceLineItem({organizationId:a.organizationId,productId:l.productId,quantity:l.quantity,...dimensions,pbv2ExplicitSelections:(l.optionSelectionsJson as any)?.selected??{}});
        return {productId:l.productId,treeVersion:result.pbv2TreeVersionId,calculatedCents:result.lineTotalCents};}));
      const details={quoteId:q.id,revision:q.revision,header:await projectQuoteEditorHeader(a.organizationId,q,i.form.header,ex),lines:i.form.lines,priced,currentTotal:q.totalPrice};
      return {revision:String(q.revision),summary:`Save changes to quote ${q.quoteNumber} at revision ${q.revision}.`,details};},
    execute:(a,i,tx)=>saveQuoteEditor({organizationId:a.organizationId,actorUserId:a.userId,quoteId:i.quoteId,transaction:tx,body:i.form}),
  });
  operations.register(formEdit);
  app.patch("/api/quotes/:id/editor-save", isAuthenticated, tenantContext, async (req: any, res) => {
    if (req.body?.changes !== undefined) {
      try {
        const actor = staffActorFromRequest(req);
        const input = { ...req.body.changes, quoteId: req.params.id };
        return res.json(await db.transaction(tx => operations.execute(savePricedQuoteEdit.id, actor, input, tx)));
      } catch (error) {
        return res.status(error instanceof StaffOperationError ? error.status : 409).json({ message: error instanceof Error ? error.message : 'Quote edit failed.' });
      }
    }
    const parsed = quoteEditorSaveBodySchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ code: "QUOTE_EDITOR_SAVE_INVALID", message: "Invalid Quote save payload.", details: parsed.error.flatten() });
    const organizationId = getRequestOrganizationId(req);
    const actorUserId = getUserId(req.user);
    if (!organizationId || !actorUserId) return res.status(401).json({ message: "Authentication and organization are required." });
    if (!['owner', 'admin', 'manager', 'employee'].includes(normalizeRole(req.actorOrgRole ?? req.orgRole))) {
      return res.status(403).json({ message: "Staff permission is required to save this Quote." });
    }
    const quoteId = String(req.params.id);
    try {
      const form=parsed.data;
      for(const item of [...form.lines.update,...form.lines.create])delete item.data.overrideByUserId;
      const result = await db.transaction(tx=>operations.execute(formEdit.id,staffActorFromRequest(req),{quoteId,form},tx));
      return res.json(result);
    } catch (error) {
      if(error instanceof StaffOperationError)return res.status(error.status).json({message:error.message});
      if (error instanceof OrderDeadlineValidationError) return res.status(400).json({code:error.code,message:error.message});
      if (error instanceof CanonicalQuoteOperationError) return res.status(error.code === "QUOTE_NOT_FOUND" ? 404 : 409).json({ code: error.code, message: error.message });
      if (error instanceof QuoteEditorSaveError) return res.status(error.statusCode).json({ code: error.code, message: error.message });
      if (error instanceof QuoteIdentityError) return res.status(error.statusCode).json({ code: error.code, message: error.message });
      if (error instanceof LineItemPriceOverrideValidationError) return res.status(422).json({ code: "INVALID_PRICE_OVERRIDE", message: error.message });
      if ((error as any)?.code === "PRODUCT_PRICE_NOT_CONFIGURED" || (error as any)?.code === "PBV2_FORMULA_ERROR") return res.status(422).json({ code: (error as any).code, message: (error as Error).message });
      console.error("Quote editor transaction failed:", error);
      return res.status(500).json({ message: "Quote save failed; no changes were committed." });
    }
  });

  app.patch("/api/quotes/:id", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ message: "Missing organization context" });
      const userId = getUserId(req.user);
      const userRole = normalizeRole(req.actorOrgRole ?? req.orgRole);
      const isInternalUser = ['owner', 'admin', 'manager', 'employee'].includes(userRole);
      const { id } = req.params;
      const {
        customerName,
        subtotal,
        taxRate,
        taxAmount,
        marginPercentage,
        discountAmount,
        totalPrice,
        customerId,
        contactId,
        shippingMethod,
        shippingMode,
        shippingCents,
        status,
        requestedDueDate,
        deadlineJson,
        validUntil,
        carrier,
        carrierAccountNumber,
        shippingInstructions,
        customerNotes,
        shipToCompany,
        shipToName,
        shipToEmail,
        shipToPhone,
        shipToAddress1,
        shipToAddress2,
        shipToCity,
        shipToState,
        shipToPostalCode,
        shipToCountry,
        label,
        visibleInCustomerPortal,
        expectedRevision,
        tags: rawTags,
        listLabel,
      } = req.body;

      // Sanitize tags: trim and remove empty strings
      const tags = Array.isArray(rawTags) ? rawTags.map((s: any) => String(s).trim()).filter(Boolean) : rawTags;

      // Normalize tags (array) or listLabel (string) for quote_list_notes storage
      let normalizedListLabel: string | null | undefined = undefined;
      if (Array.isArray(tags)) {
        // Frontend sends tags as array - convert to comma-separated string
        // Empty array means clear flags (set to null)
        normalizedListLabel = tags.length > 0
          ? tags.join(", ") || null
          : null;
      } else if (listLabel !== undefined) {
        // Or use listLabel directly if provided
        normalizedListLabel = listLabel;
      }

      console.log(`[PATCH /api/quotes/${id}] Received update data:`, {
        customerName,
        subtotal,
        taxRate,
        marginPercentage,
        discountAmount,
        totalPrice,
        customerId,
        contactId,
        shippingMethod,
        shippingMode,
        status,
        visibleInCustomerPortal,
        taxAmount,
      });

      // Internal users can update any quote, customers only their own
      const existing = await storage.getQuoteById(organizationId, id, isInternalUser ? undefined : userId);
      if (!existing) {
        return res.status(404).json({ message: "Quote not found" });
      }

      const isVisibilityOnlyUpdate =
        Object.keys(req.body || {}).every((key) => key === "visibleInCustomerPortal" || key === "expectedRevision") &&
        visibleInCustomerPortal !== undefined;

      if (!isVisibilityOnlyUpdate && !assertQuoteEditable(res, existing)) return;

      // If status is being changed, validate the transition
      if (status !== undefined && status !== existing.status) {
        if (!assertValidTransition(res, existing, status)) return;
      }

      // Determine if this is a partial metadata update (shipping, notes, labels, dates)
      // vs a full quote save (customer, line items, pricing)
      const isPartialUpdate = (
        // Only these fields are being updated (all optional/metadata fields)
        customerId === undefined &&
        customerName === undefined &&
        subtotal === undefined &&
        taxRate === undefined &&
        taxAmount === undefined &&
        totalPrice === undefined &&
        marginPercentage === undefined &&
        status === undefined
      );

      const identityTouched = customerId !== undefined || contactId !== undefined;
      if (!isPartialUpdate || identityTouched) {
        await validateQuoteIdentity(
          organizationId,
          customerId !== undefined ? customerId ?? null : existing.customerId ?? null,
          contactId !== undefined ? contactId ?? null : existing.contactId ?? null,
        );
      }

      // Check existing line items to ensure the quote has at least one
      const existingLineItems = await db
        .select()
        .from(quoteLineItems as any)
        .where(eq((quoteLineItems as any).quoteId, id));
      if (!existingLineItems || existingLineItems.length === 0) {
        return res.status(400).json({ message: "At least one line item is required to save a quote." });
      }

      console.log(`[PATCH /api/quotes/${id}] Existing customerName:`, existing.customerName);

      // Determine if we need to refresh snapshots
      const customerChanged = customerId && customerId !== existing.customerId;
      const shippingMethodChanged = shippingMethod && shippingMethod !== existing.shippingMethod;
      const shippingModeChanged = shippingMode && shippingMode !== existing.shippingMode;
      const shouldRefreshSnapshot = customerChanged || shippingMethodChanged || shippingModeChanged;

      let snapshotData: Record<string, any> = {};
      if (shouldRefreshSnapshot) {
        const finalCustomerId = customerId || existing.customerId;
        const finalContactId = contactId !== undefined ? contactId : existing.contactId;
        const finalShippingMethod = shippingMethod || existing.shippingMethod;
        const finalShippingMode = shippingMode || existing.shippingMode;

        if (finalCustomerId) {
          try {
            snapshotData = await snapshotCustomerData(
              organizationId,
              finalCustomerId,
              finalContactId,
              finalShippingMethod,
              finalShippingMode
            );
            console.log(`[PATCH /api/quotes/${id}] Refreshed snapshot due to changes`);
          } catch (error) {
            console.error('[QuoteUpdate] Snapshot refresh failed:', error);
            // Continue without snapshot refresh
          }
        }
      }

      const updateData: Record<string, any> = {};

      // Only include fields that are explicitly provided (not undefined)
      // This prevents partial updates from clearing existing data
      if (customerId !== undefined) updateData.customerId = customerId ?? null;
      if (contactId !== undefined) updateData.contactId = contactId ?? null;
      if (customerName !== undefined) updateData.customerName = customerName;
      if (status !== undefined) updateData.status = status;
      if (subtotal !== undefined) updateData.subtotal = subtotal;
      if (taxRate !== undefined) updateData.taxRate = taxRate;
      if (taxAmount !== undefined) updateData.taxAmount = taxAmount;
      if (totalPrice !== undefined) updateData.totalPrice = totalPrice;
      if (marginPercentage !== undefined) updateData.marginPercentage = marginPercentage;
      if (discountAmount !== undefined) updateData.discountAmount = discountAmount;
      if (requestedDueDate !== undefined) updateData.requestedDueDate = requestedDueDate;
      if (deadlineJson !== undefined) updateData.deadlineJson = orderDeadlineStateSchema.nullable().parse(deadlineJson);
      if (validUntil !== undefined) updateData.validUntil = validUntil;
      if (carrier !== undefined) updateData.carrier = carrier;
      if (carrierAccountNumber !== undefined) updateData.carrierAccountNumber = carrierAccountNumber;
      if (shippingInstructions !== undefined) updateData.shippingInstructions = shippingInstructions;
      if (customerNotes !== undefined) updateData.customerNotes = customerNotes;
      if (shippingCents !== undefined) updateData.shippingCents = shippingCents ?? null;
      if (shipToCompany !== undefined) updateData.shipToCompany = shipToCompany ?? null;
      if (shipToName !== undefined) updateData.shipToName = shipToName ?? null;
      if (shipToEmail !== undefined) updateData.shipToEmail = shipToEmail ?? null;
      if (shipToPhone !== undefined) updateData.shipToPhone = shipToPhone ?? null;
      if (shipToAddress1 !== undefined) updateData.shipToAddress1 = shipToAddress1 ?? null;
      if (shipToAddress2 !== undefined) updateData.shipToAddress2 = shipToAddress2 ?? null;
      if (shipToCity !== undefined) updateData.shipToCity = shipToCity ?? null;
      if (shipToState !== undefined) updateData.shipToState = shipToState ?? null;
      if (shipToPostalCode !== undefined) updateData.shipToPostalCode = shipToPostalCode ?? null;
      if (shipToCountry !== undefined) updateData.shipToCountry = shipToCountry ?? null;
      if (label !== undefined) updateData.label = label; // jobLabel
      if (shippingMethod !== undefined) updateData.shippingMethod = shippingMethod;
      if (shippingMode !== undefined) updateData.shippingMode = shippingMode;
      if (visibleInCustomerPortal !== undefined) updateData.visibleInCustomerPortal = visibleInCustomerPortal === true;

      // Add snapshot data if customer/shipping changed
      Object.assign(updateData, snapshotData);
      Object.assign(updateData, explicitQuoteShipTo(req.body ?? {}));

      if (process.env.NODE_ENV === 'development') {
        console.log(`[PATCH /api/quotes/${id}] updateData keys:`, Object.keys(updateData));
        console.log(`[PATCH /api/quotes/${id}] label value:`, updateData.label);
      }

      if (!userId) return res.status(401).json({ message: 'Authentication required.' });
      if (expectedRevision !== undefined && (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1)) {
        return res.status(400).json({ code: "QUOTE_REVISION_INVALID", message: "A positive integer Quote revision is required." });
      }
      let updatedQuote = await canonicalQuoteOperations.updateEditableHeader({
        organizationId,
        actorUserId: userId,
        quoteId: id,
        changes: updateData,
        expectedRevision: expectedRevision ?? existing.revision,
      });

      if (
        visibleInCustomerPortal !== undefined &&
        Boolean((existing as any).visibleInCustomerPortal) !== Boolean(updatedQuote.visibleInCustomerPortal)
      ) {
        try {
          await db.insert(auditLogs).values({
            organizationId,
            userId: userId ?? null,
            userName: getAuditUserName(req.user),
            actionType: "UPDATE",
            entityType: "quote",
            entityId: id,
            entityName: updatedQuote.displayNumber || updatedQuote.quoteNumber?.toString() || id,
            description: updatedQuote.visibleInCustomerPortal
              ? "Quote made visible in customer portal"
              : "Quote hidden from customer portal",
            oldValues: { visibleInCustomerPortal: Boolean((existing as any).visibleInCustomerPortal) },
            newValues: { visibleInCustomerPortal: Boolean(updatedQuote.visibleInCustomerPortal) },
          });
        } catch (auditError) {
          console.error("[QuoteVisibility] Failed to audit portal visibility change:", auditError);
        }
      }

      const shouldRefreshAggregateTotals =
        subtotal !== undefined ||
        taxRate !== undefined ||
        taxAmount !== undefined ||
        totalPrice !== undefined ||
        discountAmount !== undefined ||
        shippingCents !== undefined ||
        !isPartialUpdate;

      if (shouldRefreshAggregateTotals) {
        await repriceQuotePbv2LineItems(organizationId, id);
        const refreshedTotals = await refreshQuoteAggregateTotals(organizationId, id);
        if (refreshedTotals) {
          updatedQuote = {
            ...updatedQuote,
            ...refreshedTotals,
          };
        }
      }

      if (status !== undefined && status !== existing.status) {
        await syncInboundCompletionForQuote({
          organizationId,
          quoteId: id,
          actorUserId: userId ?? null,
          quoteStatus: updatedQuote.status,
          completionSource: "quote_status",
        });
      }

      // Upsert flags/tags into quote_list_notes if provided
      if (normalizedListLabel !== undefined) {
        try {
          await db
            .insert(quoteListNotes)
            .values({
              organizationId,
              quoteId: id,
              listLabel: normalizedListLabel,
              updatedByUserId: userId || null,
              updatedAt: new Date(),
            })
            .onConflictDoUpdate({
              target: [quoteListNotes.organizationId, quoteListNotes.quoteId],
              set: {
                listLabel: normalizedListLabel,
                updatedByUserId: userId || null,
                updatedAt: new Date(),
              },
            });

          if (process.env.NODE_ENV === 'development') {
            console.log(`[PATCH /api/quotes/${id}] Upserted listLabel to quote_list_notes:`, {
              organizationId,
              quoteId: id,
              listLabel: normalizedListLabel,
            });
          }
        } catch (listNoteError) {
          console.error(`[PATCH /api/quotes/${id}] Failed to upsert quote_list_notes:`, listNoteError);
          // Don't fail the whole request if list note update fails
        }
      } else if (process.env.NODE_ENV === 'development') {
        console.log(`[PATCH /api/quotes/${id}] No listLabel/tags to upsert (undefined)`);
      }

      console.log(`[PATCH /api/quotes/${id}] Updated customerName:`, updatedQuote.customerName);

      // Repricing and snapshot work may advance the database-owned revision
      // again after the canonical header write. Return the authoritative row.
      const persistedQuote = await storage.getQuoteById(organizationId, id, isInternalUser ? undefined : userId);
      if (!persistedQuote) return res.status(404).json({ message: "Quote not found after update" });
      res.json(persistedQuote);
    } catch (error) {
      if (error instanceof CanonicalQuoteOperationError) {
        return res.status(error.code === "QUOTE_NOT_FOUND" ? 404 : 409).json({ success: false, code: error.code, message: error.message });
      }
      if (error instanceof QuoteIdentityError) {
        return res.status(error.statusCode).json({
          success: false,
          message: error.message,
          code: error.code,
        });
      }
      if (error instanceof OrderDeadlineValidationError) return res.status(400).json({code:error.code,message:error.message});
      if (error instanceof z.ZodError) return res.status(400).json({message:fromZodError(error).message});
      console.error("Error updating quote:", error);
      res.status(500).json({ message: "Failed to update quote" });
    }
  });

  app.delete("/api/quotes/:id", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ message: "Missing organization context" });
      const userId = getUserId(req.user);
      const userRole = normalizeRole(req.actorOrgRole ?? req.orgRole);
      const isInternalUser = ['owner', 'admin', 'manager', 'employee'].includes(userRole);
      const { id } = req.params;

      // Internal users can delete any quote, customers only their own
      const existing = await storage.getQuoteById(organizationId, id, isInternalUser ? undefined : userId);
      if (!existing) {
        return res.status(404).json({ message: "Quote not found" });
      }

      if (!assertQuoteEditable(res, existing)) return;

      await storage.deleteQuote(organizationId, id);
      res.json({ success: true });
    } catch (error) {
      console.error("Error deleting quote:", error);
      res.status(500).json({ message: "Failed to delete quote" });
    }
  });

  // Quote List Notes (list-only annotations - always editable, not affected by quote lock)
  app.get("/api/quotes/:id/list-note", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ message: "Missing organization context" });
      const { id: quoteId } = req.params;

      const [note] = await db
        .select()
        .from(quoteListNotes)
        .where(
          and(
            eq(quoteListNotes.organizationId, organizationId),
            eq(quoteListNotes.quoteId, quoteId)
          )
        )
        .limit(1);

      res.json({ listLabel: note?.listLabel || null });
    } catch (error) {
      console.error("Error fetching list note:", error);
      res.status(500).json({ message: "Failed to fetch list note" });
    }
  });

  app.put("/api/quotes/:id/list-note", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ message: "Missing organization context" });
      const userId = getUserId(req.user);
      const { id: quoteId } = req.params;
      const { listLabel } = req.body;

      // Verify quote exists and belongs to org
      const quote = await storage.getQuoteById(organizationId, quoteId);
      if (!quote) {
        return res.status(404).json({ message: "Quote not found" });
      }

      // Upsert list note (always allowed, not affected by quote lock)
      const [updated] = await db
        .insert(quoteListNotes)
        .values({
          organizationId,
          quoteId,
          listLabel: listLabel || null,
          updatedByUserId: userId,
          updatedAt: new Date(),
        })
        .onConflictDoUpdate({
          target: [quoteListNotes.organizationId, quoteListNotes.quoteId],
          set: {
            listLabel: listLabel || null,
            updatedByUserId: userId,
            updatedAt: new Date(),
          },
        })
        .returning();

      res.json({ success: true, listLabel: updated.listLabel });
    } catch (error) {
      console.error("Error updating list note:", error);
      res.status(500).json({ message: "Failed to update list note" });
    }
  });

  // ────────────────────────────────────────────────────────────────────────────
  // Quote Workflow / Transitions / Revisioning
  // ────────────────────────────────────────────────────────────────────────────

  app.post("/api/quotes/:id/transition", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ message: "Missing organization context" });
      const userId = getUserId(req.user);
      if (!userId) return res.status(401).json({ message: "User not authenticated" });

      const userRole = normalizeRole(req.actorOrgRole ?? req.orgRole);
      const isInternalUser = ['owner', 'admin', 'manager', 'employee'].includes(userRole);

      const { id: quoteId } = req.params;

      // Validate request body
      const validationResult = transitionRequestSchema.safeParse(req.body);
      if (!validationResult.success) {
        return res.status(400).json({
          error: "Invalid transition request",
          details: validationResult.error.errors
        });
      }

      const { toState, reason, overrideExpired } = validationResult.data;

      // Get organization preferences
      const preferences = await getOrgPreferences(organizationId);
      const requireApproval = preferences?.quotes?.requireApproval || false;

      // Permission gate: Only internal users can approve quotes
      if (toState === 'approved' && !isInternalUser) {
        return res.status(403).json({
          error: 'You do not have permission to approve quotes.'
        });
      }

      // Get existing quote
      const quote = await storage.getQuoteById(organizationId, quoteId);
      if (!quote) {
        return res.status(404).json({ message: "Quote not found" });
      }

      // Get current workflow state
      const currentState = getQuoteWorkflowState(quote);

      // Enforce requireApproval preference: Block draft → sent if approval is required
      if (requireApproval && currentState === 'draft' && toState === 'sent') {
        return res.status(403).json({
          error: 'Quote approval is required before sending. Ask an authorized user to approve, or use Approve & Send.'
        });
      }

      // Validate transition
      if (!isValidTransition(currentState, toState)) {
        const reason = getTransitionBlockReason(currentState, toState);
        return res.status(403).json({ error: reason });
      }

      // Convert workflow state to DB enum
      let newDbStatus: QuoteStatusDB;
      try {
        newDbStatus = workflowStateToDb(toState);
      } catch (error) {
        return res.status(400).json({
          error: `Cannot transition to derived state "${toState}"`
        });
      }

      // Special handling for expiration override
      if (currentState === 'expired' && !overrideExpired) {
        return res.status(403).json({
          error: "This quote has expired. Set overrideExpired=true to proceed."
        });
      }

      // Update quote status
      const updatedQuote = await storage.updateQuote(organizationId, quoteId, {
        status: newDbStatus as any
      });
      await syncInboundCompletionForQuote({
        organizationId,
        quoteId,
        actorUserId: userId,
        quoteStatus: updatedQuote.status,
        completionSource: "quote_status",
      });

      // Create timeline event
      try {
        await db.insert(auditLogs).values({
          organizationId,
          userId,
          userName: `${req.user.firstName || ''} ${req.user.lastName || ''}`.trim() || req.user.email,
          actionType: 'UPDATE',
          entityType: 'quote',
          entityId: quoteId,
          entityName: quote.quoteNumber?.toString() || quoteId,
          description: `Changed status from ${DB_TO_WORKFLOW[quote.status as QuoteStatusDB]} to ${toState}${reason ? ': ' + reason : ''}`,
          oldValues: { status: quote.status },
          newValues: { status: newDbStatus },
        });
      } catch (timelineError) {
        console.error('[TRANSITION] Failed to create timeline event:', timelineError);
        // Continue - don't fail the transition if timeline creation fails
      }

      res.json({
        success: true,
        data: {
          quote: updatedQuote,
          previousState: currentState,
          newState: toState,
          newDbStatus: newDbStatus,
        }
      });
    } catch (error) {
      console.error("Error transitioning quote status:", error);
      res.status(500).json({ message: "Failed to transition quote status" });
    }
  });

  app.get("/api/quotes/:id/workflow", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      return res.json(await operations.read(quoteWorkflowRead.id, staffActorFromRequest(req), { quoteId: req.params.id }));
    } catch (error) {
      if (error instanceof StaffOperationError) return res.status(error.status).json({ message: error.message });
      console.error('Error fetching quote workflow state:', error);
      res.status(500).json({ message: 'Failed to fetch workflow state' });
    }
  });

  operations.register(quoteWorkflowRead);
  const decisionRoute = (action: 'approve' | 'reject' | 'request_changes') => {
    const operation = quoteDecision(action);
    operations.register(operation);
    return async (req: any, res: import('express').Response) => {
      try {
        const actor = staffActorFromRequest(req);
        if (!operation.available(actor)) return res.status(403).json({ message: 'Staff permission is required for this decision.' });
        const input = { quoteId: req.params.id, ...(action === 'approve' ? {} : { note: action === 'reject' ? req.body?.reason : req.body?.notes }) };
        return res.json(await db.transaction(tx => operations.execute(operation.id, actor, input, tx)));
      } catch (error) {
        if (error instanceof StaffOperationError) return res.status(error.status).json(error.status === 409 ? { error: error.message } : { message: error.message });
        console.error('Quote workflow decision failed:', error);
        return res.status(500).json({ message: 'Failed to save quote workflow decision' });
      }
    };
  };
  app.post('/api/quotes/:id/request-changes', isAuthenticated, tenantContext, decisionRoute('request_changes'));
  app.post('/api/quotes/:id/approve', isAuthenticated, tenantContext, decisionRoute('approve'));
  app.post('/api/quotes/:id/reject', isAuthenticated, tenantContext, decisionRoute('reject'));

  app.post("/api/quotes/:id/duplicate", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ message: "Missing organization context" });

      const userId = getUserId(req.user);
      if (!userId) return res.status(401).json({ message: "Not authenticated" });

      const userRole = normalizeRole(req.actorOrgRole ?? req.orgRole);
      const isInternalUser = ['owner', 'admin', 'manager', 'employee'].includes(userRole);
      const sourceQuoteId = req.params.id;
      const mode = req.body?.mode;

      if (mode !== 'quote_only' && mode !== 'quote_with_artwork') {
        return res.status(400).json({ message: 'Invalid duplicate mode. Expected quote_only or quote_with_artwork.' });
      }

      const userName = `${req.user?.firstName || ''} ${req.user?.lastName || ''}`.trim() || req.user?.email || 'Unknown';

      const result = await db.transaction(async (tx) => cloneQuoteToDraft({
        tx,
        organizationId,
        userId,
        userName,
        sourceQuoteId,
        isInternalUser,
        operation: 'duplicate',
        includeArtwork: mode === 'quote_with_artwork',
      }));

      return res.json(result);
    } catch (error: any) {
      const status = error?.statusCode || 500;
      const message = error?.message || 'Failed to duplicate quote';
      console.error('[Quote:Duplicate] Error:', error);
      return res.status(status).json({ message });
    }
  });

  app.post("/api/quotes/:id/revise", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ message: "Missing organization context" });

      const userId = getUserId(req.user);
      if (!userId) return res.status(401).json({ message: "Not authenticated" });

      const userRole = normalizeRole(req.actorOrgRole ?? req.orgRole);
      const isInternalUser = ['owner', 'admin', 'manager', 'employee'].includes(userRole);
      const sourceQuoteId = req.params.id;

      const userName = `${req.user?.firstName || ''} ${req.user?.lastName || ''}`.trim() || req.user?.email || 'Unknown';

      const result = await db.transaction(async (tx) => cloneQuoteToDraft({
        tx,
        organizationId,
        userId,
        userName,
        sourceQuoteId,
        isInternalUser,
        operation: 'revise',
        includeArtwork: true,
      }));

      return res.json(result);
    } catch (error: any) {
      const status = error?.statusCode || 500;
      const message = error?.message || 'Failed to revise quote';
      console.error('[Quote:Revise] Error:', error);
      return res.status(status).json({ message });
    }
  });

  // ────────────────────────────────────────────────────────────────────────────
  // Quote Line Item CRUD
  // ────────────────────────────────────────────────────────────────────────────

  const addFields=editLine.partial().extend({quantity:z.union([z.number(),z.string()]),productId:z.string().min(1),width:numeric,height:numeric,parentLineItemId:text}).strict();
  async function prepareLineAdd(a:ReturnType<typeof quoteRequestActor>,id:string,lineItem:any,executor?:StaffOperationTransaction){
      const {organizationId,userId}=a;
      const quote=await lineScope(a,id,executor);
      const requestedParentLineItemId = typeof lineItem.parentLineItemId === "string" && lineItem.parentLineItemId.trim()
        ? lineItem.parentLineItemId.trim()
        : null;
      if (requestedParentLineItemId) {
        const [parent] = await db.select({ id: quoteLineItems.id, lineItemRole: quoteLineItems.lineItemRole })
          .from(quoteLineItems)
          .where(and(eq(quoteLineItems.id, requestedParentLineItemId), eq(quoteLineItems.quoteId, id)))
          .limit(1);
        if (!parent || parent.lineItemRole === "child") {
          throw new StaffOperationError(400,'Child items must belong to a parent line item on this quote.');
        }
      }

      // Validate required fields for pricing
      if (!lineItem.productId || lineItem.quantity == null) {
        throw new StaffOperationError(400,'Missing required fields: productId, quantity');
      }

      const productForMeasurement = await storage.getProductById(organizationId, lineItem.productId);
      if (!productForMeasurement) throw new StaffOperationError(404,'Product not found');
      const { widthIn, heightIn } = dimensionsForProductPricing(productForMeasurement, lineItem.width, lineItem.height);
      if (!Number.isFinite(widthIn) || widthIn <= 0 || !Number.isFinite(heightIn) || heightIn <= 0) {
        throw new StaffOperationError(400,'width and height must be positive for this product');
      }

      // Server-authoritative PBV2 pricing - call PricingService directly
      const { priceLineItem } = await import("../services/pricing/PricingService");

      const pricingResult = await priceLineItem({
        organizationId,
        productId: lineItem.productId,
        quantity: parseInt(lineItem.quantity),
        widthIn,
        heightIn,
        pbv2ExplicitSelections: lineItem.optionSelectionsJson?.selected || {},
        pbv2TreeVersionIdOverride: undefined, // Always use active tree for new line items
      });

      // Structured logging for PBV2 pricing persistence
      console.log(`[PBV2_PRICE_PERSIST] quoteId=${id} treeVersionId=${pricingResult.pbv2TreeVersionId} totalCents=${pricingResult.lineTotalCents} pricedAt=${new Date().toISOString()}`);

      const allowedStatus = ["draft", "active", "canceled"];
      const incomingStatus = allowedStatus.includes(lineItem.status) ? lineItem.status : "active";
      const workflowDefaults = getProductWorkflowDefaults(productForMeasurement);
      const requestedRequiresDesign = typeof lineItem.requiresDesign === "boolean" ? lineItem.requiresDesign : undefined;
      const requestedRequiresPrepress = typeof lineItem.requiresPrepress === "boolean" ? lineItem.requiresPrepress : undefined;
      const requestedRequiresProofApproval = typeof lineItem.requiresProofApproval === "boolean" ? lineItem.requiresProofApproval : undefined;

      const validatedLineItem = {
        productId: lineItem.productId,
        productName: lineItem.productName || "New Item",
        variantId: lineItem.variantId || null,
        variantName: lineItem.variantName || null,
        productType: lineItem.productType || 'wide_roll',
        status: incomingStatus,
        // The PBV2 evaluator receives neutral 1 x 1 geometry for quantity-only
        // products; quote data does not persist that fictional finished size.
        width: productForMeasurement.measurementMode === "quantity_only" || productForMeasurement.pricingProfileKey === "fee" ? 0 : widthIn,
        height: productForMeasurement.measurementMode === "quantity_only" || productForMeasurement.pricingProfileKey === "fee" ? 0 : heightIn,
        quantity: parseInt(lineItem.quantity),
        specsJson: lineItem.specsJson || null,
        optionSelectionsJson: lineItem.optionSelectionsJson ?? null,
        // PBV2 snapshot fields (server-authoritative from PricingService)
        pbv2TreeVersionId: pricingResult.pbv2TreeVersionId,
        pbv2SnapshotJson: pricingResult.pbv2SnapshotJson,
        pricedAt: new Date(),
        selectedOptions: pricingResult.pbv2SnapshotJson.selectedOptions || [],
        linePrice: pricingResult.lineTotalCents / 100, // Convert cents to dollars
        formulaLinePrice: null,
        priceOverride: null,
        priceBreakdown: {
          basePrice: pricingResult.breakdown.baseCents / 100,
          optionsPrice: pricingResult.breakdown.optionsCents / 100,
          total: pricingResult.lineTotalCents / 100,
          formula: "",
          nestingDetails: pricingResult.breakdown.nestingDetails ?? null,
          pricingMethod: pricingResult.breakdown.pricingMethod,
        },
        displayOrder: lineItem.displayOrder || 0,
        isTemporary: false,
        description: lineItem.description ?? null,
        productionNotes: lineItem.productionNotes ?? null,
        // Canonical routing intent (migration 0015)
        requiresDesign: requestedRequiresDesign ?? workflowDefaults.requiresDesign ?? false,
        requiresPrepress: requestedRequiresPrepress ?? workflowDefaults.requiresPrepress ?? null,
        requiresProofApproval: requestedRequiresProofApproval,
        parentLineItemId: requestedParentLineItemId,
        lineItemRole: requestedParentLineItemId ? "child" as const : "standalone" as const,
      };

      return {quote,validatedLineItem,async apply(tx:StaffOperationTransaction){
        let proofManuallyOverridden = false;
        const createdLineItem = await new QuotesRepository(tx).addLineItem(id, validatedLineItem, {
          automaticProofDefault: workflowDefaults.requiresProofApproval,
          onProofOverride: () => { proofManuallyOverridden = true; },
        });
        if (requestedParentLineItemId) {
          const [parent] = await tx.select().from(quoteLineItems).where(eq(quoteLineItems.id, requestedParentLineItemId)).limit(1);
          if (parent?.lineItemRole === "parent") {
            await recalculateQuoteBundleParent(requestedParentLineItemId, tx);
          }
        }
        if (proofManuallyOverridden) {
          await createProofApprovalManualOverrideAuditLog({
            organizationId,
            userId,
            userName:a.email,
            executor: tx,
            entityType: "quote_line_item",
            entityId: String(createdLineItem.id),
            entityName: (createdLineItem as any).productName ?? null,
          });
        }
        await refreshQuoteAggregateTotals(organizationId, id, tx);
        return createdLineItem;
      }};
  }
  const addLine=defineStaffProtected({id:'quotes.line_add',version:'1',description:'Price and add a line to an editable quote.',transports:[{method:'POST',path:'/api/quotes/:id/line-items'}],effects:['Add a priced quote line, apply proof defaults and recalculate totals'],available:()=>true,authorize:()=>{},input:quoteTarget.extend({line:addFields}),
    async preview(a,i,tx){const p=await prepareLineAdd(a,i.quoteId,i.line,tx);const {pricedAt,pbv2SnapshotJson,...details}=p.validatedLineItem;return {summary:`Add ${details.productName} to quote ${p.quote.quoteNumber}`,revision:String(p.quote.revision),details:projectQuoteRow(details)};},
    async execute(a,i,tx){const p=await prepareLineAdd(a,i.quoteId,i.line,tx);return projectQuoteRow(enrichLineItemWithEffectivePricing(await p.apply(tx) as any));},
  });operations.register(addLine);
  app.post("/api/quotes/:id/line-items", isAuthenticated, tenantContext, async (req:any,res)=>{
    try{const a=quoteRequestActor(req),id=req.params.id,input={quoteId:id,line:addFields.strip().parse(req.body)};
      if(!await storage.getQuoteById(a.organizationId,id,internalQuoteRole(a.organizationRole)?undefined:a.userId))throw new StaffOperationError(404,'Quote not found');
      const scope=prepareLineCreateRequest({organizationId:a.organizationId,actorUserId:a.userId,documentType:'quote',documentId:id},req.header('Idempotency-Key'),req.body);
      const result=await runLineCreateRequest(scope,async tx=>a.organizationRole?await operations.execute(addLine.id,a,input,tx) as {id:string}:await addLine.execute(a,input,tx) as {id:string});
      res.json(projectQuoteRow(enrichLineItemWithEffectivePricing(result.line as any)));
    } catch (error) {
      if(error instanceof StaffOperationError || error instanceof z.ZodError)return res.status(error instanceof StaffOperationError?error.status:400).json({message:error.message});
      if ((error as any)?.statusCode) return res.status((error as any).statusCode).json({ message: (error as any).message, code: (error as any).code });
      console.error("Error adding line item:", error);
      if ((error as any)?.code === "PRODUCT_PRICE_NOT_CONFIGURED") {
        return res.status(422).json({ message: (error as any).message, code: "PRODUCT_PRICE_NOT_CONFIGURED" });
      }
      if ((error as any)?.code === "PBV2_FORMULA_ERROR") {
        return res.status(422).json({
          message: (error as any).message,
          code: "PBV2_FORMULA_ERROR",
          details: (error as any).details ?? [],
          debug: (error as any).debug,
        });
      }
      res.status(500).json({ message: "Failed to add line item", error: (error as Error).message });
    }
  });

  // One-level bundle operations. The wrapper uses the first selected product only
  // to satisfy the historical non-null product FK; it is explicitly non-production.
  const bundleCreateInput = quoteTarget.extend({
        lineItemIds: z.array(z.string().min(1)).min(2),
        name: z.string().trim().min(1).max(255),
        description: z.string().trim().max(2000).optional().nullable(),
        childDisplayMode: z.enum(["hidden", "visible_summary", "visible_detail"]).default("hidden"),
      });
  async function bundlePreview(a:ReturnType<typeof quoteRequestActor>,i:{quoteId:string},tx?:StaffOperationTransaction){const {quote,lines}=await lineSnapshot(a,i,tx,true);return {summary:`Update bundle on quote ${quote.quoteNumber}`,revision:String(quote.revision),details:{...i,before:lines.map(l=>({id:l.id,role:l.lineItemRole,parent:l.parentLineItemId,price:l.linePrice,name:l.productName,mode:l.parentPriceMode}))}};}
  const groupLines=defineStaffProtected({id:'quotes.bundle_create',version:'1',input:bundleCreateInput,description:'Group standalone quote lines into a bundle.',effects:['Create a priced bundle parent, group its children and record the audit'],transports:[{method:'POST',path:'/api/quotes/:id/line-item-bundles'}],available:()=>true,authorize:()=>{},preview:bundlePreview,async execute(a,payload,tx){const {quoteId}=payload,organizationId=a.organizationId;
      if (new Set(payload.lineItemIds).size !== payload.lineItemIds.length) {
        throw new StaffOperationError(400,'A bundle cannot contain the same line item twice.');
      }
      await lineScope(a,quoteId,tx,true);
        const selected = await tx.select().from(quoteLineItems).where(and(
          eq(quoteLineItems.quoteId, quoteId),
          inArray(quoteLineItems.id, payload.lineItemIds),
        ));
        if (selected.length !== payload.lineItemIds.length) {
          throw Object.assign(new Error("Every selected line item must belong to this quote."), { statusCode: 400 });
        }
        if (selected.some((line) => line.lineItemRole !== "standalone" || line.parentLineItemId)) {
          throw Object.assign(new Error("Only standalone line items can be grouped. Remove existing bundle membership first."), { statusCode: 409 });
        }
        const source = selected[0];
        const pricing = parentBundlePricingUpdate({ parentPriceMode: "sum_children" } as any, selected as any);
        const [parent] = await tx.insert(quoteLineItems).values({
          quoteId,
          productId: source.productId,
          productName: payload.name,
          variantId: null,
          variantName: null,
          productType: source.productType,
          width: source.width,
          height: source.height,
          quantity: 1,
          specsJson: payload.description ? { bundleDescription: payload.description } : null,
          pbv2TreeVersionId: source.pbv2TreeVersionId,
          pbv2SnapshotJson: source.pbv2SnapshotJson,
          pricedAt: new Date(),
          selectedOptions: [],
          linePrice: pricing.totalPrice.toFixed(2),
          formulaLinePrice: pricing.totalPrice.toFixed(2),
          priceOverride: null,
          priceBreakdown: { basePrice: pricing.totalPrice, optionsPrice: 0, total: pricing.totalPrice, formula: "bundle" },
          materialUsages: [],
          taxAmount: "0",
          isTaxableSnapshot: selected.some((line) => line.isTaxableSnapshot !== false),
          displayOrder: Math.min(...selected.map((line) => line.displayOrder)),
          isTemporary: false,
          description: payload.description ?? null,
          requiresDesign: false,
          requiresDesignSnapshot: false,
          requiresPrepress: false,
          requiresProofApproval: false,
          lineItemRole: "parent",
          childDisplayMode: payload.childDisplayMode,
          parentPriceMode: "sum_children",
          childCalculatedTotalCents: pricing.childCalculatedTotalCents,
        } as any).returning();
        await tx.update(quoteLineItems).set({
          parentLineItemId: parent.id,
          lineItemRole: "child",
        }).where(inArray(quoteLineItems.id, payload.lineItemIds));
      const result=parent;
      await refreshQuoteAggregateTotals(organizationId,quoteId,tx);
      await tx.insert(auditLogs).values({
        organizationId,
        userId:a.userId,userName:a.email,
        actionType: "CREATE",
        entityType: "quote_line_item_bundle",
        entityId: result.id,
        entityName: result.productName,
        description: `Grouped ${payload.lineItemIds.length} quote line items`,
        newValues: { childCount: payload.lineItemIds.length, childDisplayMode: payload.childDisplayMode },
      } as any);
      return projectQuoteRow(result);
  }});operations.register(groupLines);
  app.post("/api/quotes/:id/line-item-bundles", isAuthenticated, tenantContext, async (req:any,res)=>{
    try{return res.status(201).json(await lineTransport(groupLines,req,{...req.body,quoteId:req.params.id}));
    } catch (error: any) {
      if (error instanceof z.ZodError) return res.status(400).json({ message: fromZodError(error).message });
      return res.status(error.status??error?.statusCode ?? 500).json({ message: error?.message ?? "Failed to create line item bundle" });
    }
  });

  const bundlePatchInput=quoteTarget.extend({ parentId:z.string().min(1),
        name: z.string().trim().min(1).max(255).optional(),
        description: z.string().trim().max(2000).nullable().optional(),
        childDisplayMode: z.enum(["hidden", "visible_summary", "visible_detail"]).optional(),
        parentPriceMode: z.enum(["sum_children", "manual_override"]).optional(),
        manualPriceCents: z.number().int().min(0).optional(),
      });
  const updateBundle=defineStaffProtected({id:'quotes.bundle_update',version:'1',input:bundlePatchInput,description:'Edit bundle price, name and child display.',effects:['Update bundle fields and refresh totals'],transports:[{method:'PATCH',path:'/api/quotes/:id/line-item-bundles/:parentId'}],available:()=>true,authorize:()=>{},preview:bundlePreview,async execute(a,payload,db){const organizationId=a.organizationId;
      if (payload.parentPriceMode === "manual_override" && payload.manualPriceCents === undefined) {
        throw new StaffOperationError(400,'manualPriceCents is required for a manual bundle price.');
      }
      await lineScope(a,payload.quoteId,db,true);
      const [parent] = await db.select().from(quoteLineItems).where(and(
        eq(quoteLineItems.id,payload.parentId),eq(quoteLineItems.quoteId,payload.quoteId),
      )).limit(1);
      if (!parent || parent.lineItemRole !== "parent") throw new StaffOperationError(404,'Bundle parent not found');
      const update: any = {};
      if (payload.name !== undefined) update.productName = payload.name;
      if (payload.description !== undefined) { update.description = payload.description; update.specsJson = { ...((parent as any).specsJson ?? {}), bundleDescription: payload.description }; }
      if (payload.childDisplayMode !== undefined) update.childDisplayMode = payload.childDisplayMode;
      if (payload.parentPriceMode !== undefined) update.parentPriceMode = payload.parentPriceMode;
      if (payload.parentPriceMode === "manual_override") {
        update.linePrice = (payload.manualPriceCents! / 100).toFixed(2);
        update.formulaLinePrice = update.linePrice;
        update.overridePriceCents = payload.manualPriceCents;
      }
      const [updated] = await db.update(quoteLineItems).set(update).where(eq(quoteLineItems.id, parent.id)).returning();
      if (updated?.parentPriceMode === "sum_children") await recalculateQuoteBundleParent(updated.id,db);
      await refreshQuoteAggregateTotals(organizationId,payload.quoteId,db);
      return projectQuoteRow(updated);
  }});operations.register(updateBundle);
  app.patch("/api/quotes/:id/line-item-bundles/:parentId", isAuthenticated, tenantContext, async(req:any,res)=>{
    try{return res.json(await lineTransport(updateBundle,req,{...req.body,quoteId:req.params.id,parentId:req.params.parentId}));
    } catch (error: any) {
      if (error instanceof z.ZodError) return res.status(400).json({ message: fromZodError(error).message });
      return res.status(error.status??500).json({ message: error?.message ?? "Failed to update bundle" });
    }
  });

  const ungroupLine=defineStaffProtected({id:'quotes.bundle_unlink',version:'1',input:quoteTarget.extend({parentId:z.string().min(1),childId:z.string().min(1)}),description:'Remove a child from its bundle.',effects:['Unlink the child, remove an empty parent or recalculate bundle totals'],available:()=>true,authorize:()=>{},transports:[{method:'DELETE',path:'/api/quotes/:id/line-item-bundles/:parentId/children/:childId'}],preview:bundlePreview,async execute(a,{quoteId,parentId,childId},db){const organizationId=a.organizationId;await lineScope(a,quoteId,db,true);
      const [child] = await db.select({ id: quoteLineItems.id }).from(quoteLineItems).where(and(
        eq(quoteLineItems.id, childId), eq(quoteLineItems.quoteId, quoteId), eq(quoteLineItems.parentLineItemId, parentId),
      )).limit(1);
      if (!child) throw new StaffOperationError(404,'Bundle child not found');
      await db.update(quoteLineItems).set({ parentLineItemId: null, lineItemRole: "standalone" }).where(eq(quoteLineItems.id, childId));
      const remaining = await db.select({ id: quoteLineItems.id }).from(quoteLineItems).where(eq(quoteLineItems.parentLineItemId, parentId));
      if (remaining.length === 0) await db.delete(quoteLineItems).where(eq(quoteLineItems.id, parentId));
      else await recalculateQuoteBundleParent(parentId,db);
      await refreshQuoteAggregateTotals(organizationId,quoteId,db);
      return {success:true};
  }});operations.register(ungroupLine);
  app.delete("/api/quotes/:id/line-item-bundles/:parentId/children/:childId", isAuthenticated, tenantContext, async(req:any,res)=>{
    try{return res.json(await lineTransport(ungroupLine,req,{quoteId:req.params.id,parentId:req.params.parentId,childId:req.params.childId}));
    } catch (error: any) {
      return res.status(error.status??500).json({ message: error?.message ?? "Failed to remove bundle child" });
    }
  });

  // Create a TEMPORARY line item not yet tied to a saved quote
  // Used by the quote editor when working on a new quote or when
  // we want a lineItemId immediately for artwork uploads.
  app.post("/api/line-items/temp", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ message: "Missing organization context" });
      const userId = getUserId(req.user);
      if (!userId) {
        return res.status(401).json({ message: "Unauthorized" });
      }

      const createScope = prepareLineCreateRequest({ organizationId, actorUserId: userId, documentType: "quote_draft", documentId: userId }, req.header("Idempotency-Key"), req.body);
      const replay = await readLineCreateResult(createScope);
      if (replay) return res.json({ success: true, data: enrichLineItemWithEffectivePricing(replay as any) });
      const {
        productId,
        productName,
        variantId,
        variantName,
        productType,
        width,
        height,
        quantity,
        specsJson,
        optionSelectionsJson,
        displayOrder,
        description,
      } = req.body;

      if (!productId || typeof productId !== "string") {
        return res.status(400).json({ message: "productId is required for temporary line items" });
      }

      const productForMeasurement = await storage.getProductById(organizationId, productId);
      if (!productForMeasurement) return res.status(404).json({ message: "Product not found" });
      const { widthIn: widthNum, heightIn: heightNum } = dimensionsForProductPricing(productForMeasurement, width, height);
      const quantityNum = quantity != null ? Number(quantity) : 1;

      if (!Number.isFinite(widthNum) || widthNum <= 0 || !Number.isFinite(heightNum) || heightNum <= 0) {
        return res.status(400).json({ message: "Invalid dimensions for pricing" });
      }

      // Server-authoritative PBV2 pricing - call PricingService directly
      const { priceLineItem } = await import("../services/pricing/PricingService");

      const pricingResult = await priceLineItem({
        organizationId,
        productId,
        quantity: quantityNum,
        widthIn: widthNum,
        heightIn: heightNum,
        pbv2ExplicitSelections: optionSelectionsJson?.selected || {},
        pbv2TreeVersionIdOverride: undefined, // Always use active tree
      });

      // Structured logging for PBV2 pricing persistence
      console.log(`[PBV2_PRICE_PERSIST] tempLineItem treeVersionId=${pricingResult.pbv2TreeVersionId} totalCents=${pricingResult.lineTotalCents} pricedAt=${new Date().toISOString()}`);

      const validatedLineItem = {
        productId,
        productName: productName || "New Item (Select Product)",
        description: description ?? null,
        variantId: variantId || null,
        variantName: variantName || null,
        productType: productType || "wide_roll",
        width: productForMeasurement.measurementMode === "quantity_only" || productForMeasurement.pricingProfileKey === "fee" ? 0 : widthNum,
        height: productForMeasurement.measurementMode === "quantity_only" || productForMeasurement.pricingProfileKey === "fee" ? 0 : heightNum,
        quantity: quantityNum,
        specsJson: specsJson || null,
        optionSelectionsJson: optionSelectionsJson ?? null,
        // PBV2 snapshot fields (server-authoritative from PricingService)
        pbv2TreeVersionId: pricingResult.pbv2TreeVersionId,
        pbv2SnapshotJson: pricingResult.pbv2SnapshotJson,
        pricedAt: new Date(),
        selectedOptions: pricingResult.pbv2SnapshotJson.selectedOptions || [],
        linePrice: pricingResult.lineTotalCents / 100, // Convert cents to dollars
        formulaLinePrice: null,
        priceOverride: null,
        priceBreakdown: {
          basePrice: pricingResult.breakdown.baseCents / 100,
          optionsPrice: pricingResult.breakdown.optionsCents / 100,
          total: pricingResult.lineTotalCents / 100,
          formula: "",
          nestingDetails: pricingResult.breakdown.nestingDetails ?? null,
          pricingMethod: pricingResult.breakdown.pricingMethod,
        },
        displayOrder: typeof displayOrder === "number" ? displayOrder : 0,
      };

      const result = await runLineCreateRequest(createScope, (tx) => new QuotesRepository(tx).createTemporaryLineItem(
        organizationId,
        userId,
        validatedLineItem
      ));

      res.json({ success: true, data: enrichLineItemWithEffectivePricing(result.line as any) });
    } catch (error) {
      if ((error as any)?.statusCode) return res.status((error as any).statusCode).json({ message: (error as any).message, code: (error as any).code });
      console.error("Error creating temporary line item:", error);
      if ((error as any)?.code === "PRODUCT_PRICE_NOT_CONFIGURED") {
        return res.status(422).json({ message: (error as any).message, code: "PRODUCT_PRICE_NOT_CONFIGURED" });
      }
      if ((error as any)?.code === "PBV2_FORMULA_ERROR") {
        return res.status(422).json({
          message: (error as any).message,
          code: "PBV2_FORMULA_ERROR",
          details: (error as any).details ?? [],
          debug: (error as any).debug,
        });
      }
      res.status(500).json({ message: "Failed to create temporary line item", error: (error as Error).message });
    }
  });

  const targetLine=quoteTarget.extend({lineItemId:z.string().min(1)});
  async function lineScope(a:ReturnType<typeof quoteRequestActor>,id:string,tx?:StaffOperationTransaction,tenantWide=false){
    const query=(tx??db).select().from(quotes).where(and(eq(quotes.organizationId,a.organizationId),eq(quotes.id,id),tenantWide||internalQuoteRole(a.organizationRole)?undefined:eq(quotes.userId,a.userId))).limit(1);
    const [q]=await(tx?query.for('update'):query);
    if(!q)throw new StaffOperationError(404,'Quote not found');
    if(isQuoteLocked(getQuoteWorkflowState(q)))throw new StaffOperationError(409,'Quote is locked');
    return q;
  }
  async function lineSnapshot(a:ReturnType<typeof quoteRequestActor>,i:{quoteId:string;lineItemId?:string},tx?:StaffOperationTransaction,tenantWide=false){
    const quote=await lineScope(a,i.quoteId,tx,tenantWide);
    const query=(tx??db).select().from(quoteLineItems).where(eq(quoteLineItems.quoteId,i.quoteId)).orderBy(quoteLineItems.displayOrder,quoteLineItems.id);
    const lines=await(tx?query.for('update'):query);
    if(i.lineItemId&&!lines.some(l=>l.id===i.lineItemId))throw new StaffOperationError(404,'Line item not found');
    return {quote,lines};
  }
  const parentLine=defineStaffProtected({id:'quotes.line_parent',input:targetLine.extend({parentLineItemId:z.string().min(1).nullable()}),version:'1',transports:[{method:'PATCH',path:'/api/quotes/:id/line-items/:lineItemId/parent'}],available:()=>true,description:'Change the parent of a quote line.',effects:['Update the line hierarchy and affected bundle totals','Record the parent change'],authorize:()=>{},
    async preview(a,i,tx){const {quote,lines}=await lineSnapshot(a,i,tx,true);assertValidParentLink(lines as any,i.lineItemId,i.parentLineItemId);return {summary:'Change quote line parent',revision:String(quote.revision),details:{...i,lines:lines.map(l=>({id:l.id,parent:l.parentLineItemId,price:l.linePrice}))}};},
    async execute(a,i,db){const {lines}=await lineSnapshot(a,i,db,true),{quoteId,lineItemId:childId,parentLineItemId}=i,organizationId=a.organizationId;
      assertValidParentLink(lines as any, childId, parentLineItemId);
      const child = lines.find((line) => line.id === childId)!;
      const priorParentId = child.parentLineItemId ? String(child.parentLineItemId) : null;
      if (priorParentId === parentLineItemId) return { success: true, data: child };
      const [updated] = await db.update(quoteLineItems).set({
        parentLineItemId,
        lineItemRole: parentLineItemId ? "child" : "standalone",
      }).where(eq(quoteLineItems.id, childId)).returning();
      for (const parentId of Array.from(new Set([priorParentId, parentLineItemId].filter(Boolean) as string[]))) {
        await recalculateQuoteBundleParent(parentId,db);
      }
      await refreshQuoteAggregateTotals(organizationId, quoteId,db);
      await db.insert(auditLogs).values({
        organizationId, userId:a.userId, userName:a.email,
        actionType: parentLineItemId ? "QUOTE_LINE_ITEM_PARENT_LINKED" : "QUOTE_LINE_ITEM_PARENT_UNLINKED",
        entityType: "quote_line_item", entityId: childId, entityName: child.productName,
        description: parentLineItemId ? "Quote line item linked to a parent line item." : "Quote line item unlinked from its parent.",
        newValues: { parentLineItemId }, oldValues: { parentLineItemId: priorParentId },
      } as any);
      return { success:true,data:updated };
    }});
  const reorderLine=defineStaffProtected({id:'quotes.line_order',version:'1',input:quoteTarget.extend({orderedIds:z.array(z.string().min(1)).min(1),expectedIds:z.array(z.string().min(1)).min(1)}),description:'Reorder an editable quote without changing prices.',transports:[{method:'PATCH',path:'/api/quotes/:id/line-items/order'}],available:()=>true,authorize:()=>{},effects:['Change display order only'],async preview(a,i,tx){const {quote,lines}=await lineSnapshot(a,i,tx);return {summary:'Reorder quote lines',revision:String(quote.revision),details:{before:lines.map(l=>l.id),after:i.orderedIds}};},async execute(a,i,tx){return {success:true,data:await persistQuoteLineOrder(tx as unknown as typeof db,{...i,organizationId:a.organizationId,userId:internalQuoteRole(a.organizationRole)?undefined:a.userId})};}});
  operations.register(parentLine);operations.register(reorderLine);
  async function lineTransport(op:any,req:any,input:any){const a=quoteRequestActor(req);return db.transaction(async tx=>{if(a.organizationRole)return operations.execute(op.id,a,input,tx);const i=op.input.parse(input);await op.authorize(a,i,tx);return op.execute(a,i,tx);});}
  app.patch('/api/quotes/:id/line-items/:lineItemId/parent',isAuthenticated,tenantContext,async(req:any,res)=>{try{return res.json(await lineTransport(parentLine,req,{parentLineItemId:req.body.parentLineItemId,quoteId:req.params.id,lineItemId:req.params.lineItemId}));}catch(e:any){return res.status(e.status??e.statusCode??400).json({message:e.message});}});

  app.patch("/api/quotes/:id/line-items/order", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ message: "Missing organization context" });
      const userId = getUserId(req.user);
      const internal = ['owner', 'admin', 'manager', 'employee'].includes(normalizeRole(req.actorOrgRole ?? req.orgRole));
      if (!internal && !userId) return res.status(403).json({ message: "Not authorized" });
      const body = z.object({ orderedIds: z.array(z.string().min(1)).min(1), expectedIds: z.array(z.string().min(1)).min(1) }).strict().parse(req.body);
      return res.json(await lineTransport(reorderLine,req,{quoteId:req.params.id,...body}));
    } catch (error: any) {
      return res.status(error instanceof z.ZodError ? 400 : error.status??error?.statusCode ?? 500).json({ message: error?.message ?? "Unable to save Quote line order" });
    }
  });

  const patchFields=editLine.partial().extend({productName:text,isTemporary:z.boolean().optional(),width:numeric,height:numeric,quantity:numeric,overrideAt:text}).strict();
  async function prepareLinePatch(a:ReturnType<typeof quoteRequestActor>,id:string,lineItemId:string,lineItem:any,tx?:StaffOperationTransaction){
      const {organizationId,userId}=a;
      const {quote,lines}=await lineSnapshot(a,{quoteId:id,lineItemId},tx);
      const updateData: any = {};
      const allowedStatus = ["draft", "active", "canceled"];

      const currentLineItem:any=lines.find(l=>l.id===lineItemId)!;

      // Check if pricing-relevant fields actually changed (require repricing).
      // Editor hydration/save payloads include pricing fields even when unchanged;
      // presence alone must not force a reprice with incomplete option state.
      const pricingFieldPresent =
        lineItem.productId !== undefined ||
        lineItem.width !== undefined ||
        lineItem.height !== undefined ||
        lineItem.quantity !== undefined ||
        lineItem.optionSelectionsJson !== undefined;
      const pricingFieldsChanged = pricingFieldPresent
        ? haveLineItemPricingDriversChanged({
            existingLineItem: currentLineItem,
            incomingUpdate: lineItem,
            pbv2ExplicitSelections: lineItem.optionSelectionsJson?.selected,
          })
        : false;

      let repricedBaseTotalCents: number | null = null;
      let pricingProduct: Awaited<ReturnType<typeof storage.getProductById>> | null = null;
      if (pricingFieldsChanged) {
        // Server-authoritative repricing when pricing inputs change
        const { priceLineItem } = await import("../services/pricing/PricingService");
        const pricingProductId = lineItem.productId ?? currentLineItem.productId;
        pricingProduct = pricingProductId ? await storage.getProductById(organizationId, pricingProductId) : null;
        if (!pricingProduct) throw new StaffOperationError(404,'Product not found');
        const pricingDimensions = dimensionsForProductPricing(
          pricingProduct,
          lineItem.width !== undefined ? lineItem.width : currentLineItem.width,
          lineItem.height !== undefined ? lineItem.height : currentLineItem.height,
        );
        if (!Number.isFinite(pricingDimensions.widthIn) || pricingDimensions.widthIn <= 0 || !Number.isFinite(pricingDimensions.heightIn) || pricingDimensions.heightIn <= 0) {
          throw new StaffOperationError(400,'width and height must be positive for this product');
        }

        const pricingResult = await priceLineItem({
          organizationId,
          productId: pricingProductId,
          quantity: lineItem.quantity !== undefined ? parseInt(lineItem.quantity) : currentLineItem.quantity,
          widthIn: pricingDimensions.widthIn,
          heightIn: pricingDimensions.heightIn,
          pbv2ExplicitSelections: lineItem.optionSelectionsJson?.selected || currentLineItem.optionSelectionsJson?.selected || {},
          pbv2TreeVersionIdOverride: undefined, // Always reprice with active tree
          ...(skipsRequiredPrintOptionValidation(pricingProduct) &&
          hasExplicitPriceOverrideMetadata(lineItem) &&
          Number.isFinite(Number(lineItem.overridePriceCents))
            ? { overridePriceCents: Math.max(0, Math.round(Number(lineItem.overridePriceCents))) }
            : {}),
        });

        // Structured logging for PBV2 pricing persistence
        console.log(`[PBV2_PRICE_PERSIST] quoteId=${id} lineItemId=${lineItemId} treeVersionId=${pricingResult.pbv2TreeVersionId} totalCents=${pricingResult.lineTotalCents} pricedAt=${new Date().toISOString()}`);

        // Set server-authoritative PBV2 fields
        updateData.pbv2TreeVersionId = pricingResult.pbv2TreeVersionId;
        updateData.pbv2SnapshotJson = pricingResult.pbv2SnapshotJson;
        updateData.selectedOptions = pricingResult.pbv2SnapshotJson.selectedOptions || [];
        updateData.pricedAt = new Date();
        updateData.linePrice = pricingResult.lineTotalCents / 100;
        repricedBaseTotalCents = pricingResult.pricingOverrideApplied
          ? pricingResult.breakdown.baseCents
          : pricingResult.lineTotalCents;
        updateData.priceBreakdown = {
          basePrice: pricingResult.breakdown.baseCents / 100,
          optionsPrice: pricingResult.breakdown.optionsCents / 100,
          total: pricingResult.lineTotalCents / 100,
          formula: "",
          nestingDetails: pricingResult.breakdown.nestingDetails ?? null,
          pricingMethod: pricingResult.breakdown.pricingMethod,
        };
        updateData.formulaLinePrice = null;
        updateData.priceOverride = null;
        updateData.overridePriceCents = null;
        updateData.overrideAt = null;
        updateData.overrideByUserId = null;
        if (pricingProduct.measurementMode === "quantity_only" || pricingProduct.pricingProfileKey === "fee") {
          updateData.width = 0;
          updateData.height = 0;
        }
      }

      // Apply other field updates
      if (lineItem.productId !== undefined) updateData.productId = lineItem.productId;
      if (lineItem.productName) updateData.productName = lineItem.productName;
      if (lineItem.variantId !== undefined) updateData.variantId = lineItem.variantId;
      if (lineItem.variantName !== undefined) updateData.variantName = lineItem.variantName;
      if (lineItem.productType !== undefined) updateData.productType = lineItem.productType;
      if (lineItem.status !== undefined && allowedStatus.includes(lineItem.status)) updateData.status = lineItem.status;
      if (lineItem.width !== undefined && pricingProduct?.measurementMode !== "quantity_only" && pricingProduct?.pricingProfileKey !== "fee") updateData.width = parseFloat(lineItem.width);
      if (lineItem.height !== undefined && pricingProduct?.measurementMode !== "quantity_only" && pricingProduct?.pricingProfileKey !== "fee") updateData.height = parseFloat(lineItem.height);
      if (lineItem.quantity !== undefined) updateData.quantity = parseInt(lineItem.quantity);
      if (lineItem.optionSelectionsJson !== undefined) updateData.optionSelectionsJson = lineItem.optionSelectionsJson;
      // Existing-line sequence is owned exclusively by the atomic order endpoint.
      // Autosave payloads (including older clients) may carry a stale displayOrder.
      if (lineItem.isTemporary !== undefined) updateData.isTemporary = lineItem.isTemporary;
      // Line item enhancements (migrations 0039, 0040)
      if (lineItem.description !== undefined) updateData.description = lineItem.description;
      if (lineItem.productionNotes !== undefined) updateData.productionNotes = lineItem.productionNotes;
      const clearsPriceOverride =
        (lineItem as any).priceOverride === null ||
        (lineItem as any).priceOverrideMode === null ||
        (lineItem as any).overridePriceCents === null;
      const hasExplicitPriceOverride = hasExplicitPriceOverrideMetadata(lineItem);
      const hasMalformedPriceOverride =
        hasQuoteLineItemOverridePatch(lineItem) &&
        !clearsPriceOverride &&
        !hasExplicitPriceOverride &&
        ((lineItem as any).priceOverride !== undefined ||
          (lineItem as any).priceOverrideMode !== undefined ||
          (lineItem as any).priceOverrideValueCents !== undefined ||
          (lineItem as any).priceOverrideValuePercent !== undefined);

      if (hasMalformedPriceOverride) {
        throw Object.assign(new StaffOperationError(422,'Invalid price override payload'),{code:'INVALID_PRICE_OVERRIDE'});
      }

      if (clearsPriceOverride) {
        const overridePatch = buildQuoteLineItemPriceOverridePersistencePatch({
          existingLineItem: {
            ...currentLineItem,
            ...(pricingFieldsChanged
              ? {
                  linePrice: repricedBaseTotalCents !== null ? repricedBaseTotalCents / 100 : currentLineItem.linePrice,
                  priceBreakdown: updateData.priceBreakdown ?? currentLineItem.priceBreakdown,
                  pbv2SnapshotJson: updateData.pbv2SnapshotJson ?? currentLineItem.pbv2SnapshotJson,
                }
              : {}),
          },
          incomingUpdate: lineItem,
          baseCalculatedTotalCents: repricedBaseTotalCents,
        });
        updateData.specsJson = overridePatch.specsJson;
        updateData.linePrice = overridePatch.linePrice;
        updateData.formulaLinePrice = overridePatch.formulaLinePrice;
        updateData.priceBreakdown = {
          ...(updateData.priceBreakdown ?? overridePatch.priceBreakdown),
          total: overridePatch.linePrice,
        };
        updateData.overridePriceCents = null;
        updateData.overrideAt = null;
        updateData.overrideByUserId = null;
      } else if (hasExplicitPriceOverride) {
        delete updateData.priceOverride;
        const overridePatch = buildQuoteLineItemPriceOverridePersistencePatch({
          existingLineItem: {
            ...currentLineItem,
            ...(pricingFieldsChanged
              ? {
                  linePrice: repricedBaseTotalCents !== null ? repricedBaseTotalCents / 100 : currentLineItem.linePrice,
                  priceBreakdown: updateData.priceBreakdown ?? currentLineItem.priceBreakdown,
                  pbv2SnapshotJson: updateData.pbv2SnapshotJson ?? currentLineItem.pbv2SnapshotJson,
                }
              : {}),
          },
          incomingUpdate: lineItem,
          baseCalculatedTotalCents: repricedBaseTotalCents,
        });
        updateData.specsJson = overridePatch.specsJson;
        updateData.linePrice = overridePatch.linePrice;
        updateData.formulaLinePrice = overridePatch.formulaLinePrice;
        updateData.priceBreakdown = {
          ...(updateData.priceBreakdown ?? overridePatch.priceBreakdown),
          total: overridePatch.linePrice,
        };
        updateData.overridePriceCents = overridePatch.overridePriceCents;
        const incomingOverrideAt = coerceLineItemOverrideAt((lineItem as any).overrideAt);
        updateData.overrideAt = incomingOverrideAt === undefined ? new Date() : incomingOverrideAt;
        updateData.overrideByUserId = userId;
      }
      if ((lineItem as any).overrideReason !== undefined) updateData.overrideReason = (lineItem as any).overrideReason;
      if ((lineItem as any).overrideAt !== undefined && !clearsPriceOverride && !hasExplicitPriceOverride) {
        updateData.overrideAt = coerceLineItemOverrideAt((lineItem as any).overrideAt);
      }
      // Canonical routing intent (migration 0015)
      if (lineItem.requiresDesign !== undefined) updateData.requiresDesign = lineItem.requiresDesign === true;
      if (lineItem.requiresPrepress !== undefined) updateData.requiresPrepress = typeof lineItem.requiresPrepress === 'boolean' ? lineItem.requiresPrepress : null;
      const updatesProof = lineItem.requiresProofApproval !== undefined || lineItem.productId !== undefined;
      if (updatesProof) {
        updateData.requiresProofApproval = typeof lineItem.requiresProofApproval === "boolean" ? lineItem.requiresProofApproval : null;
      }

      if (Object.keys(updateData).length === 0) {
        throw new StaffOperationError(400,'No supported line item fields to update');
      }

      return {quote,currentLineItem,updateData,async apply(tx:StaffOperationTransaction){let proofManuallyOverridden = false;
      const updatedLineItem = updatesProof
        ? await new QuotesRepository(tx).updateLineItem(lineItemId, updateData, () => {
            proofManuallyOverridden = Boolean(currentLineItem.requiresProofApproval) || lineItem.productId !== undefined;
          })
        : await new QuotesRepository(tx).updateLineItem(lineItemId, updateData);
      if ((updatedLineItem as any).parentLineItemId) {
        await recalculateQuoteBundleParent(String((updatedLineItem as any).parentLineItemId),tx);
      }
      if (proofManuallyOverridden) {
        await createProofApprovalManualOverrideAuditLog({
          organizationId,
          userId,
          userName:a.email,executor:tx,
          entityType: "quote_line_item",
          entityId: String(updatedLineItem.id),
          entityName: (updatedLineItem as any).productName ?? null,
        });
      }
      await refreshQuoteAggregateTotals(organizationId,id,tx);
      return projectQuoteRow(updatedLineItem);
      }};
  }
  const patchLine=defineStaffProtected({id:'quotes.line_update',input:targetLine.extend({changes:patchFields}),version:'1',description:'Update a quote line using native PBV2 pricing, proof rules and override handling.',effects:['Update the selected line, recalculate bundle and quote totals, and audit proof overrides'],transports:[{method:'PATCH',path:'/api/quotes/:id/line-items/:lineItemId'}],available:()=>true,authorize:()=>{},
    async preview(a,i,tx){const p=await prepareLinePatch(a,i.quoteId,i.lineItemId,i.changes,tx);const {pricedAt,overrideAt,pbv2SnapshotJson,...changes}=p.updateData;return {revision:String(p.quote.revision),summary:`Update ${p.currentLineItem.productName}`,details:projectQuoteRow({quoteId:i.quoteId,lineId:i.lineItemId,before:p.currentLineItem,changes})};},
    async execute(a,i,tx){return (await prepareLinePatch(a,i.quoteId,i.lineItemId,i.changes,tx)).apply(tx);},
  });operations.register(patchLine);
  app.patch("/api/quotes/:id/line-items/:lineItemId", isAuthenticated, tenantContext, async (req: any, res) => {
    try {
      if(req.body.quoteId!==undefined&&req.body.quoteId!==req.params.id)throw new StaffOperationError(400,'Use a quote-scoped line edit');
      return res.json(await lineTransport(patchLine,req,{quoteId:req.params.id,lineItemId:req.params.lineItemId,changes:patchFields.strip().parse(req.body)}));
    } catch (error) {
      if(error instanceof StaffOperationError)return res.status(error.status).json({message:error.message,code:(error as any).code});
      console.error("[QUOTE_LINE_ITEM_PATCH_ERROR]", {
        quoteId:req.params.id,lineItemId:req.params.lineItemId,
        errorName: (error as any)?.name,
        errorCode: (error as any)?.code,
        errorMessage: (error as Error)?.message,
        errorStack: (error as Error)?.stack,
      });
      if ((error as any)?.code === "PBV2_FORMULA_ERROR") {
        return res.status(422).json({
          message: (error as any).message,
          code: "PBV2_FORMULA_ERROR",
          details: (error as any).details ?? [],
          debug: (error as any).debug,
        });
      }
      if ((error as any)?.code === "PRODUCT_PRICE_NOT_CONFIGURED") {
        return res.status(422).json({ message: (error as any).message, code: "PRODUCT_PRICE_NOT_CONFIGURED" });
      }
      if (error instanceof LineItemPriceOverrideValidationError) {
        return res.status(error.statusCode).json({
          message: error.message,
          code: "INVALID_PRICE_OVERRIDE",
        });
      }
      res.status(500).json({ message: "Failed to update line item" });
    }
  });

  const deleteLine=defineStaffProtected({id:'quotes.line_delete',input:targetLine,version:'1',description:'Remove a quote line and recalculate affected bundle and quote totals.',effects:['Delete the selected line and its empty bundle if applicable','Recalculate quote totals'],transports:[{method:'DELETE',path:'/api/quotes/:id/line-items/:lineItemId'}],available:()=>true,authorize:()=>{},
    async preview(a,i,tx){const {quote,lines}=await lineSnapshot(a,i,tx);return {revision:String(quote.revision),summary:'Delete quote line',details:{quoteId:quote.id,lines:lines.map(l=>({id:l.id,parent:l.parentLineItemId,product:l.productName,price:l.linePrice})),delete:i.lineItemId}};},
    async execute(a,i,db){const {lines}=await lineSnapshot(a,i,db);const {quoteId:id,lineItemId}=i,organizationId=a.organizationId;const existingLineItem=lines.find(l=>l.id===lineItemId)!;
      await new QuotesRepository(db).deleteLineItem(lineItemId);
      if ((existingLineItem as any)?.parentLineItemId) {
        const parentId = String((existingLineItem as any).parentLineItemId);
        const remaining = await db.select({ id: quoteLineItems.id }).from(quoteLineItems).where(eq(quoteLineItems.parentLineItemId, parentId));
        if (remaining.length === 0) await db.delete(quoteLineItems).where(eq(quoteLineItems.id, parentId));
        else await recalculateQuoteBundleParent(parentId,db);
      }
      await refreshQuoteAggregateTotals(organizationId,id,db);
      return {success:true};
    }});
  operations.register(deleteLine);
  app.delete("/api/quotes/:id/line-items/:lineItemId", isAuthenticated, tenantContext, async (req: any, res) => {
    try {return res.json(await lineTransport(deleteLine,req,{quoteId:req.params.id,lineItemId:req.params.lineItemId}));
    } catch (error) {
      if(error instanceof StaffOperationError)return res.status(error.status).json({message:error.message});
      console.error("Error deleting line item:", error);
      res.status(500).json({ message: "Failed to delete line item" });
    }
  });

  // ────────────────────────────────────────────────────────────────────────────
  // Admin Quote Routes
  // ────────────────────────────────────────────────────────────────────────────

  app.get("/api/admin/quotes", isAuthenticated, tenantContext, isAdmin, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ message: "Missing organization context" });
      const filters = {
        searchUser: req.query.searchUser as string | undefined,
        searchCustomer: req.query.searchCustomer as string | undefined,
        searchProduct: req.query.searchProduct as string | undefined,
        startDate: req.query.startDate as string | undefined,
        endDate: req.query.endDate as string | undefined,
        minQuantity: req.query.minQuantity as string | undefined,
        maxQuantity: req.query.maxQuantity as string | undefined,
      };

      const quotes = await operations.read(adminQuotes.id,staffActorFromRequest(req),filters);
      res.json(quotes);
    } catch (error) {
      if(error instanceof StaffOperationError)return res.status(error.status).json({message:error.message});
      console.error("Error fetching all quotes:", error);
      res.status(500).json({ message: "Failed to fetch quotes" });
    }
  });

  app.get("/api/admin/quotes/export", isAuthenticated, tenantContext, isAdmin, async (req: any, res) => {
    try {
      const organizationId = getRequestOrganizationId(req);
      if (!organizationId) return res.status(500).json({ message: "Missing organization context" });
      const actor=staffActorFromRequest(req);
      await operations.read(adminQuoteCsv.id,actor,{});
      const quotes = await operations.read(adminQuotes.id,actor,{}) as Awaited<ReturnType<typeof storage.getAllQuotes>>;

      const csvHeader = "Quote Date,Quote ID,User Email,Customer Name,Product,Variant,Width,Height,Quantity,Selected Options,Options Cost,Line Price,Quote Total\n";
      const csvRows: string[] = [];

      quotes.forEach(quote => {
        const date = new Date(quote.createdAt).toISOString().split('T')[0];
        const userEmail = quote.user.email || "N/A";
        const customerName = quote.customerName || "N/A";
        const quoteId = quote.id;
        const quoteTotal = parseFloat(quote.totalPrice).toFixed(2);

        // Each line item gets its own row
        quote.lineItems.forEach(lineItem => {
          const product = lineItem.productName;
          const variant = lineItem.variantName || "N/A";
          const width = lineItem.width;
          const height = lineItem.height;
          const quantity = lineItem.quantity;
          const linePrice = parseFloat(lineItem.linePrice).toFixed(2);

          // Format selected options for CSV
          let optionsText = "None";
          let optionsCost = "0.00";
          if (lineItem.selectedOptions && Array.isArray(lineItem.selectedOptions) && lineItem.selectedOptions.length > 0) {
            optionsText = lineItem.selectedOptions.map((opt: any) => {
              const value = typeof opt.value === 'boolean' ? (opt.value ? 'Yes' : 'No') : opt.value;
              const cost = opt.calculatedCost ?? 0;
              return `${opt.optionName}: ${value} (+$${cost.toFixed(2)})`;
            }).join('; ');

            const totalOptionsCost = lineItem.selectedOptions.reduce((sum: number, opt: any) => {
              return sum + (opt.calculatedCost ?? 0);
            }, 0);
            optionsCost = totalOptionsCost.toFixed(2);
          }

          csvRows.push(`${date},"${quoteId}","${userEmail}","${customerName}","${product}","${variant}",${width},${height},${quantity},"${optionsText}",${optionsCost},${linePrice},${quoteTotal}`);
        });
      });

      const csv = csvHeader + csvRows.join("\n");

      res.setHeader("Content-Type", "text/csv");
      res.setHeader("Content-Disposition", "attachment; filename=quotes-export.csv");
      res.send(csv);
    } catch (error) {
      if(error instanceof StaffOperationError)return res.status(error.status).json({message:error.message});
      console.error("Error exporting quotes:", error);
      res.status(500).json({ message: "Failed to export quotes" });
    }
  });
}
