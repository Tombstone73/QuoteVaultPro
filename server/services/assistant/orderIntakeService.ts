import { inboundOrdersRepository } from "../../storage/inboundOrders.repo";
import { printingNotation, printingSidesFromEvidence } from "@shared/printingSpecifications";
import { createHash } from "node:crypto";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import {
  assistantOrderIntakeSessions,
  auditLogs,
  customerContacts,
  customers,
  organizations,
  orders,
  pbv2TreeVersions,
  products,
  quotes,
  userOrganizations,
  type AssistantOrderIntakeSessionRow,
} from "@shared/schema";
import { db } from "../../db";
import { withOperationalEventScope } from '../operationalDependencyEvents';
import { storage } from "../../storage";
import { canonicalOrderOperations } from "../orders/canonicalOrderOperations";
import { calculateQuoteOrderTotals, getOrganizationTaxSettings } from "../../quoteOrderPricing";
import { resolveProductMeasurement } from "@shared/productMeasurementMode";
import { priceLineItem } from "../pricing/PricingService";
import { directOrderRequestText, isDirectOrderRequest, parseOrderQuantity } from "./orderIntakeParsing";
import { orderIntakePricingFailure } from "./orderIntakePricing";
import { acceptAssistantOrderDefaults, assistantOrderOptionQuestion, acceptsAssistantOrderDefaults, canonicalDefaultOrderSelections, isAssistantOrderOptionQuestion, orderIntakeOptionGroups, resolveAssistantOrderSelections, unresolvedAssistantOrderOptionGroups, type AssistantOrderOptionGroup, type AssistantOrderSelectionSource } from "./orderIntakeSelections";
import { fingerprintDirectOrderProposal } from "./orderProposalFingerprint";
import { purchaseOrderCorrection, purchaseOrderLineTotal, type PurchaseOrderPrice, type PurchaseOrderRequestedLine } from "./purchaseOrderCorrections";
import { hasAdminOrOwnerOperationalRole } from "@shared/roleAccess";
import { resolveLineItemEffectivePricing } from "@shared/lineItemPriceOverrides";
import { mergePricingIntoSpecsJson } from "../../lib/lineItemPricingPersistence";
import type { LineItemOptionSelectionsV2, OptionTreeV2 } from "@shared/optionTreeV2";
import { orderPreparationRequestSchema, type OrderPreparationHeader, type OrderPreparationLine, type OrderPreparationRequest } from "./orderPreparationContract";
import { normalizeDeadlineFields } from "../orderDeadlineService";
import { unsupportedPortalPricingFields } from "@shared/portalPermissions";
import { getPbv2SelectionKey, isPbv2QuestionNode } from "@shared/inboundOrderPbv2Options";

type DirectLine = {
  productId: string;
  productName: string;
  quantity: number;
  width: number;
  height: number;
  pbv2TreeVersionId: string;
  /** PBV2 defaults remain available for runtime visibility, never as implicit customer choices. */
  pbv2Selections: LineItemOptionSelectionsV2;
  pbv2SelectionSources?: Record<string, AssistantOrderSelectionSource>;
  versionCount?: number | null;
  entry?: OrderPreparationLine;
};
type PurchaseOrderSource = { attachmentId: string; fileName: string; poNumber: string; requestedDate: string | null; address: string | null; instructions: string | null; extractedFieldsVerified: boolean; warnings: string[]; linePricesCents: Array<number | null>; linePrices?: Array<PurchaseOrderPrice | null>; requestedLines?: PurchaseOrderRequestedLine[]; pricingChoice?: "canonical" | "po"; optionConflict?: string | null; optionConflictSelectionKeys?: string[] };
type DirectIntake = { kind: "direct"; customerId: string | null; customerName: string; contactId: string | null; dueDate: string | null; lines: DirectLine[]; purchaseOrder?: PurchaseOrderSource; header?: OrderPreparationHeader; preparationLines?: OrderPreparationLine[]; customerPoTotalCents?: number | null };
type ConversionIntake = { kind: "conversion"; quoteId: string; quoteNumber: string; dueDate: string | null };
type UpdateIntake = { kind: "update"; orderId: string; orderNumber: string; dueDate: string };
type Intake = DirectIntake | ConversionIntake | UpdateIntake;

export class AssistantOrderIntakeError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

// PostgreSQL JSONB reorders keys. Concurrency tokens must survive readback,
// while preserving explicit nulls (a deliberate clear) and array order.
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value, (_key, entry) =>
  entry && typeof entry === "object" && !Array.isArray(entry)
    ? Object.fromEntries(Object.keys(entry).sort().map(key => [key, entry[key]])) : entry)).digest("hex");
