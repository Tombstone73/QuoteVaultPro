import * as React from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { PurchasingMaterialAdjustment } from "@/components/PurchasingMaterialAdjustment";
import type { PurchasingFieldDecision, PurchasingMaterialSelection, PurchasingUnitDecision, VendorPurchasingInteraction } from "@shared/assistantContracts";
import { purchaseChargeAmount } from "@shared/purchaseOrderWorkflow";

type ChoiceAction = Pick<Extract<VendorPurchasingInteraction, { action: "search" }>, "action" | "query"> | { action: "select" | "dismiss"; materialId: string };

export function focusReviewStep(step?: HTMLElement | null) {
  if (!step) return;
  step.focus({preventScroll: true});
  const history = step.closest<HTMLElement>("[data-review-history]");
  if (!history) return;
  const viewport = history.getBoundingClientRect(), target = step.getBoundingClientRect();
  if (target.top < viewport.top || target.bottom > viewport.bottom) history.scrollTop += target.top - viewport.top;
}

function useReviewAction<T>(onChoice: (action: T) => Promise<unknown>, disabledReason?: string) {
  const [state, setState] = React.useState<"idle" | "pending" | "saved" | "error" | "stale" | "denied">("idle");
  const inFlight = React.useRef(false);
  const heading = React.useRef<HTMLHeadingElement>(null);
  React.useLayoutEffect(() => {
    if (heading.current?.closest("article") === document.activeElement) focusReviewStep(heading.current);
  }, []);
  const disabled = Boolean(disabledReason) || ["pending", "saved", "stale", "denied"].includes(state);
  async function send(action: T) {
    if (disabled || inFlight.current) return;
    const article = heading.current?.closest<HTMLElement>("article");
    if (article) { article.dataset.reviewFocus = ""; article.tabIndex = -1; article.focus({ preventScroll: true }); }
    inFlight.current = true;
    setState("pending");
    try { await onChoice(action); setState("saved"); }
    catch (error) {
      const status = (error as { status?: number } | null)?.status;
      setState(status === 409 || status === 410 ? "stale" : status === 401 || status === 403 ? "denied" : "error");
    } finally { inFlight.current = false; }
  }
  const status = disabledReason || ({ idle: "", pending: "Updating the review...", saved: "Review updated. Continue with the latest review.", stale: "This review has changed. Continue with the latest review.", denied: "You no longer have access to change this review.", error: "Could not update the review. Check the latest review before trying again." })[state];
  return { disabled, status, heading, send };
}

export function AssistantMaterialChoice({ line, candidates, disabledReason, onChoice }: {
  line: string;
  candidates: PurchasingMaterialSelection["lines"][number]["candidates"];
  disabledReason?: string;
  onChoice: (action: ChoiceAction) => Promise<unknown>;
}) {
  const [query, setQuery] = React.useState("");
  const searchId = React.useId();
  const validQuery = query.trim().length >= 2 && query.trim().length <= 80;
  const { disabled, status, heading, send } = useReviewAction(onChoice, disabledReason);
  const single = candidates.length === 1;
  return <div className="min-w-0 space-y-3">
    <div className="space-y-1">
      <p className="break-words text-xs leading-5 text-muted-foreground">{line}</p>
      <h4 data-review-question ref={heading} tabIndex={-1} className="text-base font-semibold leading-snug">{single ? "Use this material for the document line?" : "Which material belongs on this line?"}</h4>
    </div>
    {candidates.length > 0 ? <ul className="divide-y rounded-md border bg-muted/30 px-3">{candidates.map(option => <li key={option.materialId} className="flex flex-wrap items-center justify-between gap-2 py-2.5">
      <div className="min-w-0 break-words"><p className="font-medium">{option.label}</p>{option.dimensionConflict && <p className="text-xs text-destructive">Dimensions conflict with the document line. Choose another material.</p>}</div>
      {!single && <Button type="button" size="sm" variant="outline" disabled={disabled || option.dimensionConflict} aria-label={`Use ${option.label}`} onClick={() => void send({ action: "select", materialId: option.materialId })}>Use material</Button>}
    </li>)}</ul> : <p className="text-sm text-muted-foreground">No matching materials. Try another name or SKU.</p>}
    {single && <div className="flex flex-wrap gap-2">
      <Button type="button" size="sm" disabled={disabled || candidates[0].dimensionConflict} onClick={() => void send({ action: "select", materialId: candidates[0].materialId })}>Yes, use this material</Button>
      <Button type="button" size="sm" variant="outline" disabled={disabled} onClick={() => void send({ action: "dismiss", materialId: candidates[0].materialId })}>No, show alternatives</Button>
    </div>}
    <form className="space-y-1.5" onSubmit={event => { event.preventDefault(); if (validQuery) void send({ action: "search", query: query.trim() }); }}>
      <label htmlFor={searchId} className="text-sm font-medium">Search for another material</label>
      <div className="flex flex-wrap gap-2"><Input id={searchId} type="search" aria-describedby={`${searchId}-hint`} minLength={2} maxLength={80} placeholder="Name or SKU" className="h-9 min-w-0 flex-[1_1_10rem]" value={query} disabled={disabled} onChange={event => setQuery(event.target.value)} />
        <Button type="submit" size="sm" variant="outline" disabled={disabled || !validQuery}>Search</Button></div>
      <p id={`${searchId}-hint`} className="text-xs text-muted-foreground">Enter at least 2 characters.</p>
    </form>
    <p role="status" className="text-xs leading-5 text-muted-foreground">{status || <><span className="sr-only">{candidates.length} material {single ? "match" : "matches"}. </span>Choosing a material updates the review only. It does not submit a purchase order.</>}</p>
  </div>;
}

