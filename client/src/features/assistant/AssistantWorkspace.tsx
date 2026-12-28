import * as React from "react";
import MarkdownIt from "markdown-it";
import { Bot, Expand, Maximize2, Minus, PanelBottom, PanelLeft, PanelRight, RefreshCw, Send, Square } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import { useArchiveAssistantConversations, useAssistantConversation, useAssistantConversationPlans, useAssistantConversations, useCancelAssistantPlan, useConfirmAssistantQuoteInternalNote, useContinueAssistantExecution, useCreateAssistantConversation, useCreateAssistantExecutionPlan, useUpdateAssistantConversation } from "@/hooks/useAssistantApi";
import { useAssistantWorkspace } from "./AssistantWorkspaceProvider";
import { useConversationSelection } from "./useConversationSelection";
import type { AssistantPresentation } from "./types";
import { useQuery } from '@tanstack/react-query';
import { resolveDocumentDisplayNumber } from '@shared/documentNumbering';
import type { Quote } from '@shared/schema';
import type { AssistantContextEnvelope } from "./types";
import type { AssistantStructuredCard } from "@shared/assistantContracts";
import { formatAssistantDisplayValue } from "@shared/assistantDisplay";
import { formatCustomerPoReference } from "@shared/quoteProposalPresentation";
import { isPurchasingCommand } from "@shared/purchasingAssistantCommands";
import { AssistantPlanCard, AssistantProductDraftProposalCard, AssistantProductPricingProposalCard, AssistantQuoteDraftProposalCard, AssistantQuoteNoteProposalCard, toAssistantPlanCardModel, toAssistantProductDraftProposal, toAssistantProductPricingProposal, toAssistantQuoteDraftProposal, toAssistantQuoteNoteProposal } from "./AssistantPlanCard";
import { AssistantProductManagementCardView, toAssistantProductManagementCard } from "./AssistantProductManagementCards";
import { ConfigurableProductConfirmationCardView, toConfigurableProductConfirmation, toConfigurableProductProposal } from "./AssistantConfigurableProductCards";
import { CanonicalProductIntentCardView, CanonicalProductIntentReviewProposalCard, toCanonicalProductIntentCard, toCanonicalProductIntentProposal } from "./AssistantCanonicalProductIntentCard";
import { AssistantGenericActionProposalCard, toGenericActionProposal } from "./AssistantGenericActionProposalCard";
import { assistantComposerHelper, assistantConversationLabel, visibleAssistantConversations } from "./assistantWorkspaceCore";
import { AssistantFloatingFrame } from "./AssistantFloatingFrame";
import { useAssistantConversationScroll } from "./useAssistantConversationScroll";
import { AssistantConversationSidebar } from "./AssistantConversationManagement";
import { AssistantWorkingIndicator, resolveAssistantWorkingState, TurnElapsed } from "./AssistantWorkingIndicator";
import { AssistantComposerInputs, AssistantImagePreviews } from "./AssistantComposerInputs";
import { assistantImageUrl, type AssistantDraftImage } from "./useAssistantDraftImages";
import { apiFetchBlob, apiRequest, ApiRequestError } from "@/lib/queryClient";
import type { AssistantResponseState } from "@shared/assistantContracts";
import { ASSISTANT_MESSAGE_MAX_CONTENT_CHARS, ASSISTANT_MESSAGE_TOO_LONG_MESSAGE } from "@shared/assistantContracts";

function QuoteContextLabel({quoteId}: {quoteId: string}) {
  // Observe the editor's authorized detail query for this tab without fetching a quote for chat.
  const {data} = useQuery<Quote & {customer?: {companyName?: string | null} | null}>({queryKey: ['/api/quotes', quoteId], enabled: false});
  if (!data || data.id !== quoteId) return <>Quote details</>;
  const number = resolveDocumentDisplayNumber({displayNumber: data.displayNumber, numberCore: data.numberCore, legacyNumber: data.quoteNumber});
  const customer = data.customer?.companyName || data.customerName;
  return <>{number ? 'Quote #' + number : 'Quote details'}{customer ? ' · ' + customer : ''}</>;
}

type AssistantResponsePresentation = "conversational" | "collection" | "record_summary" | "analytical" | "proposed_action" | "execution_result" | "diagnostic";

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function isPurchasingClarification(card: AssistantStructuredCard) {
  return card.kind === "missing_information" && card.details?.reviewKind === "vendor_purchasing" && !card.plan;
}

function PurchasingOriginal({ conversationId, attachmentId, fileName }: { conversationId: string; attachmentId: string; fileName: string }) {
  const [failed, setFailed] = React.useState(false);
  async function download() {
    try {
      const blob = await apiFetchBlob(assistantImageUrl(conversationId, attachmentId), { method: "GET" });
      const link = document.createElement("a");
      link.href = URL.createObjectURL(blob); link.download = fileName; link.click();
      window.setTimeout(() => URL.revokeObjectURL(link.href), 30_000);
      setFailed(false);
    } catch { setFailed(true); }
  }
  return <><button type="button" className="text-primary underline" onClick={download}>Download original: {fileName}</button>{failed && <p role="alert">Original unavailable. Do not verify until you can compare it.</p>}</>;
}

function clarificationView(card: AssistantStructuredCard) {
  if (card.kind !== "missing_information" || card.plan) return null;
  const purchasing = isPurchasingClarification(card);
  const missing = Array.isArray(card.details?.missing) ? card.details.missing.filter((item): item is string => !!text(item)) : [];
  const parameters = card.details?.parameters;
  const rows = (purchasing && Array.isArray(parameters) ? parameters : []).flatMap(row => {
    if (!isRecord(row)) return [];
    const label = text(row.label), value = text(row.value);
    return label && value ? [{ label, value }] : [];
  });
  const question = purchasing ? text(card.details?.question) ?? rows.find(row => row.label === "Still needed")?.value : missing[0] && `Still needed: ${missing[0]}`;
  const incomplete = purchasing && (!Array.isArray(parameters) || !rows.length || rows.length !== parameters.length);
  const unverified = rows.some(row => row.label === "Transcription" && row.value.startsWith("Unverified"));
  return purchasing || question ? { purchasing, question, incomplete, unverified, rows, missing } : null;
}

function diagnosticLabel(card: AssistantStructuredCard): string {
  if ("title" in card) return card.title;
  return "toolName" in card ? card.toolName : "Assistant diagnostic";
}

function diagnosticStatus(card: AssistantStructuredCard): string | null {
  return "toolStatus" in card && card.toolStatus ? card.toolStatus : "status" in card ? card.status : null;
}

function diagnosticDetails(card: AssistantStructuredCard): { category: string | null; code: string | null; step: string | null } {
  const details = "details" in card && isRecord(card.details) ? card.details : null;
  return {
    category: text(details?.failureCategory),
    code: text(details?.failureCode),
    step: text(details?.failingStep),
  };
}

function actionErrorMessage(error: unknown, fallback: string) {
  const message = error instanceof Error ? error.message : "";
  try {
    const parsed = JSON.parse(message.replace(/^\d+:\s*/, "")) as { error?: { message?: unknown } };
    return typeof parsed.error?.message === "string" && parsed.error.message.trim() ? parsed.error.message : fallback;
  } catch {
    return message || fallback;
  }
}

/** A typed "yes" can only consume the one server-issued confirmation token
 * for the exact pending pickup plan. It never creates or selects a command. */
export function responsePresentationForCards(presentation: AssistantResponsePresentation | undefined): AssistantResponsePresentation {
  return presentation === "collection" || presentation === "record_summary" || presentation === "analytical" || presentation === "proposed_action" || presentation === "execution_result" || presentation === "diagnostic"
    ? presentation
    : "conversational";
}

/** Source metadata belongs to the reply, even when several operations return
 * the same record. Walk only presented card details, never proposal internals. */
function replySourceLinks(cards: AssistantStructuredCard[]): AssistantSourceLink[] {
  const found: Array<AssistantSourceLink | null> = [];
  const visitDetails = (value: unknown, depth: number) => {
    if (depth > 8) return;
    if (Array.isArray(value)) { value.forEach(item => visitDetails(item, depth + 1)); return; }
    if (!isRecord(value)) return;
    for (const [key, item] of Object.entries(value)) {
      if (key === "sourceLinks" || key === "sources") {
        if (Array.isArray(item)) found.push(...item.map(sourceLink));
      } else if (key === "sourceLink" || key.endsWith("SourceLink")) {
        found.push(sourceLink(item));
      } else {
        visitDetails(item, depth + 1);
      }
    }
  };
  for (const card of cards) {
    if (card.kind === "source") found.push(...card.sources.map(sourceLink));
    if (card.kind === "public_web_sources") found.push(...card.sources.map(source => ({ ...source, external: true })));
    if ("sourceLinks" in card) found.push(...card.sourceLinks.map(sourceLink));
    if ("details" in card) visitDetails(card.details, 0);
  }
  return uniqueLinks(found.filter(link => link && (link.external ? /^https?:\/\//i.test(link.href) : /^\/(?![\\/])/.test(link.href))));
}

export function AssistantReplySources({ cards }: { cards: AssistantStructuredCard[] }) {
  const [expanded, setExpanded] = React.useState(false);
  const listId = React.useId();
  const sources = replySourceLinks(cards);
  if (!sources.length) return null;
  const labelCounts = new Map<string, number>();
  sources.forEach(source => labelCounts.set(source.label, (labelCounts.get(source.label) ?? 0) + 1));
  return <div className="text-[11px] text-muted-foreground">
    <button type="button" className="font-medium text-primary underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" aria-expanded={expanded} aria-controls={expanded ? listId : undefined} onClick={() => setExpanded(value => !value)}>Sources ({sources.length})</button>
    {expanded ? <ul id={listId} className="mt-1 space-y-0.5 text-xs">{sources.map(source => <li key={source.href}><a href={source.href} target={source.external ? "_blank" : undefined} rel={source.external ? "noreferrer" : undefined} className="text-primary underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">{source.label}{(labelCounts.get(source.label) ?? 0) > 1 ? <span className="ml-1 text-muted-foreground">{source.href}</span> : null}</a></li>)}</ul> : null}
  </div>;
}

function CollectionRows({ details, sources }: { details: unknown; sources: Array<{ href: string; label: string }> }) {
  const matches = isRecord(details) && Array.isArray(details.matches) ? details.matches : [];
  const rows = matches.flatMap((match) => {
    const item = isRecord(match) ? match : null;
    const link = item && isRecord(item.sourceLink) ? item.sourceLink : null;
    const href = text(link?.href);
    const label = text(item?.label) ?? text(link?.label);
    return href && label ? [{ href, label, secondary: text(item?.secondaryDescription), status: text(item?.status) }] : [];
  });
  const visible = rows.length ? rows : sources.map((source) => ({ href: source.href, label: source.label, secondary: null, status: null }));
  if (!visible.length) return null;
  return <div className="mt-3 divide-y rounded-lg border border-border/60 bg-card/30">{visible.slice(0, 10).map((row) => <a key={`${row.href}-${row.label}`} href={row.href} className="block px-3 py-2.5 text-sm transition-colors hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"><span className="font-medium text-foreground">{row.label}</span>{row.secondary ? <span className="ml-2 text-muted-foreground">{row.secondary}</span> : null}{row.status ? <span className="ml-2 text-xs text-muted-foreground">{formatAssistantDisplayValue(row.status)}</span> : null}</a>)}</div>;
}

function AnalyticalDetails({ details }: { details: unknown }) {
  const metrics = isRecord(details) && Array.isArray(details.metrics) ? details.metrics : [];
  if (!metrics.length) return null;
  return <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-3">{metrics.slice(0, 12).flatMap((metric) => {
    const item = isRecord(metric) ? metric : null;
    const label = text(item?.label);
    const value = typeof item?.value === "number" || typeof item?.value === "string" ? String(item.value) : null;
    return label && value ? [<div key={label} className="rounded-lg border border-border/70 bg-card/40 px-3 py-2"><p className="text-lg font-semibold tabular-nums">{value}</p><p className="text-xs leading-4 text-muted-foreground">{label}</p></div>] : [];
  })}</div>;
}

function formatSquareFeet(value: unknown): string | null {
  const squareFeet = numericValue(value);
  return squareFeet === null ? null : `${new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 }).format(squareFeet)} finished sq ft`;
}

