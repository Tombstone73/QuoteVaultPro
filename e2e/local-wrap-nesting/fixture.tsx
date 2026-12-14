import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter, Link, Route, Routes, useParams } from "react-router-dom";
import { QueryClientProvider } from "@tanstack/react-query";
import { NavigationGuardProvider } from "@/contexts/NavigationGuardContext";
import { ThemeProvider } from "@/hooks/useTheme";
import { TooltipProvider } from "@/components/ui/tooltip";
import { OrderLineItemsSection } from "@/components/orders/OrderLineItemsSection";
import { LineItemsSection } from "@/features/quotes/editor/components/LineItemsSection";
import { ShopInstructionsCard } from "@/components/settings/ShopInstructionsCard";
import type { OrderLineItem } from "@shared/schema";
import { calculateWrapNest, wrapPreviewInput, wrapPreviewPath, type WrapLine } from "@shared/wrapNesting";
import type { ShopInstruction } from "@shared/shopInstructions";
import { queryClient } from "@/lib/queryClient";
import "@/index.css";

const quoteId = "21024000-0000-4000-8000-000000000001";
const orderId = "21024000-0000-4000-8000-000000000002";
const oversizedOrderId = "21024000-0000-4000-8000-000000000003";
const rotationOrderId = "21024000-0000-4000-8000-000000000004";
const film = { id: "fixture-film", label: "Wrap film" };
const laminate = { id: "matte", label: "Matte laminate" };
const base = { physicalWidthIn: 54, usableWidthIn: 50, spacingIn: 0.1875, maxPanelLengthIn: 96, allowRotation: true };
const source = [[2,23.12,9.53],[2,28.52,12.25],[3,24,24],[4,24,13],[6,33,3.5],[2,12,12],[4,29,14.5]];
// Dimensions visible in the reported file list, using one copy per row.
const oversizedSource = [[43,125],[49,125],[73,59],[35,47],[35,47],[73,59],
  [49,125],[43,125],[35,85],[35,120],[85,76],[26,18]].map(([w,h]) => [1,w,h]);
const linesFor = (kind: "quote" | "order", oversized = false): WrapLine[] =>
  (oversized ? oversizedSource : source).map(([quantity, widthIn, heightIn], index) => ({
    id: "21024000-0000-4000-8000-" + (kind === "quote" ? "1" : oversized ? "3" : "2") + String(index + 1).padStart(11, "0"),
    number: index + 1, label: "Wrap " + (index + 1), quantity, widthIn, heightIn,
    film: oversized ? { ...film, label: "Avery 1105 Cast Vinyl" } : film,
    laminate: oversized ? { id: "gloss", label: "Gloss" } : laminate,
    rotationLocked: oversized,
  }));
// Representative six-copy case, plus comparison lines that testers select separately.
const rotationLines: WrapLine[] = [[49,60],[49,55],[49,62],[55,16],[49,51.5],[49,51],[55,16],[55,55],[55,18]]
  .map(([widthIn,heightIn], index) => ({
    id: "21024000-0000-4000-8000-4" + String(index + 1).padStart(11, "0"),
    number: index + 1, label: "Wrap " + (index + 1), quantity: 1, widthIn, heightIn,
    film: { ...film, label: "Avery 1105 Cast Vinyl" }, laminate: { id: "gloss", label: "Gloss" },
    rotationLocked: index === 6, ...(index === 6 && { rotationLock: "explicit" }),
  }));