type UnitAction = Extract<VendorPurchasingInteraction, { action: "unit" }>;

export function AssistantFieldDecision({ field, disabledReason, onChoice }: {
  field: PurchasingFieldDecision;
  disabledReason?: string;
  onChoice: (action: Extract<VendorPurchasingInteraction, { action: "currency" | "tax" | "separate" }>) => Promise<unknown>;
}) {
  const { heading, disabled, status, send } = useReviewAction(onChoice, disabledReason);
  const [amount, setAmount] = React.useState("");
  const inputId = React.useId();
  const parsed = purchaseChargeAmount.safeParse(amount);
  const { reviewId, expectedVersion, sourceAttachmentId } = field;
  const identity = { reviewId, expectedVersion, sourceAttachmentId };
  return <div className="min-w-0 space-y-3">
    <h4 data-review-question ref={heading} tabIndex={-1} className="break-words text-base font-semibold">{field.question}</h4>
    {field.field === "separate" ? <Button type="button" size="sm" disabled={disabled} onClick={() => void send({ ...identity, action: "separate" })}>Prepare a separate draft for review</Button> : field.field === "currency" ? <div className="flex flex-wrap gap-2">
      <Button type="button" size="sm" disabled={disabled} onClick={() => void send({ ...identity, action: "currency", decision: "yes" })}>Yes, USD</Button>
      <Button type="button" size="sm" variant="outline" disabled={disabled} onClick={() => void send({ ...identity, action: "currency", decision: "no" })}>No, another currency</Button>
    </div> : <form className="space-y-1.5" onSubmit={event => { event.preventDefault(); if (parsed.success) void send({ ...identity, action: "tax", amount: parsed.data }); }}>
      <label htmlFor={inputId} className="text-sm font-medium">Tax amount (USD)</label>
      <div className="flex flex-wrap gap-2"><Input id={inputId} inputMode="decimal" value={amount} aria-describedby={`${inputId}-hint`} disabled={disabled} className="h-9 w-36" onChange={event => setAmount(event.target.value)} />
        <Button type="submit" size="sm" disabled={disabled || !parsed.success}>Save tax amount</Button></div>
      <p id={`${inputId}-hint`} className="text-xs text-muted-foreground">Enter a nonnegative amount with up to two decimal places.</p>
    </form>}
    <p role="status" className="text-xs leading-5 text-muted-foreground">{status || "Your answer updates the review only. It does not submit a purchase order."}</p>
  </div>;
}

export function AssistantUnitDecision({ unit, disabledReason, onChoice, children }: {
  unit: PurchasingUnitDecision;
  disabledReason?: string;
  onChoice: (action: UnitAction) => Promise<unknown>;
  children: React.ReactNode;
}) {
  const [editing, setEditing] = React.useState(false);
  const { reviewId, expectedVersion, lineIndex, sourceAttachmentId, materialId } = unit;
  const { heading, disabled, status, send } = useReviewAction((decision: UnitAction["decision"]) =>
    onChoice({ action: "unit", decision, reviewId, expectedVersion, lineIndex, sourceAttachmentId, materialId }), disabledReason);
  return <div className="min-w-0 space-y-3">
    <h4 data-review-question ref={heading} tabIndex={-1} className="break-words text-base font-semibold">{unit.question}</h4>
    {children}
    {unit.stage === "question" ? <div className="flex flex-wrap gap-2">
      <Button type="button" size="sm" disabled={disabled || !unit.canConfirm} onClick={() => void send("yes")}>Yes</Button>
      <Button type="button" size="sm" variant="outline" disabled={disabled} onClick={() => void send("no")}>No</Button>
      <Button type="button" size="sm" variant="outline" disabled={disabled} onClick={() => void send("correct")}>Correct details</Button>
    </div> : <>
      <p className="text-sm">Save any changes in the Material Editor. This review will then check the saved material details.</p>
      <div className="flex flex-wrap gap-2">
        <Button type="button" size="sm" disabled={disabled} onClick={() => setEditing(true)}>Open Material Editor</Button>
        <Button type="button" size="sm" variant="outline" disabled={disabled} onClick={() => void send("resume")}>Recheck saved details</Button>
      </div>
      {editing && !disabled && <PurchasingMaterialAdjustment materialId={materialId} open={editing} onOpenChange={setEditing} onSaved={() => { setEditing(false); void send("resume"); }} />}
    </>}
    <p role="status" className="text-xs leading-5 text-muted-foreground">{status || "Your answer updates this review only. It does not change the material or submit a purchase order."}</p>
  </div>;
}