function OperationalOrderSummaryDetails({ details }: { details: unknown }) {
  if (!isRecord(details) || !isRecord(details.operational)) return null;
  const operational = details.operational;
  const lineItems = Array.isArray(operational.lineItems) ? operational.lineItems.filter(isRecord) : [];
  const production = isRecord(operational.production) ? operational.production : null;
  const stations = production && Array.isArray(production.stations) ? production.stations.filter(isRecord) : [];
  const priority = text(operational.priority);
  const fulfillment = text(operational.fulfillmentStatus);
  const billing = text(operational.billingStatus);
  const total = numericValue(operational.orderTotal);
  const printProgressWarning = production && production.printProgressAvailable === false ? text(production.printProgressWarning) : null;
  return <div className="mt-3 space-y-3">
    <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
      {priority ? <div className="rounded-lg border border-border/70 bg-card/40 px-3 py-2 text-xs"><p className="font-medium">{formatAssistantDisplayValue(priority)}</p><p className="text-muted-foreground">Priority</p></div> : null}
      {fulfillment ? <div className="rounded-lg border border-border/70 bg-card/40 px-3 py-2 text-xs"><p className="font-medium">{formatAssistantDisplayValue(fulfillment)}</p><p className="text-muted-foreground">Fulfillment</p></div> : null}
      {billing ? <div className="rounded-lg border border-border/70 bg-card/40 px-3 py-2 text-xs"><p className="font-medium">{formatAssistantDisplayValue(billing)}</p><p className="text-muted-foreground">Billing</p></div> : null}
      {total !== null ? <div className="rounded-lg border border-border/70 bg-card/40 px-3 py-2 text-xs"><p className="font-medium tabular-nums">{new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(total)}</p><p className="text-muted-foreground">Order total</p></div> : null}
    </div>
    {lineItems.length ? <section className="overflow-hidden rounded-lg border border-border/60 bg-card/30"><div className="border-b border-border/60 bg-muted/20 px-3 py-2 text-xs font-medium text-muted-foreground">Line items · ordered pieces and finished geometry</div><div className="divide-y">{lineItems.slice(0, 25).map((line, index) => {
      const sequence = numericValue(line.sequence) ?? index + 1;
      const label = text(line.label) ?? "Order line";
      const product = text(line.productName) ?? text(line.materialName);
      const pieces = numericValue(line.orderedPieces);
      const dimensions = isRecord(line.dimensions) ? [numericValue(line.dimensions.widthInches), numericValue(line.dimensions.heightInches)] : null;
      const size = dimensions && dimensions[0] !== null && dimensions[1] !== null ? `${dimensions[0]} × ${dimensions[1]} in` : null;
      const sidedness = text(line.sidedness);
      const stationsForLine = Array.isArray(line.stations) ? line.stations.map(text).filter((value): value is string => Boolean(value)) : [];
      return <div key={`${sequence}-${label}-${index}`} className="px-3 py-2.5 text-sm"><p className="font-medium">Line {sequence} · {label}</p><p className="mt-0.5 text-xs text-muted-foreground">{[product, pieces === null ? null : `${new Intl.NumberFormat().format(pieces)} ordered pieces`, size, formatSquareFeet(line.finishedSquareFeet), sidedness === "unavailable" ? "Sidedness unavailable" : sidedness ? formatAssistantDisplayValue(sidedness) : null, stationsForLine.length ? stationsForLine.join(", ") : null].filter(Boolean).join(" · ")}</p></div>;
    })}</div></section> : null}
    {production ? <section className="rounded-lg border border-border/60 bg-card/30 px-3 py-2.5 text-sm"><p className="font-medium">Production</p><p className="mt-0.5 text-xs text-muted-foreground">{[`${numericValue(production.totalJobs) ?? 0} jobs`, `${numericValue(production.queuedJobs) ?? 0} queued`, `${numericValue(production.inProductionJobs) ?? 0} in production`, `${numericValue(production.completedJobs) ?? 0} completed`].join(" · ")}</p>{stations.length ? <p className="mt-1 text-xs text-muted-foreground">{stations.map((station) => `${text(station.stationLabel) ?? "Station"}: ${numericValue(station.jobCount) ?? 0}`).join(" · ")}</p> : null}{printProgressWarning ? <p className="mt-1 text-xs text-muted-foreground">{printProgressWarning}</p> : null}</section> : null}
  </div>;
}

function CustomerProductSalesDetails({ details }: { details: unknown }) {
  if (!isRecord(details)) return null;
  const rows = Array.isArray(details.rows) ? details.rows.filter(isRecord) : [];
  if (!rows.length) return null;
  const money = (value: unknown) => typeof value === "number" ? new Intl.NumberFormat(undefined, { style: "currency", currency: "USD" }).format(value / 100) : "—";
  return <div className="mt-3 space-y-2"><div className="overflow-x-auto rounded-lg border border-border/60 bg-card/30"><table className="w-full text-left text-sm"><thead className="border-b text-xs text-muted-foreground"><tr><th className="px-3 py-2">Product</th><th className="px-3 py-2 text-right">Revenue</th><th className="px-3 py-2 text-right">Qty.</th><th className="px-3 py-2 text-right">Invoices</th></tr></thead><tbody>{rows.slice(0, 25).map((row, index) => <tr key={`${text(row.label) ?? "product"}-${index}`} className="border-b last:border-0"><td className="px-3 py-2 font-medium">{text(row.label) ?? "Unnamed product"}</td><td className="px-3 py-2 text-right tabular-nums">{money(row.revenueCents)}</td><td className="px-3 py-2 text-right tabular-nums">{typeof row.quantity === "number" ? row.quantity : "—"}</td><td className="px-3 py-2 text-right tabular-nums">{typeof row.invoiceCount === "number" ? row.invoiceCount : "—"}</td></tr>)}</tbody></table></div>{Array.isArray(details.warnings) ? <p className="text-xs text-muted-foreground">{details.warnings.filter((warning): warning is string => typeof warning === "string").join(" ")}</p> : null}</div>;
}

/** Dedicated UI for a paused analytical report. The card treats every value
 * as presentation text; selection sends only the opaque candidate ID and the
 * optimistic resolution version back to the server. */
function CustomerResolutionSelectionCard({ card }: { card: AssistantStructuredCard }) {
  const rawCard = card as unknown as Record<string, unknown>;
  const details = isRecord(rawCard.details) ? rawCard.details : null;
  const resolution = details && isRecord(details.resolution)
    ? details.resolution
    : details && text(details.resolutionId)
      ? details
    : isRecord(rawCard.resolution)
      ? rawCard.resolution
      : null;
  const resolutionId = text(resolution?.resolutionId);
  const version = numericValue(resolution?.version);
  const candidates: Record<string, unknown>[] = Array.isArray(resolution?.candidates) ? resolution.candidates.filter(isRecord) : [];
  if (!resolutionId || version === null || !candidates.length) return null;

  return <section className="rounded-xl border border-border/70 bg-card/45 px-3 py-3 text-sm shadow-sm" data-testid="assistant-customer-resolution-card">
    <p className="font-medium text-foreground">{text(rawCard.title) ?? "Choose a company"}</p>
    <p className="mt-1 text-muted-foreground">{text(rawCard.summary) ?? "Choose the purchasing company for this report."}</p>
    <div className="mt-3 space-y-2">
      {candidates.map((candidate: Record<string, unknown>) => {
        const candidateId = text(candidate.candidateId);
        const companyName = text(candidate.companyName) ?? "Company";
        const companyStatus = text(candidate.companyStatus);
        const location = text(candidate.location);
        const reason = text(candidate.matchReason);
        const companyLink = isRecord(candidate.companyLink)
          ? sourceLink(candidate.companyLink)
          : text(candidate.companyPath)
            ? { href: text(candidate.companyPath)!, label: `Open ${companyName}` }
            : null;
        const relatedContacts = Array.isArray(candidate.relatedContactNames) ? candidate.relatedContactNames.map(text).filter((name: string | null): name is string => Boolean(name)) : [];
        if (!candidateId) return null;
        return <div key={candidateId} className="rounded-lg border border-border/60 bg-background/30 px-3 py-2.5">
          <div className="flex flex-wrap items-start justify-between gap-2"><div className="min-w-0"><p className="font-medium">{companyName}</p><p className="mt-0.5 text-xs text-muted-foreground">{[companyStatus, location].filter(Boolean).join(" · ")}</p></div></div>
          {reason ? <p className="mt-1 text-xs text-muted-foreground">{reason}</p> : null}
          {relatedContacts.length ? <p className="mt-1 text-xs text-muted-foreground">Related contacts: {relatedContacts.join(", ")}</p> : null}
          <div className="mt-2 flex flex-wrap gap-2">
            {companyLink ? <Button asChild type="button" size="sm" variant="outline"><a href={companyLink.href}>Open company</a></Button> : null}
          </div>
        </div>;
      })}
    </div>
  </section>;
}

function OrderOptionSelectionCard({ card }: { card: AssistantStructuredCard }) {
  const raw = card as unknown as Record<string, unknown>;
  const details = isRecord(raw.details) ? raw.details : null;
  const payload = details && isRecord(details.orderOptionSelection) ? details.orderOptionSelection : null;
  const productName = text(payload?.productName);
  const quantity = numericValue(payload?.quantity); const dimensions = isRecord(payload?.dimensions) ? payload.dimensions : null;
  const width = numericValue(dimensions?.widthIn); const height = numericValue(dimensions?.heightIn); const unit = text(dimensions?.unit) ?? "in";
  const groups = Array.isArray(payload?.groups) ? payload.groups.filter(isRecord) : [];
  return <section className="mt-3 rounded-xl border border-primary/30 bg-primary/5 px-3 py-3 text-sm shadow-sm" data-testid="assistant-order-option-selection-card">
    <p className="font-medium text-foreground">{text(raw.title) ?? "Order options needed"}</p>
    <p className="mt-1 text-muted-foreground">{productName}{quantity !== null ? ` · Quantity: ${quantity}` : ""}{width !== null && height !== null ? ` · ${width} × ${height} ${unit}` : ""}</p>
    <p className="mt-2 text-foreground">{text(raw.summary)}</p>
    <div className="mt-3 space-y-3">{groups.map((group) => {
      const nodeId = text(group.nodeId); const label = text(group.label) ?? "Option"; const choices = Array.isArray(group.choices) ? group.choices.filter(isRecord) : [];
      if (!nodeId || !choices.length) return null;
      return <div key={nodeId}><p>{text(group.question) ?? label}</p><ul>{choices.map(choice => <li key={text(choice.valueId)}>{text(choice.label)}{choice.isDefault === true ? " (Default)" : ""}</li>)}</ul></div>;
    })}</div>
  </section>;
}

type AssistantSourceLink = { href: string; label: string; external?: boolean };

function sourceLink(value: unknown): AssistantSourceLink | null {
  if (!isRecord(value)) return null;
  const href = text(value.href);
  const label = text(value.label);
  return href && label ? { href, label } : null;
}