let instructions: ShopInstruction[] = [];
const fetchLocal = window.fetch.bind(window);
window.fetch = async (input, init) => {
  const url = new URL(typeof input === "string" ? input : input instanceof Request ? input.url : input.toString(), location.origin);
  if (url.origin !== location.origin) throw new Error("External requests are disabled in this demo.");
  if (!url.pathname.startsWith("/api/")) return fetchLocal(input, init);
  if (url.pathname === wrapPreviewPath && init?.method === "POST") {
    const parsed = wrapPreviewInput.parse(JSON.parse(String(init.body)));
    const oversized = parsed.recordId === oversizedOrderId;
    const rotation = parsed.recordId === rotationOrderId;
    const lines = (rotation ? rotationLines : linesFor(parsed.kind, oversized))
      .filter(line => !parsed.lineIds || parsed.lineIds.includes(line.id));
    const settings = { ...base, ...(oversized || rotation ? { spacingIn: rotation ? null : 0.25, maxPanelLengthIn: null, allowRotation: false } : {}),
      ...parsed.assumptions };
    const overrides = new Map(parsed.rotationOverrides?.map(({ lineId, rotation }) => [lineId, rotation]));
    const previewLines = lines.map(line => ({ ...line, rotationOverride: overrides.get(line.id) }));
    const result = parsed.lineIds && settings.usableWidthIn != null
      ? calculateWrapNest(previewLines, { ...settings, usableWidthIn: settings.usableWidthIn }, parsed.tilePlans) : null;
    return Response.json({ success: true, data: { label: (parsed.kind === "quote" ? "Quote" : "Order") + " #21224 synthetic",
      lines, assumptions: settings, result, supportsLineRotationOverrides: true } });
  }
  if (url.pathname === "/api/ai/shop-instructions") {
    if (init?.method === "POST") {
      const saved = JSON.parse(String(init.body));
      const item = { ...saved, id: saved.id ?? crypto.randomUUID(), revision: (saved.revision ?? 0) + 1,
        updatedBy: "preview@example.invalid", updatedAt: new Date().toISOString() };
      instructions = [...instructions.filter(entry => entry.id !== item.id), item];
    }
    return Response.json({ data: instructions });
  }
  if (init?.method && init.method !== "GET") throw new Error("This demo only allows preview routes.");
  if (url.pathname === "/api/auth/session") return Response.json({ authenticated: true, user: { id: "staff", role: "admin", isAdmin: true } });
  if (url.pathname === "/api/me/orgs") return Response.json({ success: true, data: { orgs: [{ id: "synthetic", name: "Synthetic", role: "admin" }], lastActiveOrgId: "synthetic" } });
  if (url.pathname === "/api/organization/preferences") return Response.json({});
  return Response.json({ success: true, data: [] });
};

function QuoteLines() {
  const [expanded, setExpanded] = useState<string | null>(null);
  const lines: React.ComponentProps<typeof LineItemsSection>["lineItems"] = linesFor("quote").map(line => ({
    id: line.id, productId: "film", productName: line.label, productType: "wide_roll", variantId: null, variantName: null,
    width: line.widthIn, height: line.heightIn, quantity: line.quantity, linePrice: 25, displayOrder: line.number,
    priceBreakdown: { basePrice: 25, optionsPrice: 0, total: 25, formula: "fixture" },
    status: "active", specsJson: {}, selectedOptions: [],
  }));
  return <LineItemsSection quoteId={quoteId} readOnly detailPresentation lineItems={lines} products={[]}
    expandedKey={expanded} onExpandedKeyChange={setExpanded} onCreateDraftLineItem={async () => null}
    onUpdateLineItem={() => {}} onDuplicateLineItem={() => {}} onRemoveLineItem={() => {}} />;
}
function OrderLines() {
  const { id } = useParams();
  const oversized = id === "oversized";
  const rotation = id === "rotation";
  const recordId = rotation ? rotationOrderId : oversized ? oversizedOrderId : orderId;
  const lines = (rotation ? rotationLines : linesFor("order", oversized)).map(line => ({
    id: line.id, productId: "film", orderId: recordId, status: "new", workflowState: "new", productType: "wide_roll",
    description: line.label, width: String(line.widthIn), height: String(line.heightIn), quantity: line.quantity,
    unitPrice: "25", totalPrice: "25",
  })) as OrderLineItem[];
  return <OrderLineItemsSection orderId={recordId} orderNumber={21224} lineItems={lines} readOnly />;
}

createRoot(document.getElementById("root")!).render(<ThemeProvider><QueryClientProvider client={queryClient}>
  <BrowserRouter><NavigationGuardProvider><TooltipProvider>
    <main className="mx-auto max-w-5xl space-y-5 p-4">
      <h1 className="text-lg font-semibold">Synthetic #21224 preview</h1>
      <nav className="flex gap-4 text-sm underline"><Link to="/quotes/21224">Quote</Link><Link to="/orders/21224">Order</Link><Link to="/">Shop Instructions</Link></nav>
      <Routes><Route path="/quotes/:id" element={<QuoteLines />} /><Route path="/orders/:id" element={<OrderLines />} /><Route path="/" element={<ShopInstructionsCard />} /></Routes>
    </main>
  </TooltipProvider></NavigationGuardProvider></BrowserRouter>
</QueryClientProvider></ThemeProvider>);