const normalized = (value: string) => value.trim().toLocaleLowerCase();
const selectedValuesForPricing = (selections: LineItemOptionSelectionsV2) => Object.fromEntries(
  Object.entries(selections.selected).map(([key, entry]) => [key, entry?.value])
);
const configuredSelectionsForPlan = (result: Awaited<ReturnType<typeof priceLineItem>>, line: DirectLine) => {
  const snapshot = result.pbv2SnapshotJson as any;
  const tree = snapshot.treeJson as OptionTreeV2 | null;
  const nodes = tree?.nodes ?? {};
  const selections: Array<{ groupId: string; groupLabel: string; valueId: string; valueLabel: string; source: "explicit" | "default_accepted" | "system" }> = (Array.isArray(snapshot.selectedOptions) ? snapshot.selectedOptions : []).flatMap((entry: any) => {
    const groupId = typeof entry?.optionId === "string" ? entry.optionId : null;
    if (!groupId) return [];
    const node = nodes[groupId];
    const valueId = entry?.value === undefined || entry?.value === null ? null : String(entry.value);
    if (!valueId) return [];
    const choice = Array.isArray(node?.choices) ? node.choices.find((candidate: any) => String(candidate?.value) === valueId) : null;
    return [{ groupId, groupLabel: String(node?.label ?? entry?.optionName ?? groupId), valueId, valueLabel: String(choice?.label ?? valueId), source: line.pbv2SelectionSources?.[String((node as any)?.input?.selectionKey ?? groupId)] ?? "system" }];
  });
  return selections.sort((left, right) => left.groupId.localeCompare(right.groupId) || left.valueId.localeCompare(right.valueId));
};
const parseDimensions = (message: string) => {
  const match = message.match(/(\d+(?:\.\d+)?)\s*(?:in(?:ches)?|\")?\s*(?:x|×)\s*(\d+(?:\.\d+)?)\s*(?:in(?:ches)?|\")?/i);
  return match ? { width: Number(match[1]), height: Number(match[2]) } : null;
};
const parseDueDate = (message: string) => {
  const match = message.match(/\bdue\s+(\d{4}-\d{2}-\d{2})\b/i);
  return match && !Number.isNaN(Date.parse(match[1])) ? new Date(`${match[1]}T00:00:00.000Z`).toISOString() : null;
};

function findNamed<T extends { id: string; name?: string | null; companyName?: string | null }>(message: string, rows: T[], field: "name" | "companyName") {
  const text = normalized(message);
  const matches = rows.filter((row) => typeof row[field] === "string" && text.includes(normalized(String(row[field]))))
    .sort((a, b) => String(b[field]).length - String(a[field]).length);
  return matches.length === 1 || (matches.length > 1 && String(matches[0][field]).length > String(matches[1][field]).length) ? matches[0] : null;
}

export type AssistantOrderCard = { kind: "order_intake_summary" | "missing_information" | "order_option_selection" | "action_proposal"; title: string; summary: string; sourceLinks: Array<{ label: string; href: string }>; plan?: Record<string, unknown>; details?: Record<string, unknown> };

/**
 * Server-owned conversational order proposals.  This intentionally persists
 * only record references and user intent; prices, tax, ownership, and the
 * explicit deferred-production policy are recalculated at planning/execution.
 */
export class OrderIntakeService {
  constructor(private readonly productLookup: Pick<typeof inboundOrdersRepository,"searchProductCandidates"> = inboundOrdersRepository) {}

  async inspectPreparation(input: { organizationId: string; userId: string; conversationId: string; sessionId?: string }) {
    const [session] = await db.select().from(assistantOrderIntakeSessions).where(and(
      eq(assistantOrderIntakeSessions.organizationId, input.organizationId), eq(assistantOrderIntakeSessions.userId, input.userId),
      eq(assistantOrderIntakeSessions.conversationId, input.conversationId),
      input.sessionId ? eq(assistantOrderIntakeSessions.id, input.sessionId) : sql`${assistantOrderIntakeSessions.status} in ('collecting', 'preview_ready')`,
    )).orderBy(desc(assistantOrderIntakeSessions.updatedAt)).limit(1);
    if (!session || !["collecting", "preview_ready"].includes(session.status)) return { proposal: null };
    const intake = session.intakeJson as Intake;
    const editableLines = intake.kind === "direct" ? (intake.preparationLines ?? intake.lines.map(line => ({ ...line.entry, productId: line.productId, quantity: line.quantity, width: line.width, height: line.height, optionSelections: selectedValuesForPricing(line.pbv2Selections) }))).map((line, index) => ({ index, ...line })) : [];
    return { sessionId: session.id, expectedIntakeVersion: hash(session.intakeJson), status: session.status, editableLines, proposal: session.intakeJson };
  }

  /** Source-independent preparation over the original conversational intake.
   * Saves intent only. Canonical services still own pricing and execution. */
  async prepareStructuredOrder(input: { organizationId: string; userId: string; conversationId: string; request: OrderPreparationRequest }) {
    const request = orderPreparationRequestSchema.parse(input.request);
    const prior = request.sessionId ? await this.load(input.organizationId, request.sessionId) : null;
    if (prior && (prior.userId !== input.userId || prior.conversationId !== input.conversationId || !["collecting", "preview_ready"].includes(prior.status) || hash(prior.intakeJson) !== request.expectedIntakeVersion))
      throw new AssistantOrderIntakeError("ORDER_PROPOSAL_STALE", "The pending Order changed. Inspect the latest preparation before correcting it.");
    const previous = prior?.intakeJson as DirectIntake | undefined;
    if (previous && previous.kind !== "direct") throw new AssistantOrderIntakeError("ORDER_INTAKE_INVALID", "Use the existing conversion/update proposal workflow for this request.");
    if (previous?.purchaseOrder && ((request.lines?.add?.length ?? 0) > 0 || (request.lines?.remove?.length ?? 0) > 0)
      && (previous.purchaseOrder.linePrices?.some(price => price != null) || previous.purchaseOrder.linePricesCents.some(price => price != null)))
      throw new AssistantOrderIntakeError("ORDER_PO_LINE_MAPPING_REVIEW_REQUIRED", "Adding or removing priced PO lines requires a fresh source proposal so PO price references cannot move to another item. The existing proposal and evidence are retained; conversation-only lines are unaffected.");
    if (previous?.purchaseOrder?.pricingChoice === "po" && request.lines?.update?.some(update => update.changes.productId && update.changes.productId !== previous.lines[update.index]?.productId && update.changes.overridePriceCents == null))
      throw new AssistantOrderIntakeError("ORDER_PO_PRICE_REVIEW_REQUIRED", "Confirm a new authorized line-total price and reason when replacing a PO-priced product; its former product's override cannot be inherited.");
    const header = { ...previous?.header, ...(previous ? { customerId: previous.customerId, contactId: previous.contactId, dueDate: previous.dueDate } : {}), ...request.header };
    const normalizedDeadline = await normalizeDeadlineFields(input.organizationId, request.header ?? {}, previous?.header);
    Object.assign(header, normalizedDeadline);
    const requested = (previous?.preparationLines ?? previous?.lines.map(line => ({ ...line.entry, productId: line.productId, quantity: line.quantity, width: line.width, height: line.height,
      optionSelections: selectedValuesForPricing(line.pbv2Selections) })) ?? []).map(line => ({ ...line }));
    const updates = request.lines?.update ?? [], removes = request.lines?.remove ?? [];
    const addressed = [...updates.map(item => item.index), ...removes];
    if (new Set(addressed).size !== addressed.length || addressed.some(index => index >= requested.length)) throw new AssistantOrderIntakeError("ORDER_LINE_INVALID", "Each existing line can be changed or removed once; inspect the current line indices.");
    for (const update of updates) {
      const priorLine = requested[update.index]!;
      // Product changes must never carry another product's selections or size.
      requested[update.index] = update.changes.productId && update.changes.productId !== priorLine.productId
        ? { quantity: priorLine.quantity, description: priorLine.description, productionNotes: priorLine.productionNotes, ...update.changes }
        : { ...priorLine, ...update.changes, optionSelections: update.changes.optionSelections ? { ...priorLine.optionSelections, ...update.changes.optionSelections } : priorLine.optionSelections, optionsText: update.changes.optionsText ?? (update.changes.optionSelections ? "" : priorLine.optionsText) };
    }
    const wanted = requested.filter((_, index) => !removes.includes(index)).concat(request.lines?.add ?? []);
    if (wanted.length > 100) throw new AssistantOrderIntakeError("ORDER_LINE_INVALID", "Prepare at most 100 lines in one Order.");
    const [customer] = header.customerId ? await db.select().from(customers).where(and(eq(customers.id, header.customerId), eq(customers.organizationId, input.organizationId))).limit(1) : [];
    const [contact] = header.contactId ? await db.select().from(customerContacts).where(and(eq(customerContacts.id, header.contactId), eq(customerContacts.organizationId, input.organizationId))).limit(1) : [];
    if (header.customerId && !customer || header.contactId && (!contact || header.customerId && contact.customerId !== header.customerId)) throw new AssistantOrderIntakeError("ORDER_IDENTITY_REQUIRED", "Select a Customer and a Contact belonging to that Customer in this organization.");
    if ((header.discount ?? 0) > 0 || wanted.some(line => line.overridePriceCents != null)) await this.assertPurchaseOrderPricingPermission(input.organizationId, input.userId);
    const intake: DirectIntake = { ...previous, kind: "direct", header, preparationLines: wanted, customerId: header.customerId ?? contact?.customerId ?? null,
      customerName: customer?.companyName ?? (contact ? `${contact.firstName} ${contact.lastName}`.trim() : "Customer not selected"), contactId: header.contactId ?? null,
      dueDate: typeof header.dueDate === "string" ? header.dueDate : null, lines: [],
      customerPoTotalCents: request.customerPoTotalCents === undefined ? previous?.customerPoTotalCents : request.customerPoTotalCents };
    const missing: string[] = [];
    const optionQuestions: Array<{ line: DirectLine; groups: AssistantOrderOptionGroup[] }> = [];
    if (!intake.customerId && !intake.contactId) missing.push("Select the customer or contact.");
    if (!wanted.length) missing.push("Add at least one Order line.");
    for (const [index, entry] of wanted.entries()) {
      if (!entry.productId || !entry.quantity) { missing.push(`Line ${index + 1}: select an active product and positive quantity.`); continue; }
      if (entry.overridePriceCents != null && !entry.overrideReason) { missing.push(`Line ${index + 1}: confirm the manual price override reason.`); continue; }
      try {
        let line = await this.newDirectLine(input.organizationId, entry.productId, "Product", entry.quantity, entry.width ?? null, entry.height ?? null);
        const snapshot = await this.loadDirectSnapshot(input.organizationId, line);
        line.productName = snapshot.product.name;
        const questionNodes = Object.values(snapshot.tree.nodes).filter(isPbv2QuestionNode);
        for (const [key, value] of Object.entries(entry.optionSelections ?? {})) {
          const node = questionNodes.find(node => getPbv2SelectionKey(node) === key);
          if (!node || node.choices?.length && !([value].flat().every(selected => node.choices!.some(choice => choice.value === selected)))) throw new AssistantOrderIntakeError("ORDER_OPTION_INVALID", `Line ${index + 1}: ${key} is not an available product selection.`);
          line.pbv2Selections.selected[key] = { value };
        }
        const resolved = resolveAssistantOrderSelections({ tree: snapshot.tree, existingSelections: line.pbv2Selections, message: entry.optionsText ?? "" });
        if (!resolved.ok) { missing.push(`Line ${index + 1}: ${resolved.summary}`); continue; }
        const sources = Object.fromEntries([...Object.keys(entry.optionSelections ?? {}), ...resolved.resolvedSelectionKeys].map(key => [key, "explicit" as const]));
        const accepted = acceptAssistantOrderDefaults({ tree: snapshot.tree, selections: resolved.selections, selectionSources: sources });
        line = { ...line, entry, pbv2Selections: accepted.selections, pbv2SelectionSources: accepted.selectionSources };
        intake.lines.push(line);
        const unresolved = unresolvedAssistantOrderOptionGroups({ tree: snapshot.tree, selections: line.pbv2Selections, selectionSources: line.pbv2SelectionSources });
        if (unresolved.length) { optionQuestions.push({ line, groups: unresolved }); missing.push(`Line ${index + 1}: choose ${unresolved.map(group => `${group.label} (${group.choices.map(choice => choice.label).join(" / ")})`).join(", ")}.`); }
      } catch (error) {
        if (!(error instanceof AssistantOrderIntakeError)) throw error;
        missing.push(`Line ${index + 1}: ${error.message}`);
      }
    }
    const session = await db.transaction(async tx => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${input.organizationId}), hashtext(${input.userId + ":" + input.conversationId}))`);
      if (prior) {
        const [locked] = await tx.select().from(assistantOrderIntakeSessions).where(and(eq(assistantOrderIntakeSessions.id, prior.id), eq(assistantOrderIntakeSessions.organizationId, input.organizationId))).for("update");
        if (!locked || !["collecting", "preview_ready"].includes(locked.status) || hash(locked.intakeJson) !== request.expectedIntakeVersion) throw new AssistantOrderIntakeError("ORDER_PROPOSAL_STALE", "The Order changed while preparing corrections. Inspect the latest preparation.");
        const [saved] = await tx.update(assistantOrderIntakeSessions).set({ intakeJson: intake, status: "collecting", proposalFingerprint: null, updatedAt: new Date() }).where(eq(assistantOrderIntakeSessions.id, prior.id)).returning();
        return saved!;
      }
      const [pending] = await tx.select({ id: assistantOrderIntakeSessions.id }).from(assistantOrderIntakeSessions).where(and(eq(assistantOrderIntakeSessions.organizationId, input.organizationId), eq(assistantOrderIntakeSessions.userId, input.userId), eq(assistantOrderIntakeSessions.conversationId, input.conversationId), sql`${assistantOrderIntakeSessions.status} in ('collecting', 'preview_ready')`)).limit(1).for("update");
      if (pending) throw new AssistantOrderIntakeError("ORDER_PROPOSAL_EXISTS", "This conversation already has a pending Order proposal. Inspect and correct that proposal; use a separate conversation for a different Order. No prepared work was discarded.");
      const [saved] = await tx.insert(assistantOrderIntakeSessions).values({ organizationId: input.organizationId, userId: input.userId, conversationId: input.conversationId, intakeJson: intake, status: "collecting" }).returning();
      return saved!;
    });
    if (optionQuestions.length && missing.length === optionQuestions.length) return this.unresolvedOptionsBlocker(input.organizationId, session.id, optionQuestions[0]!.line, optionQuestions[0]!.groups);
    if (missing.length) return { handled: true as const, response: missing.join(" "), cards: [{ kind: "missing_information" as const, title: "Order information needed", summary: missing.join(" "), sourceLinks: [], details: { sessionId: session.id, expectedIntakeVersion: hash(intake), missing } }] };
    const validated = await this.revalidateCreateProposal({ organizationId: input.organizationId, orderIntakeSessionId: session.id, expectedProposalFingerprint: "" });
    return validated.valid ? this.directPreview(session.id, validated.proposal) : this.directPricingBlocker(input.organizationId, intake.lines[0]!, validated);
  }
  async prepareFromPurchaseOrder(input: {
    organizationId: string; userId: string; conversationId: string;
    source: PurchaseOrderSource; customerName: string;
    lines: PurchaseOrderRequestedLine[];
    dueDate: string | null;
  }): Promise<{ handled: true; response: string; cards: AssistantOrderCard[] }> {
    const missing = (summary: string, details: Record<string, unknown> = {}) => ({ handled: true as const, response: summary, cards: [{ kind: "missing_information" as const, title: "Purchase order information needed", summary, sourceLinks: [], details }] });
    if (!input.source.poNumber.trim() || input.source.poNumber.length > 64) return missing("Confirm a PO number of at most 64 characters.");
    if (input.lines.length < 1 || input.lines.length > 10) return missing("A PO proposal needs 1 to 10 requested items. Identify the items to continue.");
    if (input.dueDate && Number.isNaN(Date.parse(input.dueDate))) return missing("Confirm the requested due date in YYYY-MM-DD format.");
    // Store the verified source and requested items BEFORE asking questions. A
    // correction must have an authoritative task to resume, even without a product.
    const intake: DirectIntake = { kind: "direct", customerId: null, customerName: input.customerName, contactId: null, dueDate: input.dueDate, lines: [], purchaseOrder: { ...input.source, requestedLines: input.lines, optionConflict: null } };
    const session = await this.createPurchaseOrderSession(input, intake);
    const save = async () => {
      const changed = await db.update(assistantOrderIntakeSessions).set({ intakeJson: intake, updatedAt: new Date() }).where(and(eq(assistantOrderIntakeSessions.id, session.id), eq(assistantOrderIntakeSessions.organizationId, input.organizationId), eq(assistantOrderIntakeSessions.status, "collecting"))).returning({ id: assistantOrderIntakeSessions.id });
      if (!changed.length) throw new AssistantOrderIntakeError("ORDER_PROPOSAL_STALE", "A newer PO correction replaced this proposal.");
    };
    const [customerRows, existing] = await Promise.all([
      db.select({ id: customers.id, companyName: customers.companyName }).from(customers).where(eq(customers.organizationId, input.organizationId)),
      db.select({ id: orders.id, displayNumber: orders.displayNumber }).from(orders).where(and(eq(orders.organizationId, input.organizationId), sql`lower(btrim(${orders.poNumber})) = ${input.source.poNumber.toLowerCase()}`)).limit(5),
    ]);
    if (existing.length) return missing(`Customer PO ${input.source.poNumber} already appears on ${existing.length} Order(s). Review the existing Order before creating another.`, { existingOrders: existing.map(row => ({ id: row.id, displayNumber: row.displayNumber })) });
    const customerMatches = customerRows.filter(row => normalized(row.companyName ?? "") === normalized(input.customerName));
    if (customerMatches.length !== 1) return missing(`Confirm the customer for PO ${input.source.poNumber}; ${customerMatches.length ? "multiple customers match" : "no exact customer matches"}.`, { customerName: input.customerName, matchCount: customerMatches.length });
    intake.customerId = customerMatches[0]!.id;
    intake.customerName = customerMatches[0]!.companyName ?? input.customerName;
    await save();
    for (let index = 0; index < input.lines.length; index++) {
      const item = input.lines[index]!;
      if (!Number.isInteger(item.quantity) || item.quantity < 1 || item.quantity > 100_000 || (item.width !== null && (!Number.isFinite(item.width) || item.width <= 0)) || (item.height !== null && (!Number.isFinite(item.height) || item.height <= 0))) return missing(`Confirm quantity and finished dimensions for PO line ${index + 1}.`);
      const candidates = await this.productLookup.searchProductCandidates({organizationId:input.organizationId,productName:item.productName,sourceText:item.options,width:item.width,height:item.height,dimensionsUnit:"in",limit:5});
      const exact = candidates.filter(candidate => normalized(candidate.label) === normalized(item.productName));
      const matches = exact.length ? exact : candidates.filter(candidate => candidate.confidence >= 72);
      if (matches.length !== 1) return missing(`Confirm the product for PO line ${index + 1}: ${item.productName}. ${matches.length ? "Multiple compatible active PBV2 products qualify; select the intended product." : "No unique strong active PBV2 match is available."}`, { line: index + 1, matchCount: matches.length, candidates });
      let line: DirectLine;
      try { line = await this.newDirectLine(input.organizationId, matches[0]!.id, matches[0]!.label ?? item.productName, item.quantity, item.width, item.height); }
      catch(error) {
        if (error instanceof AssistantOrderIntakeError && error.code === "ORDER_DIMENSIONS_REQUIRED") return missing(`Confirm the required finished dimensions for PO line ${index+1}: ${matches[0]!.label}.`,{line:index+1,productId:matches[0]!.id});
        throw error;
      }
      line.versionCount = item.versionCount ?? null;
      const snapshot = await this.loadDirectSnapshot(input.organizationId, line);
      const choice = resolveAssistantOrderSelections({ tree: snapshot.tree, existingSelections: line.pbv2Selections, message: [item.options, ...(input.lines.length === 1 ? [...printingSidesFromEvidence(input.source.instructions ?? "").map(side => `${side}-sided`), ...printingNotation(input.source.instructions ?? "").map(notation => `Prints ${notation}`)] : [])].filter(Boolean).join("; ") });
      if (!choice.ok) {
        intake.purchaseOrder!.optionConflict = choice.summary;
        intake.purchaseOrder!.optionConflictSelectionKeys = choice.groups.map(group => group.selectionKey);
        intake.lines.push(line);
        await save();
        return input.lines.length === 1 && choice.groups.length ? this.unresolvedOptionsBlocker(input.organizationId, session.id, line, choice.groups) : missing(`Confirm product options for PO line ${index + 1}: ${choice.summary}`, { line: index + 1, groups: choice.groups });
      }
      line = { ...line, pbv2Selections: choice.selections, pbv2SelectionSources: Object.fromEntries(choice.resolvedSelectionKeys.map(key => [key, "explicit" as const])) };
      intake.lines.push(line);
      await save();
      const unresolved = unresolvedAssistantOrderOptionGroups({ tree: snapshot.tree, selections: line.pbv2Selections, selectionSources: line.pbv2SelectionSources });
      if (unresolved.length) return input.lines.length === 1 ? this.unresolvedOptionsBlocker(input.organizationId, session.id, line, unresolved) : missing(`Choose the missing product options for PO line ${index + 1}.`, { line: index + 1, groups: unresolved });
    }
    const validation = await this.revalidateCreateProposal({ organizationId: input.organizationId, orderIntakeSessionId: session.id, expectedProposalFingerprint: "" });
    if (!validation.valid) {
      return missing(validation.summary, { code: validation.code });
    }
    return this.directPreview(session.id, validation.proposal);
  }

  async respond(input: { organizationId: string; userId: string; conversationId: string; message: string; pendingRequest?: string | null }): Promise<{ handled: boolean; response: string; cards: AssistantOrderCard[] }> {
    const po = await this.continuePurchaseOrder(input);
    if (po.handled) return po;
    if (/\b(?:update|change|edit)\b[\s\S]{0,40}\border\b/i.test(input.message)) return this.prepareUpdate(input);
    if (/\b(?:convert|turn)\b[\s\S]{0,40}\bquote\b[\s\S]{0,40}\b(?:order|into)\b|\bconvert\s+quote\s+\S+\s+(?:to|into)\s+order\b/i.test(input.message)) return this.prepareConversion(input);
    if (input.pendingRequest && !isDirectOrderRequest(input.message)) {
      const session = await this.latestCollectingDirectSession(input);
      if (session) return this.continueDirect(input, session);
    }
    const message = directOrderRequestText(input.message, input.pendingRequest);
    if (!message) return { handled: false, response: "", cards: [] };
    const [customerRows, contactRows, productRows] = await Promise.all([
      db.select({ id: customers.id, companyName: customers.companyName }).from(customers).where(eq(customers.organizationId, input.organizationId)),
      db.select({ id: customerContacts.id, firstName: customerContacts.firstName, lastName: customerContacts.lastName, email: customerContacts.email, customerId: customerContacts.customerId }).from(customerContacts).where(eq(customerContacts.organizationId, input.organizationId)),
      db.select({ id: products.id, name: products.name }).from(products).where(and(eq(products.organizationId, input.organizationId), eq(products.isActive, true))),
    ]);
    const customer = findNamed(message, customerRows, "companyName");
    const contact = contactRows.find((row) => normalized(message).includes(normalized(`${row.firstName} ${row.lastName}`))) ?? null;
    const product = findNamed(message, productRows, "name");
    const dimensions = parseDimensions(message);
    const quantity = parseOrderQuantity(message);
    const missing = [!customer && !contact && "Customer/company or contact", !product && "Product", !dimensions && "Finished width and height", !quantity && "Quantity"].filter(Boolean) as string[];
    if (missing.length) return { handled: true, response: `I need ${missing.join(", ")} before I can prepare an order preview. I will not guess records or dimensions.`, cards: [{ kind: "missing_information", title: "Order information needed", summary: `Please provide: ${missing.join(", ")}.`, sourceLinks: [], details: { missing } }] };
    let line: DirectLine;
    let optionResolutionFailure: { code: string; summary: string; groups: AssistantOrderOptionGroup[] } | null = null;
    let unresolvedOptionGroups: AssistantOrderOptionGroup[] = [];
    try {
      line = await this.newDirectLine(input.organizationId, product!.id, product!.name ?? "Product", quantity!, dimensions!.width, dimensions!.height);
      const snapshot = await this.loadDirectSnapshot(input.organizationId, line);
      const resolved = resolveAssistantOrderSelections({ tree: snapshot.tree, existingSelections: line.pbv2Selections, message });
      if (resolved.ok) {
        line = {
          ...line,
          pbv2Selections: resolved.selections,
          pbv2SelectionSources: Object.fromEntries(resolved.resolvedSelectionKeys.map((key) => [key, "explicit" as const])),
        };
        if (acceptsAssistantOrderDefaults(message)) {
          const accepted = acceptAssistantOrderDefaults({ tree: snapshot.tree, selections: line.pbv2Selections, selectionSources: line.pbv2SelectionSources });
          line = { ...line, pbv2Selections: accepted.selections, pbv2SelectionSources: accepted.selectionSources };
        }
        unresolvedOptionGroups = unresolvedAssistantOrderOptionGroups({ tree: snapshot.tree, selections: line.pbv2Selections, selectionSources: line.pbv2SelectionSources });
      }
      else optionResolutionFailure = { code: resolved.code, summary: resolved.summary, groups: resolved.groups };
    } catch (error) {
      const summary = error instanceof AssistantOrderIntakeError ? error.message : "This product's active pricing configuration is unavailable. No order proposal was created.";
      return { handled: true, response: summary, cards: [{ kind: "missing_information", title: "Order pricing information needed", summary, sourceLinks: [], details: { code: "ORDER_PRICING_UNAVAILABLE" } }] };
    }
    const session = await this.createSession(input, { kind: "direct", customerId: customer?.id ?? null, customerName: customer?.companyName ?? `${contact!.firstName} ${contact!.lastName}`.trim(), contactId: contact?.id ?? null, dueDate: parseDueDate(message), lines: [line] });
    if (optionResolutionFailure) return this.directPricingBlocker(input.organizationId, line, { valid: false, code: optionResolutionFailure.code, summary: optionResolutionFailure.summary }, optionResolutionFailure.groups);
    if (unresolvedOptionGroups.length > 0) return this.unresolvedOptionsBlocker(input.organizationId, session.id, line, unresolvedOptionGroups);
    const proposal = await this.revalidateCreateProposal({ organizationId: input.organizationId, orderIntakeSessionId: session.id, expectedProposalFingerprint: "" });
    if (!proposal.valid) {
      return this.directPricingBlocker(input.organizationId, line, proposal);
    }
    return this.directPreview(session.id, proposal.proposal);
  }

  async continuePurchaseOrder(input: { organizationId: string; userId: string; conversationId: string; message: string }): Promise<{ handled: boolean; response: string; cards: AssistantOrderCard[] }> {
    const correction = purchaseOrderCorrection(input.message);
    const [session] = await db.select().from(assistantOrderIntakeSessions).where(and(
      eq(assistantOrderIntakeSessions.organizationId, input.organizationId), eq(assistantOrderIntakeSessions.userId, input.userId),
      eq(assistantOrderIntakeSessions.conversationId, input.conversationId), inArray(assistantOrderIntakeSessions.status, ["collecting", "preview_ready"]),
      sql`${assistantOrderIntakeSessions.intakeJson}->'purchaseOrder' is not null`,
    )).orderBy(desc(assistantOrderIntakeSessions.updatedAt)).limit(1);
    const intake = session?.intakeJson as DirectIntake | undefined;
    if (!session || intake?.kind !== "direct" || !intake.purchaseOrder) return { handled: false, response: "", cards: [] };
    if (!correction.explicit) {
      if (session.status === "collecting" && intake.lines.length === 1) {
        const line = intake.lines[0]!;
        const snapshot = await this.loadDirectSnapshot(input.organizationId, line);
        const resolved = resolveAssistantOrderSelections({ tree: snapshot.tree, existingSelections: line.pbv2Selections, message: input.message });
        if (!resolved.ok || resolved.resolvedSelectionKeys.length || acceptsAssistantOrderDefaults(input.message) || isAssistantOrderOptionQuestion(input.message)) return this.continueDirect(input, session);
      }
      return { handled: false, response: "", cards: [] };
    }
    const source = { ...intake.purchaseOrder, pricingChoice: correction.usePoPricing ? "po" as const : intake.purchaseOrder.pricingChoice };
    if (correction.productName && source.requestedLines?.length === 1) {
      // Resolve the requested name against this tenant's active catalog anew.
      // Rebuild selections from the PO, never carry another product's schema.
      return this.prepareFromPurchaseOrder({ ...input, customerName: intake.customerName, dueDate: intake.dueDate, source,
        lines: source.requestedLines.map(line => ({ ...line, productName: correction.productName! })) });
    }
    const productClarification = source.requestedLines ? "Identify which PO line should use that product." : "Reinspect the attached PO to rebuild its requested items and price basis; this older proposal did not retain that evidence.";
    if (correction.productName) source.optionConflict = productClarification;
    const next = await this.createPurchaseOrderSession(input, { ...intake, purchaseOrder: source });
    if (correction.productName) return { handled: true, response: `${productClarification} The previous GO proposal is no longer valid.`, cards: [{ kind: "missing_information", title: "PO line needed", summary: productClarification, sourceLinks: [] }] };
    const validation = await this.revalidateCreateProposal({ organizationId: input.organizationId, orderIntakeSessionId: next.id, expectedProposalFingerprint: "" });
    if (!validation.valid && validation.code === "ORDER_OPTIONS_UNRESOLVED" && intake.lines.length === 1) {
      const line = intake.lines[0]!;
      const snapshot = await this.loadDirectSnapshot(input.organizationId, line);
      return this.unresolvedOptionsBlocker(input.organizationId, next.id, line, unresolvedAssistantOrderOptionGroups({ tree: snapshot.tree, selections: line.pbv2Selections, selectionSources: line.pbv2SelectionSources }));
    }
    if (!validation.valid) return { handled: true, response: validation.summary, cards: [{ kind: "missing_information", title: "Purchase order information needed", summary: validation.summary, sourceLinks: [], details: { code: validation.code } }] };
    return this.directPreview(next.id, validation.proposal);
  }

  private async assertPurchaseOrderPricingPermission(organizationId: string, userId: string, database: Pick<typeof db, "select"> = db) {
    const [membership] = await database.select({ role: userOrganizations.role }).from(userOrganizations).where(and(eq(userOrganizations.organizationId, organizationId), eq(userOrganizations.userId, userId))).limit(1);
    if (!hasAdminOrOwnerOperationalRole(membership?.role)) throw new AssistantOrderIntakeError("ORDER_PRICE_OVERRIDE_FORBIDDEN", "Using PO selling prices requires the existing Order pricing override permission. No canonical-price GO proposal will replace this charge decision.");
  }

  private async createPurchaseOrderSession(input: { organizationId: string; userId: string; conversationId: string }, intake: DirectIntake) {
    return db.transaction(async tx => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${input.organizationId}), hashtext(${`${input.userId}:${input.conversationId}:po-intake`}))`);
      // UPDATE takes the same session row lock used by confirmed PO creation.
      // A corrected/superseded proposal cannot subsequently execute an old GO.
      await tx.update(assistantOrderIntakeSessions).set({ status: "abandoned", updatedAt: new Date() }).where(and(
        eq(assistantOrderIntakeSessions.organizationId, input.organizationId), eq(assistantOrderIntakeSessions.userId, input.userId), eq(assistantOrderIntakeSessions.conversationId, input.conversationId),
        inArray(assistantOrderIntakeSessions.status, ["collecting", "preview_ready"]), sql`${assistantOrderIntakeSessions.intakeJson}->'purchaseOrder' is not null`,
      ));
      const [session] = await tx.insert(assistantOrderIntakeSessions).values({ organizationId: input.organizationId, userId: input.userId, conversationId: input.conversationId, createdByUserId: input.userId, intakeJson: intake }).returning();
      if (!session) throw new AssistantOrderIntakeError("SESSION_CREATE_FAILED", "Unable to store the PO proposal.");
      return session;
    });
  }

  private async latestCollectingDirectSession(input: { organizationId: string; userId: string; conversationId: string }) {
    const rows = await db.select().from(assistantOrderIntakeSessions).where(and(
      eq(assistantOrderIntakeSessions.organizationId, input.organizationId),
      eq(assistantOrderIntakeSessions.userId, input.userId),
      eq(assistantOrderIntakeSessions.conversationId, input.conversationId),
      eq(assistantOrderIntakeSessions.status, "collecting"),
    )).orderBy(desc(assistantOrderIntakeSessions.updatedAt)).limit(1);
    const session = rows[0];
    return session && (session.intakeJson as Intake)?.kind === "direct" ? session : null;
  }

  private async loadDirectSnapshot(organizationId: string, line: DirectLine) {
    const [product] = await db.select().from(products).where(and(eq(products.id, line.productId), eq(products.organizationId, organizationId), eq(products.isActive, true))).limit(1);
    if (!product) throw new AssistantOrderIntakeError("ORDER_PRODUCT_NOT_FOUND", `Product ${line.productName} is unavailable.`);
    if (!product.pbv2ActiveTreeVersionId || product.pbv2ActiveTreeVersionId !== line.pbv2TreeVersionId) {
      throw new AssistantOrderIntakeError("ORDER_PROPOSAL_STALE", "The product pricing snapshot changed. Start a fresh order request.");
    }
    const [treeVersion] = await db.select().from(pbv2TreeVersions).where(and(
      eq(pbv2TreeVersions.id, line.pbv2TreeVersionId),
      eq(pbv2TreeVersions.organizationId, organizationId),
      eq(pbv2TreeVersions.productId, line.productId),
      eq(pbv2TreeVersions.status, "ACTIVE"),
    )).limit(1);
    if (!treeVersion) throw new AssistantOrderIntakeError("ORDER_PRICING_UNAVAILABLE", "The active product pricing snapshot is unavailable. No order proposal was created.");
    return { product, tree: treeVersion.treeJson as OptionTreeV2, treeVersionUpdatedAt: treeVersion.updatedAt };
  }

  private async newDirectLine(organizationId: string, productId: string, productName: string, quantity: number, width: number | null, height: number | null): Promise<DirectLine> {
    const [product] = await db.select().from(products).where(and(eq(products.id, productId), eq(products.organizationId, organizationId), eq(products.isActive, true))).limit(1);
    if (!product?.pbv2ActiveTreeVersionId) throw new AssistantOrderIntakeError("ORDER_PRICING_UNAVAILABLE", "This active product has no active PBV2 pricing snapshot.");
    const [treeVersion] = await db.select().from(pbv2TreeVersions).where(and(eq(pbv2TreeVersions.id, product.pbv2ActiveTreeVersionId), eq(pbv2TreeVersions.organizationId, organizationId), eq(pbv2TreeVersions.productId, product.id), eq(pbv2TreeVersions.status, "ACTIVE"))).limit(1);
    if (!treeVersion) throw new AssistantOrderIntakeError("ORDER_PRICING_UNAVAILABLE", "This active product pricing snapshot is unavailable. No order proposal was created.");
    const measurement = resolveProductMeasurement(product,treeVersion.treeJson as OptionTreeV2,width,height);
    const physical = measurement.physicalDimensions;
    if (measurement.requiresEnteredDimensions && (!(physical.widthIn>0) || !(physical.heightIn>0))) throw new AssistantOrderIntakeError("ORDER_DIMENSIONS_REQUIRED","This product requires valid finished dimensions.");
    return { productId, productName, quantity, width:physical.widthIn, height:physical.heightIn, pbv2TreeVersionId: treeVersion.id, pbv2Selections: canonicalDefaultOrderSelections(treeVersion.treeJson as OptionTreeV2) };
  }

  private async continueDirect(input: { organizationId: string; userId: string; conversationId: string; message: string }, session: AssistantOrderIntakeSessionRow): Promise<{ handled: boolean; response: string; cards: AssistantOrderCard[] }> {
    const intake = session.intakeJson as DirectIntake;
    if (intake.lines.length !== 1) return { handled: true, response: "This order configuration is incomplete. Start a fresh order request.", cards: [{ kind: "missing_information", title: "Order pricing information needed", summary: "The pending order has an unsupported line configuration.", sourceLinks: [], details: { code: "ORDER_INTAKE_INVALID" } }] };
    const line = intake.lines[0];
    const snapshot = await this.loadDirectSnapshot(input.organizationId, line);
    const unresolved = unresolvedAssistantOrderOptionGroups({ tree: snapshot.tree, selections: line.pbv2Selections, selectionSources: line.pbv2SelectionSources });
    if (unresolved.length === 0) {
      const ready = await this.revalidateCreateProposal({ organizationId: input.organizationId, orderIntakeSessionId: session.id, expectedProposalFingerprint: "" });
      return ready.valid ? this.directPreview(session.id, ready.proposal) : this.directPricingBlocker(input.organizationId, line, ready);
    }
    if (isAssistantOrderOptionQuestion(input.message)) return this.unresolvedOptionsBlocker(input.organizationId, session.id, line, unresolved);
    const resolution = resolveAssistantOrderSelections({ tree: snapshot.tree, existingSelections: line.pbv2Selections, message: input.message, requiredSelectionKeys: unresolved.map((group) => group.selectionKey) });
    if (!resolution.ok) return this.unresolvedOptionsBlocker(input.organizationId, session.id, line, unresolved, resolution.summary);
    let nextLine: DirectLine = {
      ...line,
      pbv2Selections: resolution.selections,
      pbv2SelectionSources: { ...(line.pbv2SelectionSources ?? {}), ...Object.fromEntries(resolution.resolvedSelectionKeys.map((key) => [key, "explicit" as const])) },
    };
    if (acceptsAssistantOrderDefaults(input.message) && !intake.purchaseOrder?.optionConflict) {
      const accepted = acceptAssistantOrderDefaults({ tree: snapshot.tree, selections: nextLine.pbv2Selections, selectionSources: nextLine.pbv2SelectionSources });
      nextLine = { ...nextLine, pbv2Selections: accepted.selections, pbv2SelectionSources: accepted.selectionSources };
    }
    const remaining = unresolvedAssistantOrderOptionGroups({ tree: snapshot.tree, selections: nextLine.pbv2Selections, selectionSources: nextLine.pbv2SelectionSources });
    const nextIntake: DirectIntake = { ...intake, lines: [nextLine], ...(intake.purchaseOrder ? { purchaseOrder: this.reconcileOptionConflict(intake.purchaseOrder, nextLine) } : {}) };
    await this.saveClarifiedIntake(input, session, nextIntake);
    if (remaining.length > 0) return this.unresolvedOptionsBlocker(input.organizationId, session.id, nextLine, remaining);
    const after = await this.revalidateCreateProposal({ organizationId: input.organizationId, orderIntakeSessionId: session.id, expectedProposalFingerprint: "" });
    if (!after.valid) return this.directPricingBlocker(input.organizationId, nextLine, after);
    return this.directPreview(session.id, after.proposal);
  }

  private async unresolvedOptionsBlocker(organizationId: string, sessionId: string, line: DirectLine, groups: AssistantOrderOptionGroup[], explanation?: string) {
    const session = await this.load(organizationId, sessionId);
    const intake = session.intakeJson as DirectIntake;
    if (intake.kind !== "direct" || !intake.lines.some(current => hash(current) === hash(line)) || session.status !== "collecting") throw new AssistantOrderIntakeError("ORDER_OPTION_SELECTION_STALE", "The pending order changed. Continue from its latest question.");
    const snapshot = await this.loadDirectSnapshot(organizationId, line);
    const conflict = intake.purchaseOrder?.optionConflict;
    const summary = [explanation ?? conflict, ...groups.map(group => assistantOrderOptionQuestion(group, line.productName))].filter(Boolean).join(" ");
    return { handled: true as const, response: summary, cards: [{ kind: "order_option_selection" as const, title: "Order options needed", summary, sourceLinks: [], details: {
      orderOptionSelection: {
        orderIntakeSessionId: sessionId,
        lineIndex: intake.lines.findIndex(current => hash(current) === hash(line)),
        expectedIntakeVersion: this.clarificationVersion(intake, snapshot),
        allowDefaults: !conflict,
        productId: line.productId,
        productName: line.productName,
        pbv2TreeVersionId: line.pbv2TreeVersionId,
        quantity: line.quantity,
        dimensions: { widthIn: line.width, heightIn: line.height, unit: "in" },
        helperText: conflict ? "Choosing an available option explicitly changes the conflicting request. You can also type a correction or choose another product. Review the final preview before GO." : "Choose an option below, or type your answer in this conversation. Configured defaults are used only if you explicitly accept them.",
        groups: groups.map((group) => ({ nodeId: group.nodeId, selectionKey: group.selectionKey, label: group.label, question: assistantOrderOptionQuestion(group, line.productName), required: true, currentExplicitSelection: line.pbv2SelectionSources?.[group.selectionKey] === "explicit" ? line.pbv2Selections.selected[group.selectionKey]?.value ?? null : null, choices: group.choices.map((choice) => ({ valueId: choice.value, label: choice.label, isDefault: choice.isDefault })) })),
      },
    } }] };
  }

  async submitOptionSelections(input: { organizationId: string; userId: string; conversationId: string; orderIntakeSessionId: string; expectedIntakeVersion: string; lineIndex?: number; productId: string; pbv2TreeVersionId: string; selections: Array<{ nodeId: string; valueId: string }>; useRemainingDefaults: boolean }) {
    const session = await this.load(input.organizationId, input.orderIntakeSessionId);
    if (session.userId !== input.userId || session.conversationId !== input.conversationId || session.status !== "collecting") throw new AssistantOrderIntakeError("ORDER_OPTION_SELECTION_STALE", "This option selection is no longer available. Refresh the order request.");
    const intake = session.intakeJson as Intake;
    if (intake.kind !== "direct" || intake.lines.length !== 1 && input.lineIndex === undefined) throw new AssistantOrderIntakeError("ORDER_OPTION_SELECTION_INVALID", "This pending order cannot accept product options.");
    const lineIndex = input.lineIndex ?? 0;
    const line = intake.lines[lineIndex];
    if (!line) throw new AssistantOrderIntakeError("ORDER_OPTION_SELECTION_STALE", "The selected Order line is no longer available.");
    if (line.productId !== input.productId || line.pbv2TreeVersionId !== input.pbv2TreeVersionId) throw new AssistantOrderIntakeError("ORDER_OPTION_SELECTION_STALE", "This option selection no longer matches the pending product snapshot.");
    const snapshot = await this.loadDirectSnapshot(input.organizationId, line);
    if (input.expectedIntakeVersion !== this.clarificationVersion(intake, snapshot)) throw new AssistantOrderIntakeError("ORDER_OPTION_SELECTION_STALE", "The proposal or product choices changed. Continue from the latest question.");
    const unresolved = unresolvedAssistantOrderOptionGroups({ tree: snapshot.tree, selections: line.pbv2Selections, selectionSources: line.pbv2SelectionSources });
    const unresolvedByNodeId = new Map(unresolved.map((group) => [group.nodeId, group]));
    const seen = new Set<string>();
    const nextSelections = { ...line.pbv2Selections.selected };
    const nextSources: Record<string, AssistantOrderSelectionSource> = { ...(line.pbv2SelectionSources ?? {}) };
    for (const selection of input.selections) {
      if (seen.has(selection.nodeId)) throw new AssistantOrderIntakeError("ORDER_OPTION_SELECTION_INVALID", "Each product option may be selected only once.");
      seen.add(selection.nodeId);
      const group = unresolvedByNodeId.get(selection.nodeId);
      const choice = group?.choices.find((candidate) => candidate.value === selection.valueId);
      if (!group || !choice) throw new AssistantOrderIntakeError("ORDER_OPTION_SELECTION_INVALID", "One selected option is not available for this pending product configuration.");
      nextSelections[group.selectionKey] = { value: choice.value };
      nextSources[group.selectionKey] = "explicit";
    }
    let nextLine: DirectLine = { ...line, pbv2Selections: { schemaVersion: 2, selected: nextSelections }, pbv2SelectionSources: nextSources };
    if (input.useRemainingDefaults && !intake.purchaseOrder?.optionConflict) {
      const accepted = acceptAssistantOrderDefaults({ tree: snapshot.tree, selections: nextLine.pbv2Selections, selectionSources: nextLine.pbv2SelectionSources });
      nextLine = { ...nextLine, pbv2Selections: accepted.selections, pbv2SelectionSources: accepted.selectionSources };
    }
    const entry = { ...nextLine.entry, productId: nextLine.productId, quantity: nextLine.quantity, width: nextLine.width, height: nextLine.height, optionSelections: selectedValuesForPricing(nextLine.pbv2Selections), optionsText: "" } as OrderPreparationLine;
    nextLine = { ...nextLine, entry };
    const nextIntake: DirectIntake = { ...intake, lines: intake.lines.map((current, index) => index === lineIndex ? nextLine : current), ...(intake.preparationLines ? { preparationLines: intake.preparationLines.map((current, index) => index === lineIndex ? entry : current) } : {}), ...(intake.purchaseOrder ? { purchaseOrder: this.reconcileOptionConflict(intake.purchaseOrder, nextLine) } : {}) };
    await this.saveClarifiedIntake(input, session, nextIntake);
    const remaining = unresolvedAssistantOrderOptionGroups({ tree: snapshot.tree, selections: nextLine.pbv2Selections, selectionSources: nextLine.pbv2SelectionSources });
    if (remaining.length > 0) return this.unresolvedOptionsBlocker(input.organizationId, session.id, nextLine, remaining);
    for (const other of nextIntake.lines) {
      const active = await this.loadDirectSnapshot(input.organizationId, other);
      const groups = unresolvedAssistantOrderOptionGroups({ tree: active.tree, selections: other.pbv2Selections, selectionSources: other.pbv2SelectionSources });
      if (groups.length) return this.unresolvedOptionsBlocker(input.organizationId, session.id, other, groups);
    }
    const proposal = await this.revalidateCreateProposal({ organizationId: input.organizationId, orderIntakeSessionId: session.id, expectedProposalFingerprint: "" });
    return proposal.valid ? this.directPreview(session.id, proposal.proposal) : this.directPricingBlocker(input.organizationId, nextLine, proposal);
  }

  private clarificationVersion(intake: Intake, snapshot: Awaited<ReturnType<OrderIntakeService["loadDirectSnapshot"]>>) {
    return hash({ intake, product: snapshot.product, tree: snapshot.tree, updatedAt: snapshot.treeVersionUpdatedAt });
  }

  private reconcileOptionConflict(source: PurchaseOrderSource, line: DirectLine): PurchaseOrderSource {
    if (!source.optionConflict || !source.optionConflictSelectionKeys?.length || !source.optionConflictSelectionKeys.every(key => line.pbv2SelectionSources?.[key] === "explicit")) return source;
    return { ...source, optionConflict: null, optionConflictSelectionKeys: [], warnings: [...source.warnings, "Staff explicitly resolved conflicting PO options using the selected product's available choices. Review these selections against the original PO before GO."] };
  }

  private async saveClarifiedIntake(input: { organizationId: string; userId: string; conversationId: string }, session: AssistantOrderIntakeSessionRow, next: DirectIntake) {
    await db.transaction(async tx => {
      await tx.execute(sql`select id from ${assistantOrderIntakeSessions} where ${assistantOrderIntakeSessions.id} = ${session.id} and ${assistantOrderIntakeSessions.organizationId} = ${input.organizationId} for update`);
      const [current] = await tx.select().from(assistantOrderIntakeSessions).where(and(eq(assistantOrderIntakeSessions.id, session.id), eq(assistantOrderIntakeSessions.organizationId, input.organizationId), eq(assistantOrderIntakeSessions.userId, input.userId), eq(assistantOrderIntakeSessions.conversationId, input.conversationId))).limit(1);
      if (!current || current.status !== "collecting" || hash(current.intakeJson) !== hash(session.intakeJson)) throw new AssistantOrderIntakeError("ORDER_OPTION_SELECTION_STALE", "The pending order changed while answering. Continue from the latest question.");
      await tx.update(assistantOrderIntakeSessions).set({ intakeJson: next, proposalFingerprint: null, updatedAt: new Date() }).where(and(eq(assistantOrderIntakeSessions.id, session.id), eq(assistantOrderIntakeSessions.organizationId, input.organizationId)));
    });
  }

  private async directPricingBlocker(organizationId: string, line: DirectLine, proposal: { valid: false; code: string; summary: string; requiredSelectionKeys?: string[] }, suppliedGroups?: AssistantOrderOptionGroup[]) {
    let groups = suppliedGroups ?? [];
    if (proposal.code === "ORDER_PRICING_INPUT_REQUIRED" && groups.length === 0) {
      try {
        const snapshot = await this.loadDirectSnapshot(organizationId, line);
        groups = orderIntakeOptionGroups(snapshot.tree, line.pbv2Selections, proposal.requiredSelectionKeys);
      } catch { /* Preserve the canonical pricing rejection without exposing a different snapshot. */ }
    }
    const choices = groups.map((group) => `${group.label}: ${group.choices.map((choice) => `${choice.label}${choice.isDefault ? " (default)" : ""}`).join(", ")}.`).join(" ");
    const response = choices ? `${proposal.summary} Available active options: ${choices}` : proposal.summary;
    return { handled: true as const, response, cards: [{ kind: "missing_information" as const, title: proposal.code === "ORDER_PRICING_INPUT_REQUIRED" || proposal.code.startsWith("ORDER_OPTION_") ? "Order pricing information needed" : "Order preview unavailable", summary: response, sourceLinks: [], details: { code: proposal.code, productId: line.productId, pbv2TreeVersionId: line.pbv2TreeVersionId, requiredOptionGroups: groups } }] };
  }

  private async directPreview(sessionId: string, proposal: any) {
    await db.transaction(async tx => {
      await tx.execute(sql`select id from ${assistantOrderIntakeSessions} where ${assistantOrderIntakeSessions.id} = ${sessionId} and ${assistantOrderIntakeSessions.organizationId} = ${proposal.organizationId} for update`);
      const [current] = await tx.select().from(assistantOrderIntakeSessions).where(and(eq(assistantOrderIntakeSessions.id, sessionId), eq(assistantOrderIntakeSessions.organizationId, proposal.organizationId))).limit(1);
      if (!current || !["collecting", "preview_ready"].includes(current.status) || hash(current.intakeJson) !== proposal.intakeVersion) throw new AssistantOrderIntakeError("ORDER_PROPOSAL_STALE", "The pending Order changed while pricing. Review the latest request.");
      await tx.update(assistantOrderIntakeSessions).set({ status: "preview_ready", proposalFingerprint: proposal.proposalFingerprint, updatedAt: new Date() }).where(eq(assistantOrderIntakeSessions.id, sessionId));
    });
    return { handled: true as const, response: "I prepared a server-priced order preview. Confirming creates one order with production explicitly deferred; it creates the canonical linked draft Invoice, but does not schedule production, reserve inventory, create shipments or process payments.", cards: [
      { kind: "order_intake_summary" as const, title: "Order preview", summary: proposal.summary, sourceLinks: [], details: proposal },
      { kind: "action_proposal" as const, title: "Create order", summary: "Creates one Order and its canonical linked draft Invoice. Production intake remains deferred until a separate scheduling action.", sourceLinks: [], plan: { action: "orders.create", orderIntakeSessionId: sessionId, proposalFingerprint: proposal.proposalFingerprint } },
    ] };
  }

  private async prepareUpdate(input: { organizationId: string; userId: string; conversationId: string; message: string }) {
    const orderNumber = input.message.match(/\border\s*#?([A-Za-z0-9-]+)\b/i)?.[1];
    const dueDate = parseDueDate(input.message);
    if (!orderNumber || !dueDate) return { handled: true, response: "Please provide the order number and a due date (for example, update order 20015 due 2026-08-01).", cards: [{ kind: "missing_information" as const, title: "Editable order update needed", summary: "An order number and due date are required.", sourceLinks: [] }] };
    const order = await storage.getOrderById(input.organizationId, orderNumber).catch(() => null) as any;
    const resolved = order ?? (await db.select({ id: orders.id, displayNumber: orders.displayNumber, orderNumber: orders.orderNumber, status: orders.status }).from(orders).where(and(eq(orders.organizationId, input.organizationId), eq(orders.displayNumber, orderNumber))).limit(1))[0];
    if (!resolved || String(resolved.status).toLowerCase() !== "new") return { handled: true, response: "Only orders still in the canonical new state can be edited through the assistant.", cards: [{ kind: "missing_information" as const, title: "Order is not editable", summary: "Open the order editor for non-new orders.", sourceLinks: [] }] };
    const session = await this.createSession(input, { kind: "update", orderId: resolved.id, orderNumber: resolved.displayNumber ?? String(resolved.orderNumber), dueDate });
    const fingerprint = hash({ kind: "update", orderId: resolved.id, dueDate, status: resolved.status });
    await db.update(assistantOrderIntakeSessions).set({ status: "preview_ready", proposalFingerprint: fingerprint, updatedAt: new Date() }).where(eq(assistantOrderIntakeSessions.id, session.id));
    return { handled: true, response: "I prepared one editable-order due-date update. Production, fulfillment, billing, and line items will remain unchanged.", cards: [{ kind: "order_intake_summary" as const, title: "Order update preview", summary: `Order ${resolved.displayNumber ?? resolved.orderNumber} due date will change to ${dueDate.slice(0, 10)}.`, sourceLinks: [{ label: `Open Order ${resolved.displayNumber ?? resolved.orderNumber}`, href: `/orders/${resolved.id}` }], details: { orderId: resolved.id, dueDate } }, { kind: "action_proposal" as const, title: "Update editable order", summary: "Updates only this order’s due date.", sourceLinks: [], plan: { action: "orders.update_editable", orderIntakeSessionId: session.id, proposalFingerprint: fingerprint } }] };
  }

  private async prepareConversion(input: { organizationId: string; userId: string; conversationId: string; message: string }) {
    const quoteNumber = input.message.match(/\bquote\s*#?([A-Za-z0-9-]+)\b/i)?.[1];
    if (!quoteNumber) return { handled: true, response: "Please identify the quote number to convert. I will prepare a deferred-production order preview without repricing it.", cards: [{ kind: "missing_information" as const, title: "Quote number needed", summary: "Provide the quote number to convert.", sourceLinks: [] }] };
    const [quote] = await db.select({ id: quotes.id, quoteNumber: quotes.quoteNumber, displayNumber: quotes.displayNumber, convertedToOrderId: quotes.convertedToOrderId })
      .from(quotes).where(and(eq(quotes.organizationId, input.organizationId), eq(quotes.displayNumber, quoteNumber))).limit(1);
    if (!quote || quote.convertedToOrderId) return { handled: true, response: "That quote is unavailable for conversion. Open the quote to review its current state.", cards: [{ kind: "missing_information" as const, title: "Convertible quote needed", summary: "The selected quote was not found or is already converted.", sourceLinks: [] }] };
    const session = await this.createSession(input, { kind: "conversion", quoteId: quote.id, quoteNumber: quote.displayNumber ?? String(quote.quoteNumber), dueDate: parseDueDate(input.message) });
    const proposal = await this.revalidateCreateProposal({ organizationId: input.organizationId, orderIntakeSessionId: session.id, expectedProposalFingerprint: "" });
    if (!proposal.valid) throw new AssistantOrderIntakeError(proposal.code, proposal.summary);
    await db.update(assistantOrderIntakeSessions).set({ status: "preview_ready", proposalFingerprint: proposal.proposal.proposalFingerprint, updatedAt: new Date() }).where(eq(assistantOrderIntakeSessions.id, session.id));
    return { handled: true, response: "I prepared a quote-conversion preview. It preserves the quote’s price, tax, options, and line grouping and creates no production jobs.", cards: [{ kind: "order_intake_summary" as const, title: "Quote conversion preview", summary: proposal.proposal.summary, sourceLinks: [{ label: `Open Quote ${quote.displayNumber ?? quote.quoteNumber}`, href: `/quotes/${quote.id}` }], details: proposal.proposal }, { kind: "action_proposal" as const, title: "Convert quote to order", summary: "Converts this quote once with production explicitly deferred.", sourceLinks: [], plan: { action: "quotes.convert_to_order", orderIntakeSessionId: session.id, proposalFingerprint: proposal.proposal.proposalFingerprint } }] };
  }

  private async createSession(input: { organizationId: string; userId: string; conversationId: string }, intake: Intake) {
    const [session] = await db.insert(assistantOrderIntakeSessions).values({ organizationId: input.organizationId, userId: input.userId, conversationId: input.conversationId, quoteId: intake.kind === "conversion" ? intake.quoteId : null, createdByUserId: input.userId, intakeJson: intake }).returning();
    if (!session) throw new AssistantOrderIntakeError("SESSION_CREATE_FAILED", "Unable to store the order proposal.");
    return session;
  }

  private async load(organizationId: string, id: string): Promise<AssistantOrderIntakeSessionRow> {
    const [session] = await db.select().from(assistantOrderIntakeSessions).where(and(eq(assistantOrderIntakeSessions.id, id), eq(assistantOrderIntakeSessions.organizationId, organizationId))).limit(1);
    if (!session) throw new AssistantOrderIntakeError("SESSION_NOT_FOUND", "Order proposal not found.");
    return session;
  }

  async revalidateCreateProposal(input: { organizationId: string; orderIntakeSessionId: string; expectedProposalFingerprint: string }): Promise<{ valid: true; proposal: any } | { valid: false; code: string; summary: string; requiredSelectionKeys?: string[] }> {
    const session = await this.load(input.organizationId, input.orderIntakeSessionId);
    const intake = session.intakeJson as Intake;
    if (!["collecting", "preview_ready"].includes(session.status)) return { valid: false, code: "ORDER_PROPOSAL_STALE", summary: "This Order proposal was replaced or is no longer pending. Review the current proposal before GO." };
    if (!intake?.kind) return { valid: false, code: "ORDER_INTAKE_INVALID", summary: "Order proposal is incomplete." };
    if (intake.kind === "direct" && (!intake.lines.length || intake.preparationLines && intake.lines.length !== intake.preparationLines.length)) return { valid: false, code: "ORDER_INTAKE_INCOMPLETE", summary: "Resolve every requested line before GO. Existing preparation is retained." };
    if (intake.kind === "conversion") {
      const fingerprint = hash({ kind: intake.kind, quoteId: intake.quoteId, dueDate: intake.dueDate });
      if (input.expectedProposalFingerprint && input.expectedProposalFingerprint !== fingerprint) return { valid: false, code: "ORDER_PROPOSAL_STALE", summary: "The conversion proposal changed." };
      return { valid: true, proposal: { orderIntakeSessionId: session.id, proposalFingerprint: fingerprint, kind: intake.kind, quoteId: intake.quoteId, summary: `Convert quote ${intake.quoteNumber} into one order. Quote prices, tax, selected options, and line grouping are preserved; production remains deferred.`, totalCents: null, lines: [], warnings: [], downstreamActionsExcluded: ["production_job_creation", "production_scheduling", "inventory_reservation", "fulfillment_creation", "payment_processing"] } };
    }
    if (intake.kind === "update") {
      const order = await storage.getOrderById(input.organizationId, intake.orderId);
      if (!order || String((order as any).status).toLowerCase() !== "new") return { valid: false, code: "ORDER_NOT_EDITABLE", summary: "Only orders still in the new state can be updated." };
      const proposalFingerprint = hash({ kind: intake.kind, orderId: intake.orderId, dueDate: intake.dueDate, status: (order as any).status, updatedAt: (order as any).updatedAt });
      if (input.expectedProposalFingerprint && input.expectedProposalFingerprint !== proposalFingerprint) return { valid: false, code: "ORDER_PROPOSAL_STALE", summary: "The order changed. Review a fresh update preview." };
      return { valid: true, proposal: { orderIntakeSessionId: session.id, proposalFingerprint, kind: intake.kind, orderId: intake.orderId, customerName: null, totalCents: Math.round(Number((order as any).total) * 100), lines: [], warnings: [], downstreamActionsExcluded: ["production_job_creation", "production_scheduling", "inventory_reservation", "fulfillment_creation", "payment_processing"], summary: `Update due date on order ${intake.orderNumber} to ${intake.dueDate.slice(0, 10)}.` } };
    }
    if (intake.purchaseOrder) {
      if (!intake.preparationLines && intake.lines.length !== intake.purchaseOrder.requestedLines?.length && intake.purchaseOrder.requestedLines) return { valid: false, code: "ORDER_INTAKE_INCOMPLETE", summary: "Resolve all requested PO lines before GO." };
      if (intake.purchaseOrder.optionConflict) return { valid: false, code: "ORDER_OPTION_CONTRADICTORY", summary: intake.purchaseOrder.optionConflict };
      if (intake.purchaseOrder.pricingChoice === "po") {
        try { await this.assertPurchaseOrderPricingPermission(input.organizationId, session.userId); }
        catch (error) { if (error instanceof AssistantOrderIntakeError) return { valid: false, code: error.code, summary: error.message }; throw error; }
      }
      const otherOrders = await db.select({ id: orders.id }).from(orders).where(and(eq(orders.organizationId, input.organizationId), sql`lower(btrim(${orders.poNumber})) = ${intake.purchaseOrder.poNumber.toLowerCase()}`)).limit(2);
      if (otherOrders.some(row => row.id !== session.orderId)) return { valid: false, code: "CUSTOMER_PO_DUPLICATE", summary: `An Order with customer PO ${intake.purchaseOrder.poNumber} already exists. Review it before creating another.` };
    }
    const [org, customer, contact] = await Promise.all([
      db.select().from(organizations).where(eq(organizations.id, input.organizationId)).limit(1).then((rows) => rows[0]),
      intake.customerId ? db.select().from(customers).where(and(eq(customers.id, intake.customerId), eq(customers.organizationId, input.organizationId))).limit(1).then((rows) => rows[0]) : Promise.resolve(null),
      intake.contactId ? db.select().from(customerContacts).where(and(eq(customerContacts.id, intake.contactId), eq(customerContacts.organizationId, input.organizationId))).limit(1).then((rows) => rows[0]) : Promise.resolve(null),
    ]);
    if (!org || (intake.customerId && !customer) || (intake.contactId && !contact) || (!customer && !contact)) return { valid: false, code: "ORDER_IDENTITY_REQUIRED", summary: "The selected customer or contact is no longer available." };
    if (customer && contact && contact.customerId !== customer.id) return { valid: false, code: "ORDER_IDENTITY_REQUIRED", summary: "The selected Contact does not belong to the selected Customer." };
    if (intake.preparationLines && customer && unsupportedPortalPricingFields(customer).length) return { valid: false, code: "ORDER_ACCOUNT_PRICING_UNSUPPORTED", summary: `This account has pricing modifiers not supported by the shared automatic pricing path (${unsupportedPortalPricingFields(customer).join(", ")}). Review pricing in the staff editor; normal pricing cannot be assumed.` };
    if ((intake.header?.discount ?? 0) > 0 || intake.lines.some(line => line.entry?.overridePriceCents != null)) {
      try { await this.assertPurchaseOrderPricingPermission(input.organizationId, session.userId); }
      catch (error) { if (error instanceof AssistantOrderIntakeError) return { valid: false, code: error.code, summary: error.message }; throw error; }
    }
    const poNumber = intake.header?.poNumber ?? intake.purchaseOrder?.poNumber;
    if (poNumber && !intake.purchaseOrder) {
      const duplicate = await db.select({ id: orders.id }).from(orders).where(and(eq(orders.organizationId, input.organizationId), sql`lower(btrim(${orders.poNumber})) = ${poNumber.trim().toLowerCase()}`)).limit(1);
      if (duplicate.length) return { valid: false, code: "CUSTOMER_PO_DUPLICATE", summary: `An Order with customer PO ${poNumber} already exists. Review it before creating another.` };
    }
    for (const line of intake.lines) {
      const snapshot = await this.loadDirectSnapshot(input.organizationId, line);
      const unresolved = unresolvedAssistantOrderOptionGroups({ tree: snapshot.tree, selections: line.pbv2Selections, selectionSources: line.pbv2SelectionSources });
      if (unresolved.length > 0) return { valid: false, code: "ORDER_OPTIONS_UNRESOLVED", summary: "Visible product options still need an explicit selection or explicit default acceptance." };
    }
    let priced: Awaited<ReturnType<OrderIntakeService["priceDirectLines"]>>;
    try {
      priced = await this.priceDirectLines(input.organizationId, intake.lines, intake.purchaseOrder);
    } catch (error) {
      if (error instanceof AssistantOrderIntakeError) return { valid: false, code: error.code, summary: error.message };
      const failure = orderIntakePricingFailure(error);
      return { valid: false, code: failure.code, summary: failure.summary, requiredSelectionKeys: failure.requiredSelectionKeys };
    }
    const totals = await calculateQuoteOrderTotals(priced.map(({ line, product, result }) => ({ productId: line.productId, linePrice: result.lineTotalCents / 100, isTaxable: product.isTaxable ?? true })), getOrganizationTaxSettings(org), customer, null, null, undefined, intake.header?.discount);
    const fingerprint = fingerprintDirectOrderProposal({ intake, organization: org, customer, contact, priced, totals });
    if (input.expectedProposalFingerprint && input.expectedProposalFingerprint !== fingerprint) return { valid: false, code: "ORDER_PROPOSAL_STALE", summary: "Order pricing or selected records changed." };
    return { valid: true, proposal: { organizationId: input.organizationId, intakeVersion: hash(intake), orderIntakeSessionId: session.id, proposalFingerprint: fingerprint, kind: intake.kind, header: intake.header ?? null, customerPoTotalCents: intake.customerPoTotalCents ?? null, customerId: intake.customerId, contactId: intake.contactId, customerName: intake.customerName, contactName: contact ? `${contact.firstName} ${contact.lastName}`.trim() : null, dueDate: intake.dueDate, purchaseOrder: intake.purchaseOrder ? { fileName: intake.purchaseOrder.fileName, poNumber: intake.purchaseOrder.poNumber, requestedDate: intake.purchaseOrder.requestedDate, address: intake.purchaseOrder.address, instructions: intake.purchaseOrder.instructions, sourceAttachmentId: intake.purchaseOrder.attachmentId, referenceOnly: true } : null, totalCents: Math.round(totals.total * 100), taxCents: Math.round(totals.taxAmount * 100), lines: priced.map(({ line, product, result, pricing, widthIn, heightIn }, index) => ({ productName: line.productName, productId: line.productId, quantity: line.quantity, measurementMode: product.measurementMode ?? null, dimensions: widthIn > 0 && heightIn > 0 ? { widthIn, heightIn, unit: "in" } : null, pbv2TreeVersionId: result.pbv2TreeVersionId, selections: configuredSelectionsForPlan(result, line), unitPriceCents: Math.round(result.lineTotalCents / line.quantity), totalCents: result.lineTotalCents, canonicalTotalCents: pricing.baseCalculatedTotalCents, pricingSource: pricing.hasPriceOverride ? (line.entry?.overridePriceCents != null ? "staff_override" : "po") : "canonical", poPrice: intake.purchaseOrder?.linePrices?.[index] ?? (intake.purchaseOrder?.linePricesCents[index] == null ? null : { basis: "unit", amountCents: intake.purchaseOrder.linePricesCents[index] }), versionCount: line.versionCount ?? null, poUnitPriceCents: intake.purchaseOrder?.linePricesCents[index] ?? null, poPriceDifferenceCents: intake.purchaseOrder?.linePricesCents[index] == null ? null : Math.round(pricing.baseCalculatedTotalCents / line.quantity) - intake.purchaseOrder.linePricesCents[index]!, minimumChargeApplied: (result.pbv2SnapshotJson as any)?.pbv2PricingSnapshot?.minimumApplied === true, warnings: [...(pricing.hasPriceOverride ? [`Authorized selling-price override: $${(pricing.effectiveTotalCents / 100).toFixed(2)} exact line total; canonical reference $${(pricing.baseCalculatedTotalCents / 100).toFixed(2)}. Unit price is rounded for display only.`] : []), ...(line.versionCount ? [`${line.versionCount} artwork versions across ${line.quantity} pieces. Confirm the version-to-artwork mapping in the existing artwork workflow; no artwork files are created.`] : [])] })), warnings: [...(intake.contactId ? [] : ["No contact is selected."]), ...(intake.purchaseOrder?.warnings ?? []), ...(intake.purchaseOrder?.address ? ["PO address is an internal review note. Confirm the structured shipping destination in the Order editor."] : []), ...(intake.purchaseOrder && !intake.purchaseOrder.extractedFieldsVerified ? ["Some PO fields could not be verified against extractable text. Review the source document before GO."] : [])], downstreamActionsExcluded: ["production_job_creation", "production_scheduling", "inventory_reservation", "fulfillment_creation", "payment_processing"], summary: `Create one order for ${intake.customerName}${intake.purchaseOrder ? ` from PO ${intake.purchaseOrder.poNumber}` : ""}, totaling $${totals.total.toFixed(2)} (tax $${totals.taxAmount.toFixed(2)}; shipping not included). Production remains deferred.` } };
  }

  async createConfirmedOrder(input: { organizationId: string; actorUserId: string; orderIntakeSessionId: string; proposalFingerprint: string }) {
    const session = await this.load(input.organizationId, input.orderIntakeSessionId);
    if (session.userId !== input.actorUserId) throw new AssistantOrderIntakeError("SESSION_FORBIDDEN", "Order proposal is not available to this user.");
    if (session.proposalFingerprint !== input.proposalFingerprint) throw new AssistantOrderIntakeError("ORDER_PROPOSAL_STALE", "The Order proposal changed. Review it again before GO.");
    if (session.status === "created" && session.orderId) {
      const order = await storage.getOrderById(input.organizationId, session.orderId);
      if (order) return { id: order.id, displayNumber: order.displayNumber ?? String(order.orderNumber), totalCents: Math.round(Number(order.total) * 100), sourceLink: `/orders/${order.id}` };
    }
    const validation = await this.revalidateCreateProposal({ organizationId: input.organizationId, orderIntakeSessionId: session.id, expectedProposalFingerprint: input.proposalFingerprint });
    if (!validation.valid) {
      const latest = await this.load(input.organizationId, session.id);
      if (latest.userId === input.actorUserId && latest.proposalFingerprint === input.proposalFingerprint && latest.status === "created" && latest.orderId) {
        const saved = await storage.getOrderById(input.organizationId, latest.orderId);
        if (saved) return { id: saved.id, displayNumber: saved.displayNumber ?? String(saved.orderNumber), totalCents: Math.round(Number(saved.total) * 100), sourceLink: `/orders/${saved.id}` };
      }
      throw new AssistantOrderIntakeError(validation.code, validation.summary);
    }
    const intake = session.intakeJson as Intake;
    if (intake.kind === "direct") {
      const order = await this.createConfirmedDirect(input, session, intake, validation.proposal);
      const saved = await storage.getOrderById(input.organizationId, order.id);
      if (!saved) throw new AssistantOrderIntakeError("ORDER_READBACK_FAILED", "The Order was created but could not be read back. Review the Orders list before retrying.");
      return { id: saved.id, displayNumber: saved.displayNumber ?? String(saved.orderNumber), totalCents: Math.round(Number(saved.total) * 100), sourceLink: `/orders/${saved.id}` };
    }
    const order = intake.kind === "update"
      ? await canonicalOrderOperations.updateEditableHeader({ organizationId: input.organizationId, actorUserId: input.actorUserId, orderId: intake.orderId, changes: { dueDate: intake.dueDate } as any, expectedUpdatedAt: (validation as any).orderUpdatedAt ?? undefined, auditDescription: `Assistant updated due date from confirmed intake ${session.id}.` })
      : intake.kind === "conversion"
      ? await canonicalOrderOperations.convertQuoteToOrder({ organizationId: input.organizationId, actorUserId: input.actorUserId, quoteId: intake.quoteId, options: { ...(intake.dueDate ? { dueDate: new Date(intake.dueDate) } : {}), productionIntakePolicy: "deferred" } as any })
      : await this.createDirect(input.organizationId, input.actorUserId, intake, validation.proposal);
    await db.transaction(async (tx) => {
      await tx.update(assistantOrderIntakeSessions).set({ status: "created", orderId: order.id, updatedAt: new Date() }).where(eq(assistantOrderIntakeSessions.id, session.id));
      await tx.insert(auditLogs).values({ organizationId: input.organizationId, userId: input.actorUserId, entityType: "order", entityId: order.id, actionType: intake.kind === "conversion" ? "assistant_quote_converted_to_order" : intake.kind === "update" ? "assistant_order_updated" : "assistant_order_created", description: `Assistant confirmed ${intake.kind === "conversion" ? "quote conversion" : intake.kind === "update" ? "editable order update" : "order creation"}${intake.kind === "update" ? "" : " with deferred production intake"}.`, newValues: { ...(intake.kind === "update" ? { dueDate: intake.dueDate } : { productionIntakePolicy: "deferred" }), assistantOrderIntakeSessionId: session.id } });
    });
    return { id: order.id, displayNumber: order.displayNumber ?? String(order.orderNumber), totalCents: Math.round(Number(order.total) * 100), sourceLink: `/orders/${order.id}` };
  }

  private async createConfirmedDirect(input: { organizationId: string; actorUserId: string; orderIntakeSessionId: string; proposalFingerprint: string }, session: AssistantOrderIntakeSessionRow, intake: DirectIntake, proposal: any) {
    return this.createDirect(input.organizationId, input.actorUserId, intake, proposal, async (payload) => withOperationalEventScope(() => db.transaction(async (tx) => {
      const poNumber = intake.header?.poNumber ?? intake.purchaseOrder?.poNumber;
      if (poNumber) await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${input.organizationId}), hashtext(${poNumber.trim().toLowerCase()}))`);
      await tx.execute(sql`select id from ${assistantOrderIntakeSessions} where ${assistantOrderIntakeSessions.id} = ${session.id} and ${assistantOrderIntakeSessions.organizationId} = ${input.organizationId} for update`);
      const [locked] = await tx.select().from(assistantOrderIntakeSessions).where(and(eq(assistantOrderIntakeSessions.id, session.id), eq(assistantOrderIntakeSessions.organizationId, input.organizationId))).limit(1);
      if (locked?.status === "created" && locked.orderId) {
        const [created] = await tx.select().from(orders).where(and(eq(orders.id, locked.orderId), eq(orders.organizationId, input.organizationId))).limit(1);
        if (created) return created;
      }
      if (!locked || locked.status !== "preview_ready" || locked.userId !== input.actorUserId || locked.proposalFingerprint !== input.proposalFingerprint) throw new AssistantOrderIntakeError("ORDER_PROPOSAL_STALE", "The PO proposal changed. Review it again before GO.");
      // Pin the records included in GO while revalidating and writing. A price,
      // active-tree or customer edit cannot slip between validation and commit.
      await tx.execute(sql`select id from ${organizations} where ${organizations.id} = ${input.organizationId} for update`);
      if (intake.customerId) await tx.execute(sql`select id from ${customers} where ${customers.id} = ${intake.customerId} and ${customers.organizationId} = ${input.organizationId} for update`);
      if (intake.contactId) await tx.execute(sql`select id from ${customerContacts} where ${customerContacts.id} = ${intake.contactId} and ${customerContacts.organizationId} = ${input.organizationId} for update`);
      for (const line of [...intake.lines].sort((a, b) => a.productId.localeCompare(b.productId))) {
        await tx.execute(sql`select id from ${products} where ${products.id} = ${line.productId} and ${products.organizationId} = ${input.organizationId} for update`);
        await tx.execute(sql`select id from ${pbv2TreeVersions} where ${pbv2TreeVersions.id} = ${line.pbv2TreeVersionId} and ${pbv2TreeVersions.organizationId} = ${input.organizationId} for update`);
      }
      const current = await this.revalidateCreateProposal({ organizationId: input.organizationId, orderIntakeSessionId: session.id, expectedProposalFingerprint: input.proposalFingerprint });
      if (!current.valid) throw new AssistantOrderIntakeError(current.code, current.summary);
      const duplicate = poNumber ? await tx.select({ id: orders.id }).from(orders).where(and(eq(orders.organizationId, input.organizationId), sql`lower(btrim(${orders.poNumber})) = ${poNumber.trim().toLowerCase()}`)).limit(1) : [];
      if (duplicate.length) throw new AssistantOrderIntakeError("CUSTOMER_PO_DUPLICATE", `An Order with customer PO ${poNumber} already exists. Review it before creating another.`);
      if (intake.purchaseOrder?.pricingChoice === "po") await this.assertPurchaseOrderPricingPermission(input.organizationId, input.actorUserId, tx);
      if ((intake.header?.discount ?? 0) > 0 || intake.lines.some(line => line.entry?.overridePriceCents != null)) await this.assertPurchaseOrderPricingPermission(input.organizationId, input.actorUserId, tx);
      const order = await canonicalOrderOperations.createInTransaction(tx, { organizationId: input.organizationId, actorUserId: input.actorUserId, payload, auditDescription: `Assistant created Order from confirmed intake ${session.id}; production deferred.` });
      await tx.update(assistantOrderIntakeSessions).set({ status: "created", orderId: order.id, updatedAt: new Date() }).where(eq(assistantOrderIntakeSessions.id, session.id));
      await tx.insert(auditLogs).values({ organizationId: input.organizationId, userId: input.actorUserId, entityType: "order", entityId: order.id, actionType: "assistant_order_created", description: "Assistant confirmed Order with deferred production intake.", newValues: { productionIntakePolicy: "deferred", assistantOrderIntakeSessionId: session.id, sourceAttachmentId: intake.purchaseOrder?.attachmentId, poNumber, customerPoTotalCents: intake.customerPoTotalCents } });
      return order;
    })));
  }

  private async createDirect(organizationId: string, actorUserId: string, intake: DirectIntake, proposal: any, create?: (payload: any) => Promise<any>) {
    if (intake.purchaseOrder?.pricingChoice === "po") await this.assertPurchaseOrderPricingPermission(organizationId, actorUserId);
    const priced = await this.priceDirectLines(organizationId, intake.lines, intake.purchaseOrder);
    const [org, customer, contact] = await Promise.all([
      db.select().from(organizations).where(eq(organizations.id, organizationId)).limit(1).then((rows) => rows[0]),
      intake.customerId ? db.select().from(customers).where(and(eq(customers.id, intake.customerId), eq(customers.organizationId, organizationId))).limit(1).then((rows) => rows[0]) : Promise.resolve(null),
      intake.contactId ? db.select().from(customerContacts).where(and(eq(customerContacts.id, intake.contactId), eq(customerContacts.organizationId, organizationId))).limit(1).then((rows) => rows[0]) : Promise.resolve(null),
    ]);
    if (!org || (intake.customerId && !customer) || (intake.contactId && !contact) || (!customer && !contact)) throw new AssistantOrderIntakeError("ORDER_IDENTITY_REQUIRED", "The selected customer or contact is unavailable.");
    const totals = await calculateQuoteOrderTotals(priced.map(({ product, line, result }) => ({ productId: product.id, linePrice: result.lineTotalCents / 100, isTaxable: product.isTaxable ?? true })), getOrganizationTaxSettings(org), customer, null, null, undefined, intake.header?.discount);
    if ((Math.round(totals.total * 100) !== proposal.totalCents || Math.round(totals.taxAmount * 100) !== proposal.taxCents || priced.some(({ result }, index) => result.lineTotalCents !== proposal.lines?.[index]?.totalCents))) {
      throw new AssistantOrderIntakeError("ORDER_PROPOSAL_STALE", "The canonical Order price changed after PO review. Prepare a fresh proposal before GO.");
    }
    const poNotes = intake.purchaseOrder ? [`Customer PO ${intake.purchaseOrder.poNumber} (${intake.purchaseOrder.fileName}; assistant conversation reference).`, ...(intake.purchaseOrder.requestedDate ? [`PO requested date: ${intake.purchaseOrder.requestedDate}.`] : []), ...(intake.purchaseOrder.address ? [`PO address for staff review: ${intake.purchaseOrder.address}`] : []), ...(intake.purchaseOrder.instructions ? [`PO instructions for staff review: ${intake.purchaseOrder.instructions}`] : [])].join("\n") : null;
    const payload = { ...intake.header, customerId: intake.customerId, contactId: intake.contactId, status: "new", dueDate: intake.dueDate, poNumber: intake.header?.poNumber ?? intake.purchaseOrder?.poNumber ?? null, notesInternal: [intake.header?.notesInternal, poNotes, intake.customerPoTotalCents != null ? `Customer PO total (reference only, not an authorized override): $${(intake.customerPoTotalCents / 100).toFixed(2)}.` : null].filter(Boolean).join("\n") || null, createdByUserId: actorUserId, taxRate: totals.taxRate, taxAmount: totals.taxAmount, taxableSubtotal: totals.taxableSubtotal, productionIntakePolicy: "deferred", lineItems: priced.map(({ product, line, result, pricing, widthIn, heightIn }, index) => ({ productId: product.id, productType: product.productTypeId ?? "wide_roll", description: line.entry?.description ?? product.name, width: widthIn, height: heightIn, quantity: line.quantity, unitPrice: result.lineTotalCents / 100 / line.quantity, totalPrice: result.lineTotalCents / 100,
      overridePriceCents: pricing.hasPriceOverride ? pricing.effectiveTotalCents : null,
      specsJson: mergePricingIntoSpecsJson({ specsJson: { ...(line.versionCount ? { artworkVersionCount: line.versionCount } : {}), ...(line.entry?.overrideReason ? { assistantOverrideReason: line.entry.overrideReason } : {}) }, pricing }),
      productionNotes: line.entry?.productionNotes ?? (line.versionCount ? `${line.versionCount} versions across ${line.quantity} pieces; confirm version-to-artwork mapping before production. PO is reference only.` : null),
      selectedOptions: result.pbv2SnapshotJson.selectedOptions ?? [], optionSelectionsJson: line.pbv2Selections, pbv2TreeVersionId: result.pbv2TreeVersionId, pbv2SnapshotJson: result.pbv2SnapshotJson, pricedAt: new Date(), sortOrder: index, taxAmount: totals.lineItemsWithTax[index]?.taxAmount ?? 0, isTaxableSnapshot: Boolean(product.isTaxable), requiresPrepress: Boolean((product as any).requiresPrepress), requiresProofApproval: Boolean((product as any).requiresProofApproval) })) } as any;
    return create ? create(payload) : canonicalOrderOperations.create({ organizationId, actorUserId, payload });
  }

  private async priceDirectLines(organizationId: string, lines: DirectLine[], source?: PurchaseOrderSource) {
    return Promise.all(lines.map(async (line, index) => {
      const snapshot = await this.loadDirectSnapshot(organizationId, line);
      const product = snapshot.product;
      const measurement = resolveProductMeasurement(product,snapshot.tree,line.width,line.height);
      const size = measurement.pricingDimensions;
      if (product.pbv2ActiveTreeVersionId !== line.pbv2TreeVersionId) throw new AssistantOrderIntakeError("ORDER_PROPOSAL_STALE", "The product pricing snapshot changed. Start a fresh order request.");
      const result = await priceLineItem({ organizationId, productId: product.id, quantity: line.quantity, widthIn: size.widthIn, heightIn: size.heightIn, pbv2ExplicitSelections: selectedValuesForPricing(line.pbv2Selections), pbv2TreeVersionIdOverride: line.pbv2TreeVersionId });
      // Legacy unit-only extraction could have mislabeled a total as a unit
      // price. It remains reference information, never an executable override.
      const poPrice = source?.linePrices?.[index] ?? null;
      const poTotal = purchaseOrderLineTotal(poPrice, line.quantity);
      if (source?.pricingChoice === "po" && poTotal === null) throw new AssistantOrderIntakeError("ORDER_PO_PRICE_UNRESOLVED", "Confirm the PO selling price and whether it is a unit price or line total. An order total requires explicit line allocation, tax and shipping review before GO.");
      const pricing = resolveLineItemEffectivePricing({ baseCalculatedTotalCents: result.lineTotalCents, quantity: line.quantity,
        override: line.entry?.overridePriceCents != null ? { mode: "override_total_after_margin", valueCents: line.entry.overridePriceCents, valuePercent: null } : source?.pricingChoice === "po" ? { mode: "override_total_after_margin", valueCents: poTotal, valuePercent: null } : null });
      return { line, product, pricing, result: { ...result, lineTotalCents: pricing.effectiveTotalCents }, widthIn: measurement.physicalDimensions.widthIn, heightIn: measurement.physicalDimensions.heightIn, treeVersionUpdatedAt: snapshot.treeVersionUpdatedAt };
    }));
  }
}

export const orderIntakeService = new OrderIntakeService();