function numericValue(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function formatQuantity(value: unknown, unit: unknown): string | null {
  const quantity = numericValue(value);
  if (quantity === null) return null;
  const label = text(unit);
  return `${new Intl.NumberFormat().format(quantity)}${label ? ` ${label}` : ""}`;
}

function productionLineLabel(item: Record<string, unknown>): string {
  const sequence = numericValue(item.lineItemSequence) ?? numericValue(item.lineSequence) ?? numericValue(item.displayNumber);
  const lineIdentity = sequence === null ? null : `Line ${sequence}`;
  const itemLabel = text(item.lineItemLabel) ?? text(item.productName) ?? text(item.label) ?? "Production item";
  return lineIdentity ? `${lineIdentity} · ${itemLabel}` : itemLabel;
}

function productionDueLabel(item: Record<string, unknown>): string | null {
  const dueState = text(item.dueState);
  if (dueState) return formatAssistantDisplayValue(dueState);
  if (item.overdue === true) return "Overdue";
  const dueDate = text(item.dueDate);
  if (!dueDate) return null;
  const parsed = new Date(dueDate);
  return Number.isNaN(parsed.getTime()) ? `Due ${dueDate}` : `Due ${parsed.toLocaleDateString()}`;
}

function uniqueLinks(links: Array<AssistantSourceLink | null>): AssistantSourceLink[] {
  const unique = new Map<string, AssistantSourceLink>();
  links.forEach((link) => {
    if (link && !unique.has(link.href)) unique.set(link.href, link);
  });
  return Array.from(unique.values());
}

function ProductionReportingDetails({ details }: { details: unknown }) {
  if (!isRecord(details)) return null;
  const stations = Array.isArray(details.stations) ? details.stations.filter(isRecord) : [];
  const categories = Array.isArray(details.categories) ? details.categories.filter(isRecord) : [];
  const urgentJobs = Array.isArray(details.urgentJobs) ? details.urgentJobs.filter(isRecord) : Array.isArray(details.attentionItems) ? details.attentionItems.filter(isRecord) : [];
  const metrics = stations.flatMap((station) => {
    const label = text(station.stationLabel);
    const activeJobs = numericValue(station.activeJobs);
    if (!label || activeJobs === null) return [];
    const lines = numericValue(station.uniqueLineItems) ?? numericValue(station.activeLineItems) ?? numericValue(station.lineItemCount);
    const orders = numericValue(station.uniqueOrders) ?? numericValue(station.orderCount);
    const remaining = formatQuantity(station.remainingQuantity ?? station.totalRemainingQuantity, station.quantityUnit);
    const detail = [
      `${activeJobs} active ${activeJobs === 1 ? "job" : "jobs"}`,
      lines === null ? null : `${lines} ${lines === 1 ? "line" : "lines"}`,
      orders === null ? null : `${orders} ${orders === 1 ? "order" : "orders"}`,
      remaining ? `${remaining} remaining` : null,
      typeof station.overdueJobs === "number" ? `${station.overdueJobs} overdue` : null,
    ].filter(Boolean).join(" · ");
    return [{ label, value: activeJobs, detail }];
  });
  const groups = new Map<string, { key: string; items: Record<string, unknown>[] }>();
  urgentJobs.forEach((item, index) => {
    const key = text(item.orderId) ?? text(item.orderNumber) ?? text(item.productionJobId) ?? text(item.jobId) ?? `item-${index}`;
    const group = groups.get(key) ?? { key, items: [] };
    group.items.push(item);
    groups.set(key, group);
  });
  const orderGroups = Array.from(groups.values());
  return <div className="mt-3 space-y-3">
    {metrics.length ? <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">{metrics.slice(0, 12).map((metric) => <div key={metric.label} className="rounded-lg border border-border/70 bg-card/40 px-3 py-2"><p className="text-lg font-semibold tabular-nums">{metric.value}</p><p className="text-xs leading-4 text-muted-foreground">{metric.label}</p><p className="text-[11px] text-muted-foreground">{metric.detail}</p></div>)}</div> : null}
    {categories.length ? <div className="grid grid-cols-2 gap-2">{categories.map((category) => {
      const label = text(category.label);
      const available = category.available === true;
      const value = typeof category.count === "number" ? String(category.count) : "Unavailable";
      return label ? <div key={label} className="rounded-lg border border-border/70 bg-card/40 px-3 py-2"><p className="font-medium">{value}</p><p className="text-xs text-muted-foreground">{label}{!available ? " — unavailable" : ""}</p></div> : null;
    })}</div> : null}
    {orderGroups.length ? <div className="space-y-3">{orderGroups.map((group) => {
      const first = group.items[0]!;
      const orderNumber = text(first.orderNumber);
      const customer = text(first.customerName);
      const due = productionDueLabel(first);
      const orderLink = uniqueLinks(group.items.map((item) => sourceLink(item.orderSourceLink)))[0] ?? null;
      return <section key={group.key} className="overflow-hidden rounded-lg border border-border/60 bg-card/30">
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 border-b border-border/60 bg-muted/20 px-3 py-2">
          <div><p className="font-medium text-sm">{orderNumber ? `Order ${orderNumber}` : "Production order"}{customer ? ` · ${customer}` : ""}</p>{due ? <p className="text-xs text-muted-foreground">{due}</p> : null}</div>
          {orderLink ? <a href={orderLink.href} className="text-xs font-medium text-primary underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">{orderLink.label}</a> : null}
        </div>
        <div className="divide-y">{group.items.map((item, index) => {
          const jobLink = uniqueLinks([sourceLink(item.productionJobSourceLink), sourceLink(item.sourceLink)]).find((link) => link.href !== orderLink?.href) ?? null;
          const unit = item.quantityUnit;
          const ordered = formatQuantity(item.orderedQuantity, unit);
          const completed = formatQuantity(item.completedQuantity, unit);
          const remaining = formatQuantity(item.remainingQuantity, unit);
          const progressUnavailable = item.progressAvailable === false || (remaining === null && text(item.progressWarning));
          const station = text(item.stationLabel);
          const status = text(item.productionStatus) ?? text(item.status);
          const reason = text(item.inclusionReason) ?? text(item.reason);
          return <div key={`${text(item.orderLineItemId) ?? text(item.productionJobId) ?? text(item.jobId) ?? "line"}-${index}`} className="px-3 py-2.5 text-sm">
            <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-1"><div className="min-w-0"><p className="font-medium text-foreground">{productionLineLabel(item)}</p><p className="mt-0.5 text-xs text-muted-foreground">{[station, status, productionDueLabel(item)].filter(Boolean).join(" · ") || "Production details unavailable"}</p></div>{jobLink ? <a href={jobLink.href} className="shrink-0 text-xs font-medium text-primary underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">{jobLink.label}</a> : null}</div>
            {progressUnavailable ? <p className="mt-1 text-xs text-muted-foreground">{ordered ? `Ordered: ${ordered} · ` : ""}Print progress unavailable{item.progressWarning ? ` · ${String(item.progressWarning)}` : ""}</p> : (ordered || completed || remaining) ? <p className="mt-1 text-xs text-muted-foreground">{[ordered ? `Ordered: ${ordered}` : null, completed ? `Completed: ${completed}` : null, remaining ? `Remaining: ${remaining}` : null].filter(Boolean).join(" · ")}</p> : null}
            {reason ? <p className="mt-1 text-xs text-muted-foreground">{reason}</p> : null}
          </div>;
        })}</div>
      </section>;
    })}</div> : null}
  </div>;
}

// Only known lookup results belong in the disclosure. New card kinds may require input.
const lookupKinds = new Set(["search_results", "customer_summary", "order_summary", "product_summary", "operational_metrics", "current_context", "production_queue_summary", "station_comparison", "attention_summary", "urgent_job_list", "order_due_summary", "completed_job_summary", "customer_product_sales", "uninvoiced_order_summary", "revenue_gap_explanation"]);

function isLookupCard(card: AssistantStructuredCard) {
  if (card.kind === "source" || card.kind === "public_web_sources") return true;
  if (card.kind === "tool_status") return card.status === "succeeded";
  if (card.kind === "notice") return card.tone === "info";
  if (card.plan || card.details?.configurableProduct) return false;
  // The operator uses partial_result for successful reads without a dedicated renderer.
  if (card.kind === "partial_result") return card.toolStatus === "succeeded";
  return lookupKinds.has(card.kind) && (!card.toolStatus || card.toolStatus === "succeeded");
}

export function ResultCards({
  cards,
  context,
  onCancelPlan,
  onConfirmPlan,
  onCreatePlan,
  onMatchMaterial,
  supersededProposalIds,
  executionPlans,
  cancellingPlanId,
  confirmingPlanId,
  diagnosticsEnabled = false,
  diagnosticReference = null,
  presentation: serverPresentation,
  responseState,
  onRetry,
  conversationId,
  historical = false,
  narrativeContent,
}: {
  cards: AssistantStructuredCard[];
  context: AssistantContextEnvelope;
  onCancelPlan: (planId: string, expectedPlanVersion: number) => Promise<unknown>;
  onConfirmPlan: (input: { planId: string; expectedPlanVersion: number; confirmationToken: string; context: AssistantContextEnvelope }) => Promise<unknown>;
  onCreatePlan: (turnId: string) => Promise<unknown>;
  onMatchMaterial?: (selection:{turnId:string;lineIndex:number;materialId:string})=>Promise<unknown>;
  supersededProposalIds?: ReadonlySet<string>;
  executionPlans: Record<string, { turnId: string; plan: unknown; confirmationToken: string | null }>;
  cancellingPlanId?: string;
  confirmingPlanId?: string;
  diagnosticsEnabled?: boolean;
  correlationId?: string | null;
  diagnosticReference?: string | null;
  presentation?: AssistantResponsePresentation;
  responseState?: AssistantResponseState;
  onRetry?: () => void;
  conversationId?: string | null;
  historical?: boolean;
  narrativeContent?: string;
}) {
  const [diagnosticsOpen, setDiagnosticsOpen] = React.useState(false);
  const [lookupsOpen, setLookupsOpen] = React.useState(false);
  const [technicalDiagnostics, setTechnicalDiagnostics] = React.useState<any[] | null>(null);
  const [technicalDiagnosticsError, setTechnicalDiagnosticsErrorState] = React.useState<string | null>(null);
  const [technicalDiagnosticsLoading, setTechnicalDiagnosticsLoading] = React.useState(false);
  const [technicalDiagnosticsCopyStatus, setTechnicalDiagnosticsCopyStatus] = React.useState<"copied" | "failed" | null>(null);
  // A turn correlation ID is not proof that a diagnostic record was saved.
  const publicDiagnosticReference = cards.map((card: any) => card.details?.diagnosticReference).find((value) => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{7,159}$/.test(value)) ?? null;
  // Historical planner cards carried their diagnostic reference in the saved
  // error text instead of a dedicated field. Accept only that bounded format.
  const historicalDiagnosticReference = cards.flatMap(card => card.kind === "provider_unavailable" ? [card.summary]
    : card.kind === "product_validation_errors" && Array.isArray(card.details?.errors) ? card.details.errors : [])
    .flatMap(value => typeof value === "string" ? value.match(/\b(?:aip|pic|pso)-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\b/i)?.[0] ?? [] : [])[0];
  const correlationId = diagnosticReference ?? publicDiagnosticReference ?? historicalDiagnosticReference;
  const diagnosticLookupReference = correlationId;
  const setTechnicalDiagnosticsError = (message: string | null) => setTechnicalDiagnosticsErrorState(message ? (message.includes("Reference:") ? message : `${message} Reference: ${diagnosticLookupReference ?? "Unavailable"}`) : null);
  const fetch = ((input: RequestInfo | URL, init?: RequestInit) => Promise.race([
    globalThis.fetch(input, init),
    new Promise<Response>((_, reject) => window.setTimeout(() => reject(new Error(`Diagnostic record could not be loaded. Reference: ${diagnosticLookupReference ?? "Unavailable"}`)), 10_000)),
  ])) as typeof globalThis.fetch;
  const [genericCreateErrors, setGenericCreateErrors] = React.useState<Record<string, string>>({});
  const [genericCreatingTurns, setGenericCreatingTurns] = React.useState<Record<string, boolean>>({});
  const [genericConfirmErrors, setGenericConfirmErrors] = React.useState<Record<string, string>>({});
  const genericCreationsInFlight = React.useRef(new Map<string, Promise<unknown>>());
  const genericConfirmationsInFlight = React.useRef(new Map<string, Promise<unknown>>());
  const presentation = responsePresentationForCards(serverPresentation);
  // Defense in depth for turns persisted before the response-contract fix.
  const visibleCards = cards.filter((card) => (card as { kind: string }).kind !== "response_presentation" && card.kind !== "source"
    && !(card.kind === "tool_warning" && card.title === "Operator did not finish" && card.summary === narrativeContent)
    && !(card.kind === "partial_result" && card.sourceLinks.length > 0 && card.summary === "Sources used in this response."));
  const cardList = React.useRef<HTMLDivElement>(null);
  const latestCanonicalRevision = new Map<string, { revision: number; fingerprint: string }>();
  for (const card of visibleCards) {
    const canonical = toCanonicalProductIntentCard(card);
    if (!canonical?.proposalId) continue;
    const current = latestCanonicalRevision.get(canonical.proposalId);
    if (!current || canonical.revision > current.revision) latestCanonicalRevision.set(canonical.proposalId, { revision: canonical.revision, fingerprint: canonical.fingerprint });
  }
  if (!visibleCards.length && !responseState?.retryable) return null;
  const lookups = visibleCards.filter(isLookupCard);
  const diagnosticCards = visibleCards.filter((card: any) => ["tool_warning", "provider_unavailable", "permission_denied", "not_found", "partial_result"].includes(card.kind)
    || (card.kind === "product_validation_errors" && Array.isArray(card.details?.errors) && card.details.errors.some((value: unknown) => typeof value === "string" && /\b(?:pic|pso)-[0-9a-f-]{36}\b/i.test(value))));
  const createGenericPlan = async (turnId: string) => {
    const existing = genericCreationsInFlight.current.get(turnId);
    if (existing) return existing;
    const creation = (async () => {
      setGenericCreatingTurns((current) => ({ ...current, [turnId]: true }));
      try {
        const result = await onCreatePlan(turnId);
        setGenericCreateErrors((current) => { const { [turnId]: _removed, ...remaining } = current; return remaining; });
        return result;
      } catch (error) {
        setGenericCreateErrors((current) => ({ ...current, [turnId]: actionErrorMessage(error, "The server could not prepare this plan.") }));
        return undefined;
      } finally {
        genericCreationsInFlight.current.delete(turnId);
        setGenericCreatingTurns((current) => { const { [turnId]: _removed, ...remaining } = current; return remaining; });
      }
    })();
    genericCreationsInFlight.current.set(turnId, creation);
    return creation;
  };
  const confirmGenericPlan = async (input: { planId: string; expectedPlanVersion: number; confirmationToken: string; context: AssistantContextEnvelope }) => {
    const existing = genericConfirmationsInFlight.current.get(input.planId);
    if (existing) return existing;
    const confirmation = (async () => {
      try {
        const result = await onConfirmPlan(input);
        setGenericConfirmErrors((current) => { const { [input.planId]: _removed, ...remaining } = current; return remaining; });
        return result;
      } catch (error) {
        setGenericConfirmErrors((current) => ({ ...current, [input.planId]: actionErrorMessage(error, "The server did not confirm this plan.") }));
        return undefined;
      } finally {
        genericConfirmationsInFlight.current.delete(input.planId);
      }
    })();
    genericConfirmationsInFlight.current.set(input.planId, confirmation);
    return confirmation;
  };
  const renderCard = (card: AssistantStructuredCard, index: number) => {
    const clarification = clarificationView(card);
    if (clarification && card.kind === "missing_information" && clarification.purchasing) {
      if (card.details?.continuePreparation === true) return <p key={index} role="status" className="text-sm">{card.summary}</p>;
      const { rows, incomplete, unverified, question } = clarification;
      const original = rows.find(row => row.label === "Original")?.value;
      const attachmentId = text(card.details?.sourceAttachmentId);
      const acknowledgement = text(card.details?.acknowledgement);
      const fields = <dl className="divide-y">{rows.filter(row => !incomplete || row.label !== "Still needed").map(({ label, value }, i) => <div key={i} className="py-1">
        <dt className="break-words font-medium">{label}</dt><dd className="whitespace-pre-wrap break-words">{value}</dd>
      </div>)}</dl>;
      return <section key={index} className="space-y-2 rounded-xl border border-border/70 bg-card px-3 py-3 text-sm">
        <h3 className="font-semibold">{card.title}</h3>
        {acknowledgement && <p role="status" className="text-sm">{acknowledgement}</p>}
        <p>{incomplete ? "The full transcription is unavailable. Request a fresh review before verifying it." : question ?? card.summary}</p>
        <details><summary className="cursor-pointer font-medium">Review original and all document fields</summary>
          {unverified && <p>Compare the entries below with every page, including fields marked not supplied. Checking the transcription is not GO.</p>}
          {conversationId && attachmentId && original ? <PurchasingOriginal conversationId={conversationId} attachmentId={attachmentId} fileName={original} /> : <p>Use the original attachment in this conversation for comparison.</p>}
          {fields}</details>
      </section>;
    }
    const configurableProposal = toConfigurableProductProposal(card);
    if (configurableProposal) {
      const created = executionPlans[configurableProposal.turnId];
      if (created) {
        const planCard = { kind: "action_plan", title: configurableProposal.title, plan: { ...(created.plan as object), confirmationToken: created.confirmationToken } };
        const plan = toAssistantPlanCardModel(planCard);
        return plan ? <AssistantPlanCard key={`plan-${plan.id}-${index}`} card={planCard} context={context} onCancel={onCancelPlan} onConfirm={onConfirmPlan} cancelling={cancellingPlanId === plan.id} confirming={confirmingPlanId === plan.id} /> : null;
      }
      return <ConfigurableProductConfirmationCardView key={`configurable-${configurableProposal.turnId}-${index}`} confirmation={configurableProposal.confirmation} onCreatePlan={() => void onCreatePlan(configurableProposal.turnId)} />;
    }
    const configurableBlocked = toConfigurableProductConfirmation((card as any)?.details?.configurableProduct);
    if (configurableBlocked && !configurableBlocked.ready) return <ConfigurableProductConfirmationCardView key={`configurable-blocked-${index}`} confirmation={configurableBlocked} />;
    const canonicalProductIntent = toCanonicalProductIntentCard(card);
    if (canonicalProductIntent) return <CanonicalProductIntentCardView key={`canonical-product-intent-${canonicalProductIntent.revision}-${index}`} card={canonicalProductIntent} />;
    const canonicalProductIntentProposal = toCanonicalProductIntentProposal(card);
    if (canonicalProductIntentProposal) {
      const created = executionPlans[canonicalProductIntentProposal.turnId];
      if (created) {
        const planCard = { kind: "action_plan", title: canonicalProductIntentProposal.title, plan: { ...(created.plan as object), confirmationToken: created.confirmationToken } };
        const plan = toAssistantPlanCardModel(planCard);
        return plan ? <AssistantPlanCard key={`plan-${plan.id}-${index}`} card={planCard} context={context} onCancel={onCancelPlan} onConfirm={onConfirmPlan} cancelling={cancellingPlanId === plan.id} confirming={confirmingPlanId === plan.id} /> : null;
      }
      const current = latestCanonicalRevision.get(canonicalProductIntentProposal.proposalId);
      const stale = Boolean(current && (current.revision !== canonicalProductIntentProposal.revision || current.fingerprint !== canonicalProductIntentProposal.fingerprint));
      return <CanonicalProductIntentReviewProposalCard key={`canonical-product-intent-proposal-${canonicalProductIntentProposal.turnId}-${index}`} proposal={canonicalProductIntentProposal} onCreatePlan={createGenericPlan} creating={genericCreatingTurns[canonicalProductIntentProposal.turnId]} error={genericCreateErrors[canonicalProductIntentProposal.turnId]} stale={stale} />;
    }
    const productCard = toAssistantProductManagementCard(card);
    if (productCard) return <AssistantProductManagementCardView key={`product-${productCard.kind}-${index}`} card={productCard} />;
    const pricingProposal = toAssistantProductPricingProposal(card);
    if (pricingProposal) {
      const created = executionPlans[pricingProposal.turnId];
      if (created) {
        const planCard = { kind: "action_plan", title: pricingProposal.title, plan: { ...(created.plan as object), confirmationToken: created.confirmationToken } };
        const plan = toAssistantPlanCardModel(planCard);
        return plan ? <AssistantPlanCard key={`plan-${plan.id}-${index}`} card={planCard} context={context} onCancel={onCancelPlan} onConfirm={onConfirmPlan} cancelling={cancellingPlanId === plan.id} confirming={confirmingPlanId === plan.id} /> : null;
      }
      return <AssistantProductPricingProposalCard key={`proposal-${pricingProposal.turnId}-${index}`} proposal={pricingProposal} onCreatePlan={onCreatePlan} />;
    }
    const productProposal = toAssistantProductDraftProposal(card);
    if (productProposal) {
      const created = executionPlans[productProposal.turnId];
      if (created) {
        const planCard = { kind: "action_plan", title: productProposal.title, plan: { ...(created.plan as object), confirmationToken: created.confirmationToken } };
        const plan = toAssistantPlanCardModel(planCard);
        return plan ? <AssistantPlanCard key={`plan-${plan.id}-${index}`} card={planCard} context={context} onCancel={onCancelPlan} onConfirm={onConfirmPlan} cancelling={cancellingPlanId === plan.id} confirming={confirmingPlanId === plan.id} /> : null;
      }
      return <AssistantProductDraftProposalCard key={`proposal-${productProposal.turnId}-${index}`} proposal={productProposal} onCreatePlan={onCreatePlan} />;
    }
    const quoteDraftProposal = toAssistantQuoteDraftProposal(card);
    if (quoteDraftProposal) {
      const created = executionPlans[quoteDraftProposal.turnId];
      if (created) {
        const planCard = { kind: "action_plan", title: quoteDraftProposal.title, plan: { ...(created.plan as object), confirmationToken: created.confirmationToken } };
        const plan = toAssistantPlanCardModel(planCard);
        return plan ? <AssistantPlanCard key={`plan-${plan.id}-${index}`} card={planCard} context={context} onCancel={onCancelPlan} onConfirm={onConfirmPlan} onResume={() => createGenericPlan(quoteDraftProposal.turnId)} resuming={genericCreatingTurns[quoteDraftProposal.turnId]} confirmationError={genericCreateErrors[quoteDraftProposal.turnId]} cancelling={cancellingPlanId === plan.id} confirming={confirmingPlanId === plan.id} /> : null;
      }
      return <AssistantQuoteDraftProposalCard key={`proposal-${quoteDraftProposal.turnId}-${index}`} proposal={quoteDraftProposal} onCreatePlan={createGenericPlan} creating={genericCreatingTurns[quoteDraftProposal.turnId]} error={genericCreateErrors[quoteDraftProposal.turnId]} />;
    }
    const proposal = toAssistantQuoteNoteProposal(card);
    if (proposal) {
      const created = executionPlans[proposal.turnId];
      if (created) {
        const planCard = { kind: "action_plan", title: proposal.title, plan: { ...(created.plan as object), confirmationToken: created.confirmationToken } };
        const plan = toAssistantPlanCardModel(planCard);
        return plan ? <AssistantPlanCard key={`plan-${plan.id}-${index}`} card={planCard} context={context} onCancel={onCancelPlan} onConfirm={onConfirmPlan} cancelling={cancellingPlanId === plan.id} confirming={confirmingPlanId === plan.id} /> : null;
      }
      return <AssistantQuoteNoteProposalCard key={`proposal-${proposal.turnId}-${index}`} proposal={proposal} onCreatePlan={onCreatePlan} />;
    }
    const genericProposal = toGenericActionProposal(card, visibleCards);
    if (genericProposal) {
      const created = executionPlans[genericProposal.turnId];
      const savedProposalId=(card as {plan?:{proposalId?:string}}).plan?.proposalId;
      const retired = (historical && isPurchasingCommand(genericProposal.command)) || Boolean(savedProposalId && supersededProposalIds?.has(savedProposalId));
      if (created) {
        const planCard = { kind: "action_plan", title: genericProposal.title, plan: { ...(created.plan as object), confirmationToken: created.confirmationToken } };
        const plan = toAssistantPlanCardModel(planCard);
        return plan ? <AssistantPlanCard key={`plan-${plan.id}-${index}`} card={planCard} context={context} onCancel={retired ? undefined : onCancelPlan} onConfirm={retired ? undefined : confirmGenericPlan} onMatchMaterial={retired?undefined:onMatchMaterial} cancelling={cancellingPlanId === plan.id} confirming={confirmingPlanId === plan.id} allowGenericConfirmation genericActionLabel={genericProposal.humanAction} confirmationError={genericConfirmErrors[plan.id]} /> : null;
      }
      if (retired) return <p key={index} className="text-sm text-muted-foreground">Earlier review: {genericProposal.title}</p>;
      return <AssistantGenericActionProposalCard key={`proposal-${genericProposal.turnId}-${index}`} proposal={genericProposal} onCreatePlan={createGenericPlan} creating={genericCreatingTurns[genericProposal.turnId]} error={genericCreateErrors[genericProposal.turnId]} />;
    }
    const plan = toAssistantPlanCardModel(card);
    if (plan) return <AssistantPlanCard key={`plan-${plan.id}-${index}`} card={card} context={context} onCancel={onCancelPlan} onConfirm={onConfirmPlan} cancelling={cancellingPlanId === plan.id} confirming={confirmingPlanId === plan.id} />;
    if (card.kind === "notice") return card.detailSummary
      ? <details key={index} className="text-sm"><summary className="cursor-pointer">{card.detailSummary}</summary><p>{card.body}</p></details>
      : <p key={index} className="text-sm">{card.body}</p>;
    if (card.kind === "tool_status") return <p key={index} className="text-sm">{card.detail || `Lookup: ${card.status.replace(/_/g, " ")}`}</p>;
    if (card.kind === "source" || card.kind === "public_web_sources") return null;
    if (diagnosticCards.includes(card) || (lookupKinds.has(card.kind) && card.toolStatus && card.toolStatus !== "succeeded")) {
      if (card.kind === "tool_warning" && card.title === "Technical diagnostic available" && card.details?.diagnosticReference && !card.toolStatus) return null;
      return <div key={index} className="text-sm"><p>{card.summary}</p></div>;
    }
    if (card.kind === "customer_resolution") return <CustomerResolutionSelectionCard key={`${card.kind}-${index}`} card={card} />;
    if (card.kind === "quote_intake_summary") {
      const preview = (card.details ?? {}) as Record<string, any>;
      const money = (cents: unknown) => typeof cents === "number" ? `$${(cents / 100).toFixed(2)}` : "Unavailable";
      if (preview.quote?.id && Array.isArray(preview.changes)) {
        const showChange = (value: unknown) => {
          if (value === null || value === undefined) return "—";
          if (typeof value !== "string" || !value.startsWith("{")) return String(value);
          try {
            const parsed = JSON.parse(value) as Record<string, unknown>;
            return Object.entries(parsed).map(([field, item]) => `${field}: ${typeof item === "object" ? JSON.stringify(item) : String(item)}`).join("; ");
          } catch { return value; }
        };
        return <section key={`${card.kind}-${index}`} className="rounded-xl border border-border/70 bg-card px-3 py-3 text-sm shadow-sm">
          <p className="font-semibold text-foreground">{card.title}: {preview.quote.displayNumber}</p>
          <a className="mt-1 inline-block text-xs font-medium text-primary underline-offset-2 hover:underline" href={`/quotes/${encodeURIComponent(preview.quote.id)}`}>Open current Quote {preview.quote.displayNumber}</a>
          <p className="mt-1 text-xs text-muted-foreground">Draft Quote revision {preview.expectedRevision}. Only the fields and lines below will change.</p>
          <div className="mt-3 overflow-x-auto"><table className="w-full text-left text-xs"><thead><tr className="border-b border-border"><th className="py-1 pr-2">Field</th><th className="py-1 pr-2">Before</th><th className="py-1">After</th></tr></thead><tbody>{preview.changes.map((change: any, changeIndex: number) => <tr key={`${change.field}-${changeIndex}`} className="border-b border-border/50 align-top"><td className="py-1 pr-2 font-medium">{change.field}</td><td className="py-1 pr-2 break-words">{showChange(change.before)}</td><td className="py-1 break-words">{showChange(change.after)}</td></tr>)}</tbody></table></div>
          <div className="mt-3 grid gap-x-4 gap-y-1 text-xs sm:grid-cols-2"><p>Subtotal: {money(preview.subtotalCentsBefore)} → {money(preview.subtotalCentsAfter)}</p><p>Tax: {money(preview.taxCentsBefore)} → {money(preview.taxCentsAfter)}</p><p className="font-semibold text-foreground">Total: {money(preview.totalCentsBefore)} → {money(preview.totalCentsAfter)}</p></div>
          {Array.isArray(preview.warnings) && preview.warnings.length ? <p className="mt-2 text-muted-foreground">{preview.warnings.join(" ")}</p> : null}
        </section>;
      }
      const address = (value: any) => value && typeof value === "object" ? [value.name, value.company, value.address1, value.address2, [value.city, value.state, value.postalCode].filter(Boolean).join(" "), value.country].filter(Boolean).join(", ") : "Not available";
      const calendarDate = (value: string) => new Date(value).toLocaleDateString(undefined, { timeZone: "UTC" });
      const rows = Array.isArray(preview.lineItems) ? preview.lineItems : [];
      return <section key={`${card.kind}-${index}`} className="rounded-xl border border-border/70 bg-card px-3 py-3 text-sm shadow-sm">
        <p className="font-semibold text-foreground">{card.title}</p>
        {preview.savedQuote?.id ? <a className="mt-1 inline-block text-xs font-medium text-primary underline-offset-2 hover:underline" href={`/quotes/${encodeURIComponent(preview.savedQuote.id)}`}>Open saved Quote {preview.savedQuote.displayNumber}</a> : null}
        <div className="mt-2 grid gap-x-4 gap-y-1 sm:grid-cols-2">
          <p>Customer: {preview.customerName ?? "Unresolved"}</p><p>Contact: {preview.contactName ?? "None selected"}</p>
          <p>Reference: {formatCustomerPoReference(preview.poReference) ?? preview.quoteTitle ?? "None"}</p><p>Requested due: {preview.requestedDueDate ? calendarDate(preview.requestedDueDate) : "Not specified"}</p>
          <p>Valid until: {preview.validUntil ? calendarDate(preview.validUntil) : "Not specified"}</p><p>Delivery: {preview.shippingMethod ?? "Not specified"}</p>
        </div>
        <div className="mt-2 grid gap-x-4 gap-y-1 sm:grid-cols-2"><p>Bill to: {address(preview.billTo)}</p><p>Ship to: {address(preview.shipTo)}</p></div>
        {preview.customerNotes ? <p className="mt-2">Customer notes: {preview.customerNotes}</p> : null}
        {preview.shippingInstructions ? <p className="mt-2">Shipping instructions: {preview.shippingInstructions}</p> : null}
        <div className="mt-3 overflow-x-auto"><table className="w-full text-left text-xs"><thead><tr className="border-b border-border"><th className="py-1 pr-2">#</th><th className="py-1 pr-2">Product and options</th><th className="py-1 pr-2">Size</th><th className="py-1 pr-2">Qty</th><th className="py-1 pr-2 text-right">Line total</th><th className="py-1 text-right">Tax</th></tr></thead><tbody>{rows.map((line: any, lineIndex: number) => <tr key={`${line.clientKey ?? lineIndex}`} className="border-b border-border/50 align-top"><td className="py-1 pr-2">{lineIndex + 1}</td><td className="py-1 pr-2">{line.productName}{line.description ? <div className="text-muted-foreground">{line.description}</div> : null}{Array.isArray(line.displayOptions) && line.displayOptions.length ? <div className="text-muted-foreground">{line.displayOptions.map((option: any) => `${option.label}: ${option.choice}`).join(", ")}</div> : line.optionSelections && Object.keys(line.optionSelections).length ? <div className="text-muted-foreground">Option labels unavailable in this older preview; prepare a fresh proposal.</div> : null}{line.priceComparison ? <div className="mt-1 text-muted-foreground"><div>{line.priceComparison.source === "customer_or_po_supplied" ? "Customer/PO supplied" : "Manual"} price: {money(line.priceComparison.customerTotalCents)} line total for {line.quantity} {line.quantity === 1 ? "piece" : "pieces"}</div><div>System-calculated price: {line.priceComparison.systemTotalCents === null ? "comparison unavailable" : `${money(line.priceComparison.systemTotalCents)} line total`}</div>{line.priceComparison.status === "different" ? <div className="font-medium text-foreground">Pricing difference: {money(Math.abs(line.priceComparison.differenceCents))} {line.priceComparison.differenceCents > 0 ? "above" : "below"} system price. Supplied override retained.</div> : line.priceComparison.status === "matches" ? <div>Supplied override matches system price.</div> : <div>System comparison unavailable; supplied override retained.</div>}</div> : null}{line.manualPriceReason ? <div className="text-muted-foreground">Override reason: {line.manualPriceReason}</div> : null}</td><td className="py-1 pr-2">{line.dimensions ? `${line.dimensions.width} × ${line.dimensions.height} ${line.dimensions.unit}` : "—"}</td><td className="py-1 pr-2">{line.quantity}</td><td className="py-1 pr-2 text-right">{money(line.lineSubtotalCents)}</td><td className="py-1 text-right">{money(line.taxCents)}</td></tr>)}</tbody></table></div>
        {rows.some((line: any) => line.priceComparison?.status === "different") ? <p className="mt-2 text-xs">Total customer/PO pricing difference: {money(Math.abs(preview.pricingDifferenceTotalCents ?? 0))} {preview.pricingDifferenceTotalCents > 0 ? "above" : preview.pricingDifferenceTotalCents < 0 ? "below" : "net difference from"} system pricing{preview.pricingComparisonUnavailable ? " for comparable lines; other comparisons unavailable" : ""}.</p> : null}
        <div className="mt-2 space-y-1 text-right"><p>Subtotal {money(preview.subtotalCents)}</p><p>Discount {money(preview.discountAmountCents ?? 0)}</p><p>Tax {money(preview.taxCents)}</p><p>Shipping {money(preview.shippingCents ?? 0)}</p><p className="font-semibold text-foreground">Total {money(preview.totalCents)}</p></div>
        {Array.isArray(preview.warnings) && preview.warnings.length ? <p className="mt-2 text-muted-foreground">{preview.warnings.join(" ")}</p> : null}
      </section>;
    }
    if (card.kind === "order_option_selection") return <OrderOptionSelectionCard key={`${card.kind}-${index}`} card={card} />;
    if (["production_queue_summary", "station_comparison", "attention_summary", "urgent_job_list"].includes(card.kind)) return <ProductionReportingDetails key={`${card.kind}-${index}`} details={card.details} />;
    if (card.kind === "customer_product_sales") return <CustomerProductSalesDetails key={`${card.kind}-${index}`} details={card.details} />;
    if (card.kind === "order_summary") return <OperationalOrderSummaryDetails key={`${card.kind}-${index}`} details={card.details} />;
    if (card.kind === "search_results") return <CollectionRows key={`${card.kind}-${index}`} details={card.details} sources={card.sourceLinks} />;
    if (card.kind === "operational_metrics") return <AnalyticalDetails key={`${card.kind}-${index}`} details={card.details} />;
    if (["conversational", "record_summary"].includes(presentation) && ["current_context", "customer_summary", "order_summary", "product_summary"].includes(card.kind)) return null;
    return <section key={`${card.kind}-${index}`} className="rounded-xl border border-border/70 bg-card/45 px-3 py-3 text-sm shadow-sm">
      <p className="font-medium text-foreground">{card.title}</p>
      {clarification?.question ? <><p>{clarification.question}</p><details><summary className="cursor-pointer font-medium">Review all requested information</summary><ul className="list-disc pl-5">{clarification.missing.map((item, i) => <li key={i}>{item}</li>)}</ul><p>{card.summary}</p></details></> : !isLookupCard(card) && <p>{card.summary}</p>}
      {card.freshness ? <p className="mt-2 text-xs text-muted-foreground">Updated {new Date(card.freshness).toLocaleString()}</p> : null}
    </section>;
  };
  return <div ref={cardList} className="mt-3 space-y-3">
  {visibleCards.map((card, index) => isLookupCard(card) ? null : renderCard(card, index))}
  {lookups.length > 0 && <div>
    <Button type="button" variant="ghost" size="sm" className="h-7 px-1 text-xs text-muted-foreground" aria-expanded={lookupsOpen} onClick={() => setLookupsOpen(!lookupsOpen)}>{lookupsOpen ? "Hide lookup details" : "Show lookup details"} ({lookups.length})</Button>
    {lookupsOpen && <div className="mt-2 space-y-3 border-l pl-3 text-sm">{lookups.map((card, index) => <div key={index}>
      {"summary" in card && card.kind !== "partial_result" && <p>{card.summary}</p>}
      {renderCard(card, index)}
    </div>)}</div>}
  </div>}
  {responseState?.retryable && onRetry ? <Button type="button" variant="outline" size="sm" onClick={onRetry}>Try again</Button> : null}
  {diagnosticsEnabled && correlationId && diagnosticCards.length ? <div className="pt-1"><Button type="button" variant="ghost" size="sm" className="h-7 px-1 text-xs text-muted-foreground" onClick={() => { const open = !diagnosticsOpen; const reference = correlationId ?? publicDiagnosticReference; setDiagnosticsOpen(open); if (open && reference && !technicalDiagnostics && !technicalDiagnosticsLoading) { setTechnicalDiagnosticsLoading(true); setTechnicalDiagnosticsError(null); fetch(`/api/assistant/diagnostics/${encodeURIComponent(reference)}`, { credentials: "include" }).then(async (response) => { const body = await response.json(); if (!response.ok || !body.success) { const code = body?.error?.code; throw new Error(response.status === 403 ? "You do not have permission to view technical diagnostics." : code === "DIAGNOSTIC_NOT_FOUND" ? "No diagnostic record was persisted for this reference." : "Technical diagnostics could not be loaded."); } setTechnicalDiagnostics(Array.isArray(body.data) ? body.data : [body.data]); }).catch((error) => setTechnicalDiagnosticsError(error instanceof Error ? error.message : "Technical diagnostics could not be loaded.")).finally(() => setTechnicalDiagnosticsLoading(false)); } }} aria-expanded={diagnosticsOpen}>{diagnosticsOpen ? "Hide diagnostics" : "Technical diagnostics"}</Button>{diagnosticsOpen ? <div className="mt-1 rounded-md border border-border/60 bg-muted/20 p-2 text-xs text-muted-foreground"><p>Reference: {correlationId ?? publicDiagnosticReference ?? "Unavailable"}</p>{technicalDiagnosticsLoading ? <p>Loading technical diagnostics…</p> : null}{technicalDiagnosticsError ? <p>{technicalDiagnosticsError}</p> : null}{technicalDiagnostics?.map((item, index) => { const runtime = item.operatorRuntime; const shape = runtime?.providerDecisionShape; const deployment = item.deployment; const semanticBatch = item.semanticBatch; const semanticFailure = semanticBatch?.failingOperation; return <div key={`${item.referenceId}-${index}`} className="mt-2 border-t border-border/40 pt-2"><p className="font-medium text-foreground">{item.diagnosticType}: {item.stage}</p><p>Provider/model: {item.provider ?? "Unavailable"} / {item.model ?? "Unavailable"}</p>{deployment ? <p>Build: SHA {deployment.gitSha ?? "Unavailable"}; {deployment.buildId ?? "no build ID"}; {deployment.operatorArchitectureVersion ?? "operator version unavailable"}</p> : null}<p>Parse / repair: {item.parseMethod} / {item.repairResult}</p>{runtime ? <><p>Operator: step {runtime.step}; tool {runtime.toolName ?? "none"}; argument validation {argumentValidationLabel(runtime)}; handler {runtime.handlerEntered ? "entered" : "not entered"}; observation {runtime.observationReturned ? "returned" : "not returned"}; continuation {runtime.continuationStarted ? "started" : "not started"}; final result {runtime.finalResultAccepted ? "accepted" : "not accepted"}; failure {runtime.failureKind ?? "None"}</p><p>Tool observations: {(runtime.toolObservations ?? []).map((observation: any) => `${observation.toolName}:${observation.status}`).join(", ") || "none"}; first failed {runtime.firstFailedTool ? `${runtime.firstFailedTool.toolName}:${runtime.firstFailedTool.status}` : "none"}</p></> : null}{shape ? <><p>Response shape: items {shape.responseItemCount ?? "unknown"} [{(shape.responseItemTypes ?? []).join(", ") || "none"}]; function calls {shape.functionCallCount ?? "unknown"}/{shape.functionCallItemCount ?? "unknown"}; text fragments {shape.outputTextItemCount ?? "unknown"} [{(shape.outputTextLengths ?? []).join(", ") || "none"}]</p><p>Decision shape: {shape.decisionDiscriminator ?? "none"}; parsed {shape.structuredDecisionPresent ? "yes" : "no"}; terminal {shape.terminalClassification ?? "none"}; parser {shape.parseClassification ?? "none"}; markers {shape.textBeginsKnownTransportMarker ? "start" : ""}{shape.textEndsKnownTransportMarker ? " end" : ""}{shape.finalTextRemainingAfterTransportStripping ? " text-after-strip" : ""}</p></> : null}{semanticBatch ? <p>Semantic batch: {semanticBatch.operationCount} operations [{(semanticBatch.operationTypes ?? []).join(", ") || "none"}]; failed operation {semanticFailure?.index ?? "unknown"} ({semanticFailure?.type ?? "unknown"}) targeting {(semanticFailure?.targetLabels ?? []).join(" / ") || "none"}; rejection {semanticFailure?.failureCode ?? "None"}; prior revision unchanged {semanticBatch.originalRevisionUnchanged ? "yes" : "no"}</p> : null}<p>Validation schema: {item.validationSchema ?? "None"}</p><p>Validation paths: {(item.validationIssuePaths ?? []).join(", ") || "None"}</p><p>Validation codes: {(item.validationIssueCodes ?? []).join(", ") || "None"}</p><p>Capability: {item.selectedCapability ?? "None"}</p><p>Persistence: {item.persistenceResult}</p></div>; })}{technicalDiagnostics?.length ? <Button type="button" variant="outline" size="sm" className="mt-2" onClick={() => void navigator.clipboard?.writeText(technicalDiagnostics.map((item) => `Reference: ${item.referenceId}\nCorrelation: ${item.correlationId}\nType: ${item.diagnosticType}\nStage: ${item.stage}\nError: ${item.errorCode ?? "None"}\nProvider/model: ${item.provider ?? "Unavailable"} / ${item.model ?? "Unavailable"}\nBuild SHA: ${item.deployment?.gitSha ?? "Unavailable"}\nParse/repair: ${item.parseMethod} / ${item.repairResult}\nOperator failure: ${item.operatorRuntime?.failureKind ?? "None"}\nSelected tool: ${item.operatorRuntime?.toolName ?? "None"}\nArgument validation: ${argumentValidationLabel(item.operatorRuntime)}\nTool observations: ${(item.operatorRuntime?.toolObservations ?? []).map((observation: any) => `${observation.toolName}:${observation.status}`).join(", ") || "None"}\nFirst failed tool: ${item.operatorRuntime?.firstFailedTool ? `${item.operatorRuntime.firstFailedTool.toolName}:${item.operatorRuntime.firstFailedTool.status}` : "None"}\nResponse items: ${item.operatorRuntime?.providerDecisionShape?.responseItemCount ?? "None"}\nResponse types: ${(item.operatorRuntime?.providerDecisionShape?.responseItemTypes ?? []).join(", ") || "None"}\nFunction calls: ${item.operatorRuntime?.providerDecisionShape?.functionCallCount ?? "None"}\nText fragments: ${(item.operatorRuntime?.providerDecisionShape?.outputTextLengths ?? []).join(", ") || "None"}\nDecision discriminator: ${item.operatorRuntime?.providerDecisionShape?.decisionDiscriminator ?? "None"}\nSemantic operation count: ${item.semanticBatch?.operationCount ?? "None"}\nSemantic operation types: ${(item.semanticBatch?.operationTypes ?? []).join(", ") || "None"}\nSemantic failing operation: ${item.semanticBatch?.failingOperation ? `${item.semanticBatch.failingOperation.index}:${item.semanticBatch.failingOperation.type}` : "None"}\nSemantic target labels: ${(item.semanticBatch?.failingOperation?.targetLabels ?? []).join(" / ") || "None"}\nSemantic rejection: ${item.semanticBatch?.failingOperation?.failureCode ?? "None"}\nOriginal revision unchanged: ${item.semanticBatch?.originalRevisionUnchanged ? "yes" : "no"}\nValidation schema: ${item.validationSchema ?? "None"}\nValidation paths: ${(item.validationIssuePaths ?? []).join(", ") || "None"}\nValidation codes: ${(item.validationIssueCodes ?? []).join(", ") || "None"}\nCapability: ${item.selectedCapability ?? "None"}\nSpecialist: ${item.specialistName ?? "None"}\nPersistence: ${item.persistenceResult}\nCreated: ${item.createdAt}`).join("\n\n") )}>Copy diagnostics</Button> : null}</div> : null}</div> : null}
  </div>;
}

function argumentValidationLabel(runtime?: {
  toolName?: string | null;
  argumentValidationSucceeded?: boolean;
  firstFailedTool?: { failureCategory?: string | null } | null;
  toolObservations?: { failureCategory?: string | null }[];
} | null) {
  if (runtime?.firstFailedTool?.failureCategory === "argument_validation" ||
      runtime?.toolObservations?.some((observation) => observation.failureCategory === "argument_validation")) return "failed";
  if (runtime?.argumentValidationSucceeded === true) return "succeeded";
  return runtime?.toolName && runtime.argumentValidationSucceeded === false ? "failed" : "not run";
}

export function AssistantLauncher() {
  const { capabilities, capabilityError, capabilityLoading, toggle } = useAssistantWorkspace();
  const enabled = capabilities?.enabled && capabilities.conversationsEnabled;
  const reason = capabilityError || capabilities?.unavailableReason || "The assistant is not enabled for this organization.";

  return (
    <Button
      variant="ghost"
      size="icon"
      className="h-9 w-9 text-muted-foreground hover:text-foreground"
      onClick={toggle}
      disabled={capabilityLoading || !enabled}
      aria-label={enabled ? "Open PrintersHero assistant" : "PrintersHero assistant unavailable"}
      title={enabled ? "Open assistant (Ctrl/Cmd+J)" : reason}
    >
      <Bot className="h-4 w-4" />
      <span className="sr-only">{enabled ? "Open assistant" : reason}</span>
    </Button>
  );
}

function PresentationControls() {
  const { presentation, priorPresentation, setPresentation, minimize } = useAssistantWorkspace();
  const choices: Array<{ value: Exclude<AssistantPresentation, "minimized">; label: string; icon: React.ElementType }> = [
    { value: "floating", label: "Float", icon: Expand },
    { value: "dock_left", label: "Dock left", icon: PanelLeft },
    { value: "dock_right", label: "Dock right", icon: PanelRight },
    { value: "dock_bottom", label: "Dock bottom", icon: PanelBottom },
    { value: "fullscreen", label: "Full screen", icon: Maximize2 },
  ];
  const current = presentation === "minimized" ? priorPresentation : presentation;
  return (
    <div className="flex items-center gap-0.5">
      <div className="hidden rounded-md border bg-muted/30 p-0.5 sm:flex">
        {choices.map(({ value, label, icon: Icon }) => (
          <Button key={value} type="button" size="icon" variant={current === value ? "secondary" : "ghost"} className="h-7 w-7" title={label} aria-label={label} onClick={() => setPresentation(value)}>
            <Icon className="h-3.5 w-3.5" />
          </Button>
        ))}
      </div>
      <Button type="button" size="icon" variant="ghost" className="h-7 w-7" title="Minimize assistant" aria-label="Minimize assistant" onClick={minimize}>
        <Minus className="h-4 w-4" />
      </Button>
    </div>
  );
}

export function AssistantComposer({
  value, onChange, onRequestSend, onStop, turnPending = false, disabled, placeholder,
  images = [], onAddImages, onRemoveImage, onRetryImage, onInspectImage,
}: {
  value: string; onChange: (value: string) => void; onRequestSend: () => void;
  onStop?: () => void; turnPending?: boolean; disabled: boolean; placeholder: string;
  images?: AssistantDraftImage[];
  onAddImages?: (files: FileList | readonly File[]) => string | null;
  onRemoveImage?: (key: string) => void; onRetryImage?: (key: string) => void;
  onInspectImage?: (attachmentId:string)=>void;
}) {
  const [fileError, setFileError] = React.useState<string | null>(null);
  const addImages = (files: FileList | readonly File[]) => {
    const error = onAddImages?.(files) ?? null;
    setFileError(error);
    return error;
  };
  const readyImages = images.filter(image => image.state === "ready" && image.attachment);
  const sizeErrorId = React.useId();
  const messageTooLong = value.length > ASSISTANT_MESSAGE_MAX_CONTENT_CHARS;
  const canSend = Boolean(value.trim() || readyImages.length) && !messageTooLong && !images.some(image => image.state !== "ready") && !disabled;
  return <div onDragOver={event => { if (onAddImages && event.dataTransfer.types.includes("Files")) event.preventDefault(); }}
    onDrop={event => { if (!onAddImages || !event.dataTransfer.files.length) return; event.preventDefault(); addImages(event.dataTransfer.files); }}>
    <div className="flex items-end gap-2">
      <Textarea id="assistant-message" value={value} onChange={event => onChange(event.target.value)}
        onPaste={event => {
          const files = Array.from(event.clipboardData.items).filter(item => item.kind === "file").map(item => item.getAsFile()).filter((file): file is File => Boolean(file));
          if (!files.length || !onAddImages) return;
          event.preventDefault();
          const text = event.clipboardData.getData("text/plain");
          if (text) {
            const start = event.currentTarget.selectionStart ?? value.length;
            const end = event.currentTarget.selectionEnd ?? start;
            onChange(value.slice(0, start) + text + value.slice(end));
          }
          addImages(files);
        }}
        onKeyDown={event => {
          if (event.key !== "Enter") return;
          if (event.shiftKey) {
            event.preventDefault();
            const start = event.currentTarget.selectionStart ?? value.length;
            const end = event.currentTarget.selectionEnd ?? start;
            onChange(value.slice(0, start) + "\n" + value.slice(end));
            return;
          }
          if (!event.nativeEvent.isComposing) { event.preventDefault(); if (canSend) onRequestSend(); }
        }}
        placeholder={placeholder} rows={2} disabled={disabled} aria-invalid={messageTooLong || undefined} aria-describedby={messageTooLong ? sizeErrorId : undefined}
        className="!min-h-12 max-h-48 resize-y py-2 text-sm leading-5" aria-label="Message the assistant" />
      {turnPending ? <Button key="stop" type="button" size="icon" variant="outline" aria-label="Stop generating" title="Stop generating" onPointerDown={event => { if (event.button === 0) onStop?.(); }} onClick={onStop}><Square className="h-4 w-4 fill-current" /></Button>
        : <Button key="send" type="submit" size="icon" disabled={!canSend} aria-label="Send message"><Send className="h-4 w-4" /></Button>}
    </div>
    {messageTooLong ? <p id={sizeErrorId} role="alert" className="mt-2 text-sm text-red-700 dark:text-red-300">{ASSISTANT_MESSAGE_TOO_LONG_MESSAGE} Your full draft and attachments are retained.</p> : null}
    <AssistantComposerInputs value={value} onChange={onChange} disabled={disabled} images={images}
      onAddImages={addImages} onRemoveImage={onRemoveImage} onRetryImage={onRetryImage} onInspectImage={onInspectImage} fileError={fileError} />
  </div>;
}
const assistantMarkdown = new MarkdownIt({ html: false, breaks: true, linkify: false });
assistantMarkdown.renderer.rules.image = (tokens, index, options, _env, renderer) =>
  assistantMarkdown.utils.escapeHtml(renderer.renderInlineAsText(tokens[index].children ?? [], options, _env));

export function AssistantMessageContent({ content }: { content: string }) {
  // Only render parser output: raw HTML and auto-loading images are disabled.
  return <div data-testid="assistant-message-content"
    className="break-words text-[15px] leading-7 text-foreground sm:text-base [&_a]:underline [&_ol]:list-decimal [&_ol]:ps-6 [&_ul]:list-disc [&_ul]:ps-6 [&_p+p]:mt-2 [&_pre]:overflow-x-auto"
    dangerouslySetInnerHTML={{ __html: assistantMarkdown.render(content) }} />;
}

function ConversationContent() {
  const { capabilities, presentation, context, refreshContext, activeConversationId, setActiveConversationId, draft, setDraft, draftImages, addDraftImages, removeDraftImage, retryDraftImage, clearDraftImages, executionPlans, saveExecutionPlan, updateExecutionPlan, activeTurn, optimisticUserMessage, optimisticConversationId, turnNotice, sendOrdinaryTurn, stopTurn, clearOptimisticMessage } = useAssistantWorkspace();
  const enabled = Boolean(capabilities?.enabled && capabilities.conversationsEnabled);
  const toolsEnabled = Boolean(capabilities?.toolsEnabled);
  const conversations = useAssistantConversations(enabled);
  const archivedConversations = useAssistantConversations(enabled, "archived");
  const createConversation = useCreateAssistantConversation();
  const updateConversation = useUpdateAssistantConversation();
  const archiveConversations = useArchiveAssistantConversations();
  const detail = useAssistantConversation(activeConversationId, enabled);
  const persistedPlans = useAssistantConversationPlans(activeConversationId, enabled);
  const { mutate: continueExecution, isPending: continuing, error: continuationError, variables: continuationRequest } = useContinueAssistantExecution();
  const attemptedContinuations = React.useRef(new Set<string>());
  const pendingContinuation = persistedPlans.data?.continuationPlanId;
  React.useEffect(() => {
    if (!enabled || !activeConversationId || !pendingContinuation || activeTurn || continuing || attemptedContinuations.current.has(pendingContinuation)) return;
    attemptedContinuations.current.add(pendingContinuation);
    continueExecution({ planId: pendingContinuation, conversationId: activeConversationId });
  }, [activeConversationId, activeTurn, continueExecution, continuing, enabled, pendingContinuation]);
  const visibleContinuation = continuing && continuationRequest?.conversationId === activeConversationId;
  const cancelPlan = useCancelAssistantPlan();
  const [privateLink, setPrivateLink] = React.useState<{ conversationId: string; url: string } | null>(null);
  React.useEffect(() => { setPrivateLink(null); }, [activeConversationId, enabled]);
  const confirmPlan = useConfirmAssistantQuoteInternalNote(url => {
    if (activeConversationId) setPrivateLink({ conversationId: activeConversationId, url });
  });
  const createExecutionPlan = useCreateAssistantExecutionPlan();
  const restoredExecutionPlans = React.useMemo(() => {
    const restored: typeof executionPlans = {};
    for (const plan of persistedPlans.data?.plans ?? []) {
      if (plan.turnId && !restored[plan.turnId]) restored[plan.turnId] = { turnId: plan.turnId, plan, confirmationToken: null };
    }
    for (const [turnId, entry] of Object.entries(executionPlans)) {
      const current = restored[turnId]?.plan as { id?: unknown; status?: unknown; executionResult?: unknown } | undefined;
      const local = entry.plan as { id?: unknown; status?: unknown; executionResult?: unknown } | undefined;
      if (current?.id === local?.id && (["succeeded", "partially_failed", "failed", "cancelled", "expired", "invalidated"].includes(String(current?.status)) || (current?.status === "executing" && local?.status === "awaiting_confirmation"))) {
        if (!current?.executionResult && local?.executionResult) restored[turnId] = { ...restored[turnId], plan: { ...current, executionResult: local.executionResult } };
        continue;
      }
      restored[turnId] = entry;
    }
    return restored;
  }, [executionPlans, persistedPlans.data]);
  // A pending click does not follow the user to another chat, another turn,
  // or a remounted workspace. Persisted markers are display-only.
  useConversationSelection(capabilities?.actorScope, enabled ? conversations.data : undefined, activeConversationId, setActiveConversationId);

  const [createError, setCreateError] = React.useState("");
  const createNew = async () => {
    setCreateError("");
    let conversation;
    try {
      conversation = await createConversation.mutateAsync();
    } catch {
      setCreateError("Could not start a new chat. Your current chat has not changed.");
      return;
    }
    setActiveConversationId(conversation.id);
    setDraft("");
    clearDraftImages();
  };

  const submitCurrentDraft = async () => {
    const message = draft;
    const attachmentIds = draftImages.filter(image => image.state === "ready" && image.attachment).map(image => image.attachment!.id);
    if ((!message.trim() && !attachmentIds.length) || message.length > ASSISTANT_MESSAGE_MAX_CONTENT_CHARS || draftImages.some(image => image.state !== "ready") || activeTurn || visibleContinuation || confirmPlan.isPending || !toolsEnabled) return;
    await sendOrdinaryTurn(message, true, attachmentIds);
  };
  const inspectSelectedAttachment = (attachmentId:string, pending=false) => {
    if (activeTurn || !toolsEnabled) return;
    const attachmentIds = pending ? draftImages.filter(image=>image.state==='ready' && image.attachment).map(image=>image.attachment!.id) : [];
    void sendOrdinaryTurn('Inspect the selected attachment and summarize what is readable.',pending,attachmentIds,{kind:'inspect',attachmentId});
  };

  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    void submitCurrentDraft();
  };

  const createPlanFromProposal = async (turnId: string) => {
    if (!activeConversationId) return;
    const result = await createExecutionPlan.mutateAsync({ conversationId: activeConversationId, turnId, context });
    saveExecutionPlan({ turnId, plan: result.plan, confirmationToken: result.confirmationToken });
  };
  const matchPurchaseMaterial = async (selection:{turnId:string;lineIndex:number;materialId:string}) => {
    if (!activeConversationId) throw new Error('Open the purchase review conversation first.');
    const response=await apiRequest('POST',`/api/assistant/conversations/${encodeURIComponent(activeConversationId)}/purchase-review/material`,{...selection,context});
    const body=await response.json() as {data?:{turnId:string;plan:unknown;confirmationToken:string}};
    if(!body.data)throw new Error('The revised purchase review was not returned.');
    saveExecutionPlan({turnId:body.data.turnId,plan:body.data.plan,confirmationToken:body.data.confirmationToken});
    await Promise.all([detail.refetch(),persistedPlans.refetch()]);
  };
  const confirmQuoteNotePlan = async (input: { planId: string; expectedPlanVersion: number; confirmationToken: string; context: AssistantContextEnvelope }) => {
    try {
      const result = await confirmPlan.mutateAsync(input);
      if (result?.plan) updateExecutionPlan(input.planId, result.result ? { ...(result.plan as object), executionResult: result.result } : result.plan);
      if (result?.result && activeConversationId && !attemptedContinuations.current.has(input.planId)) {
        attemptedContinuations.current.add(input.planId);
        continueExecution({ planId: input.planId, conversationId: activeConversationId });
      }
      return result;
    } finally {
      // A lost confirmation response may still have committed an execution receipt.
      void persistedPlans.refetch();
    }
  };

  const retry = async (message: string) => {
    if (!activeConversationId || activeTurn) return;
    await sendOrdinaryTurn(message, false);
  };
  const recheckingHistory = detail.isFetching || detail.isError || detail.isPaused;
  const historyStatus = detail.error instanceof ApiRequestError ? detail.error.status : null;
  const historyHelp = detail.isPaused ? "Reconnect to the internet to reload history."
    : historyStatus === 401 ? "Sign in again to reload history."
    : historyStatus === 403 ? "You do not have access to this history. Contact your administrator if you need access."
    : "Retry loading history before sending another message.";
  const persistedMessages = recheckingHistory ? [] : detail.data?.messages ?? [];
  const visibleTurnNotice = turnNotice?.conversationId === activeConversationId ? turnNotice?.message : null;
  const visibleOptimisticMessage = optimisticConversationId === activeConversationId ? optimisticUserMessage : null;
  const optimisticMessagePersisted = Boolean(visibleOptimisticMessage && persistedMessages.some((message) => message.role === "user"
    && (visibleOptimisticMessage.correlationId
      ? message.correlationId === visibleOptimisticMessage.correlationId
      : message.content === visibleOptimisticMessage.content && new Date(message.createdAt).getTime() >= new Date(visibleOptimisticMessage.createdAt).getTime() - 5_000)));
  const messages = visibleOptimisticMessage && !optimisticMessagePersisted ? [...persistedMessages, visibleOptimisticMessage] : persistedMessages;
  const supersededProposalIds=new Set(messages.flatMap(message=>(message.structuredCards??[]).flatMap(card=>{
    const id=(card as {plan?:{supersedesProposalId?:unknown}}).plan?.supersedesProposalId;
    return typeof id==='string'?[id]:[];
  })));
  React.useEffect(() => {
    if (optimisticMessagePersisted) {
      clearOptimisticMessage();
    }
  }, [optimisticMessagePersisted, clearOptimisticMessage]);
  const conversationScroll = useAssistantConversationScroll({
    conversationId: activeConversationId,
    latestMessageId: messages.at(-1)?.id ?? null,
  });
  const conversationItems = visibleAssistantConversations(conversations.data, activeConversationId);
  // These are real client request lifecycles. The server does not publish
  // safe per-tool progress, so ordinary Operator turns remain truthfully
  // generic rather than inventing stages or exposing reasoning.
  const { turnTimings } = useAssistantWorkspace();
  const visibleTurn = activeTurn?.conversationId === activeConversationId ? activeTurn : null;
  const assistantWorking = resolveAssistantWorkingState({ turnPending: Boolean(visibleTurn), planPreparationPending: createExecutionPlan.isPending, planExecutionPending: confirmPlan.isPending });
  const fullComposerHelper = capabilities?.composerHelperText || capabilities?.unavailableReason || "Business questions are unavailable until AI configuration is complete.";
  const composerHelper = assistantComposerHelper(fullComposerHelper, presentation);

  if (!enabled) {
    return <WorkspaceNotice title="Assistant unavailable" description={capabilities?.unavailableReason || "The assistant is not enabled for this organization."} />;
  }

  return (
    <div className="flex min-h-0 min-w-0 flex-1 overflow-clip">
      <AssistantConversationSidebar
        conversations={conversationItems}
        archivedConversations={archivedConversations.data ?? []}
        activeConversationId={activeConversationId}
        updatingConversationId={updateConversation.isPending ? updateConversation.variables.conversationId : null}
        archivedLoading={archivedConversations.isLoading}
        onSelect={setActiveConversationId}
        onRename={(conversationId, title) => updateConversation.mutateAsync({ conversationId, patch: { title } })}
        onArchive={(conversationId) => updateConversation.mutateAsync({ conversationId, patch: { status: "archived" } })}
        onArchiveSelected={(conversationIds) => archiveConversations.mutateAsync({ conversationIds })}
        onRestore={(conversationId) => updateConversation.mutateAsync({ conversationId, patch: { status: "active" } })}
        onArchiveComplete={(conversationIds) => {
          if (!activeConversationId || !conversationIds.includes(activeConversationId)) return;
          setActiveConversationId(conversationItems.find((conversation) => !conversationIds.includes(conversation.id))?.id ?? null);
        }}
      />
      {/* Legacy sidebar markup remains intentionally removed in favor of the metadata-aware conversation sidebar.
        <div className="space-y-1 overflow-y-auto">
          {conversations.isLoading ? <p className="px-2 py-3 text-xs text-muted-foreground">Loading chats…</p> : null}
          {conversationItems.map((conversation) => (
            <button key={conversation.id} type="button" onClick={() => setActiveConversationId(conversation.id)} className={cn("w-full rounded px-2 py-2 text-left text-xs hover:bg-muted", activeConversationId === conversation.id && "bg-muted font-medium")}>
              <span className="line-clamp-2">{assistantConversationLabel(conversation.title)}</span>
            </button>
          ))}
        </div>
      */}
      <section className="flex min-h-0 min-w-0 flex-1 flex-col overflow-clip">
        {privateLink && privateLink.conversationId === activeConversationId && <aside aria-label="Private link" className="border-b bg-card px-3 py-2 text-sm">
          <label>{privateLink.url.startsWith('/accept-invite?')?'Owner invitation':'Public report link'} (shown once)<input readOnly className="mt-1 block w-full rounded border p-1" value={new URL(privateLink.url, window.location.origin).href} onFocus={event => event.currentTarget.select()} /></label>
          <p>{privateLink.url.startsWith('/accept-invite?')?'Share this invitation only with the intended organization owner.':'Anyone with this link can open the report until it expires or is revoked.'} It is not saved in this chat.</p>
          <Button type="button" variant="outline" size="sm" onClick={() => setPrivateLink(null)}>Dismiss link</Button>
        </aside>}
        {createError ? <p role="alert" className="px-3 py-1 text-sm text-destructive">{createError}</p> : null}
        <div className="flex shrink-0 items-center justify-between border-b px-3 py-2 text-xs text-muted-foreground">
          <Button type="button" variant="outline" size="sm" className="h-7 shrink-0" disabled={Boolean(activeTurn) || createConversation.isPending} onClick={() => void createNew()} aria-label="New chat">New chat</Button>
          <span className="truncate">Context: {context.entityType === "quote" && context.entityId ? <QuoteContextLabel quoteId={context.entityId}/> : <>{context.pageTitle}{context.entityType ? ` · ${context.entityType}${context.entityId ? ` ${context.entityId}` : ""}` : ""}</>}</span>
          <Button type="button" variant="ghost" size="sm" className="h-7 gap-1 px-2" onClick={refreshContext} title="Refresh page context">
            <RefreshCw className="h-3.5 w-3.5" /> Refresh
          </Button>
        </div>
        <div className="relative flex min-h-0 flex-1 flex-col overflow-clip">
          <div ref={conversationScroll.containerRef} onScroll={conversationScroll.onScroll} className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-contain" aria-live="polite" data-review-history data-testid="assistant-message-history">
            <div ref={conversationScroll.contentRef} className="flow-root space-y-5 px-4 py-5 sm:px-6">
              {detail.isLoading ? <p className="text-sm text-muted-foreground">Loading conversation…</p> : null}
              {recheckingHistory && <div className="space-y-2 text-sm text-muted-foreground">
                <p role="status">{detail.isFetching ? "Checking access to chat history..." : `Chat history is unavailable. ${historyHelp}`}</p>
                {!detail.isFetching && <Button type="button" variant="outline" size="sm" onClick={() => void detail.refetch()}>Retry history</Button>}
              </div>}
              {!messages.length && !detail.isLoading && !recheckingHistory ? (
                <div className="mx-auto mt-8 max-w-sm text-center">
                  <Bot className="mx-auto mb-3 h-8 w-8 text-primary" />
                  <h3 className="text-sm font-medium">PrintersHero assistant</h3>
                  <p className="mt-1 text-sm leading-6 text-muted-foreground">Ask about the record you’re viewing, your production work, or what needs attention.</p>
                </div>
              ) : messages.map((message, index) => {
                const previousUserMessage = [...messages.slice(0, index)].reverse().find((candidate) => candidate.role === "user")?.content;
                if (message.role === "user") return <article key={message.id} className="ml-auto max-w-[85%]"><div className="break-words rounded-2xl rounded-br-md bg-primary px-4 py-2.5 text-[15px] leading-6 text-primary-foreground shadow-sm">{message.content || "File attached"}{activeConversationId && message.attachments?.length ? <AssistantImagePreviews conversationId={activeConversationId} attachments={message.attachments} onInspect={id=>inspectSelectedAttachment(id)} /> : null}</div><time className="mt-1 block text-right text-[11px] text-muted-foreground">{new Date(message.createdAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}</time></article>;
                const clarifications = message.structuredCards?.map(clarificationView).filter(view => view !== null) ?? [];
                const reviewFirst = clarifications.length > 0;
                const narrative = <AssistantMessageContent content={message.content} />;
                const content = clarifications.some(view => view.incomplete || (view.purchasing && message.content === view.question)) ? null : reviewFirst && message.content ? <details className="mt-2 text-sm"><summary className="cursor-pointer font-medium">Full assistant response</summary>{narrative}</details> : narrative;
                return <article key={message.id} className="max-w-3xl">{!reviewFirst && content}<ResultCards cards={message.structuredCards ?? []} presentation={message.presentation} responseState={message.responseState} context={context} conversationId={activeConversationId} narrativeContent={message.content}
                  onCancelPlan={(planId, expectedPlanVersion) => cancelPlan.mutateAsync({ planId, expectedPlanVersion })} onConfirmPlan={confirmQuoteNotePlan} onCreatePlan={createPlanFromProposal} onMatchMaterial={matchPurchaseMaterial} supersededProposalIds={supersededProposalIds} historical={index !== messages.length - 1} executionPlans={restoredExecutionPlans} cancellingPlanId={cancelPlan.isPending ? cancelPlan.variables.planId : undefined} confirmingPlanId={confirmPlan.isPending ? confirmPlan.variables.planId : undefined} diagnosticsEnabled={Boolean(capabilities?.diagnosticsEnabled)} correlationId={message.correlationId} onRetry={previousUserMessage ? () => void retry(previousUserMessage) : undefined} />{reviewFirst && content}<div className="mt-2 flex flex-wrap items-start gap-x-2 gap-y-1"><time className="text-[11px] text-muted-foreground">{new Date(message.createdAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}</time><TurnElapsed timing={turnTimings?.[`${activeConversationId}:${message.id}`]} /><AssistantReplySources cards={message.structuredCards ?? []} /></div></article>;
              })}
              <AssistantWorkingIndicator active={assistantWorking.active} label={visibleTurn?.loadingReply ? 'Loading saved reply…' : assistantWorking.label} startedAt={visibleTurn?.startedAt} />
              {visibleContinuation && <p role="status" className="text-sm text-muted-foreground">Checking the result and continuing your request…</p>}
              {continuationError && continuationRequest && continuationRequest.conversationId === activeConversationId && (
                <div role="status" className="space-y-2 text-sm">
                  <p>{actionErrorMessage(continuationError, "The assistant could not finish the follow-up. Review the saved action result before doing anything else.")}</p>
                  {(continuationRequest.planId === pendingContinuation || persistedPlans.isError) && (
                    <Button type="button" variant="outline" size="sm" onClick={() => continueExecution(continuationRequest)}>Retry follow-up</Button>
                  )}
                </div>
              )}
              {visibleTurnNotice ? <p role="status" className="rounded-md border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive">{visibleTurnNotice}<TurnElapsed timing={turnNotice?.timing} /></p> : null}
            </div>
          </div>
          {conversationScroll.showJumpToLatest ? <Button type="button" variant="secondary" size="sm" className="absolute bottom-3 left-1/2 -translate-x-1/2 shadow-md" onClick={conversationScroll.scrollToLatest}>Jump to latest</Button> : null}
        </div>
        <form className="relative max-h-[65%] shrink-0 overflow-y-auto overscroll-contain border-t bg-background/95 p-3 sm:px-4" onSubmit={(event) => void submit(event)} data-testid="assistant-composer">
          <label className="sr-only" htmlFor="assistant-message">Message the assistant</label>
          <AssistantComposer value={draft} onChange={setDraft} onRequestSend={() => void submitCurrentDraft()} onInspectImage={id=>inspectSelectedAttachment(id,true)} onStop={() => stopTurn(activeTurn)} turnPending={Boolean(activeTurn && !activeTurn.loadingReply)} disabled={Boolean(activeTurn) || visibleContinuation || confirmPlan.isPending || !toolsEnabled || createConversation.isPending} placeholder={toolsEnabled ? "Ask about this workspace" : "Business questions unavailable"} images={draftImages} onAddImages={createConversation.isPending ? undefined : addDraftImages} onRemoveImage={key => { void removeDraftImage(key); }} onRetryImage={key => { void retryDraftImage(key); }} />
          <p className={cn("mt-2 text-xs leading-5 text-muted-foreground", composerHelper.compact && "truncate")} title={composerHelper.compact ? composerHelper.fullText : undefined} aria-label={composerHelper.compact ? composerHelper.fullText : undefined}>{composerHelper.text}</p>
        </form>
      </section>
    </div>
  );
}

function WorkspaceNotice({ title, description }: { title: string; description: string }) {
  return <div className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center"><Bot className="h-8 w-8 text-muted-foreground" /><h3 className="text-sm font-medium">{title}</h3><p className="max-w-sm text-sm text-muted-foreground">{description}</p></div>;
}

function WorkspacePanel({ className }: { className?: string }) {
  return <section className={cn("flex min-h-0 flex-col overflow-hidden border bg-background shadow-xl", className)} aria-label="PrintersHero assistant workspace">
    <header className="flex h-11 shrink-0 items-center justify-between border-b px-3"><div className="flex items-center gap-2 text-sm font-semibold"><Bot className="h-4 w-4 text-primary" /> Assistant</div><PresentationControls /></header>
    <ConversationContent />
  </section>;
}

export function AssistantDock({ side }: { side: "left" | "right" | "bottom" }) {
  const { layout, setDockSize, persistLayout } = useAssistantWorkspace();
  const horizontal = side === "bottom";
  const resizeStart = (event: React.PointerEvent<HTMLDivElement>) => {
    event.currentTarget.setPointerCapture(event.pointerId);
    const start = horizontal ? event.clientY : event.clientX;
    const initial = layout.dockSize;
    const move = (moveEvent: PointerEvent) => {
      const delta = (horizontal ? moveEvent.clientY : moveEvent.clientX) - start;
      setDockSize(initial + (side === "right" || side === "bottom" ? -delta : delta));
    };
    const finish = () => { persistLayout(); window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", finish); };
    window.addEventListener("pointermove", move); window.addEventListener("pointerup", finish, { once: true });
  };
  return <div className={cn("relative flex min-h-0 min-w-0 shrink-0 overflow-clip", horizontal ? "h-[var(--assistant-dock-size)] max-h-[75%] w-full flex-col" : "h-full w-[var(--assistant-dock-size)] max-w-[75%]")} style={{ ["--assistant-dock-size" as string]: `${layout.dockSize}px` }}>
    <div onPointerDown={resizeStart} className={cn("z-10 shrink-0 touch-none bg-border hover:bg-primary/50", horizontal ? "h-1 cursor-row-resize" : "w-1 cursor-col-resize", side === "left" && "order-last", side === "bottom" && "order-first")} aria-label="Resize assistant workspace" role="separator" />
    <WorkspacePanel className="min-h-0 flex-1 border-0 shadow-none" />
  </div>;
}

export function AssistantOverlay() {
  const { capabilities, capabilityLoading, presentation, layout, setFloatingBounds, persistLayout, isMobile } = useAssistantWorkspace();
  const enabled = capabilities?.enabled && capabilities.conversationsEnabled;
  if (capabilityLoading || !enabled || presentation === "minimized" || ["dock_left", "dock_right", "dock_bottom"].includes(presentation)) return null;
  if (presentation === "fullscreen" || isMobile) return <div className="fixed inset-0 z-[70] bg-background"><WorkspacePanel className="h-full border-0 shadow-none" /></div>;
  return <AssistantFloatingFrame bounds={layout.floatingBounds} onBoundsChange={setFloatingBounds} onPersist={persistLayout} controls={<PresentationControls />}>
    <ConversationContent />
  </AssistantFloatingFrame>;
}
