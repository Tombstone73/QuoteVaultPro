import type { Express, RequestHandler } from "express";
import { and, eq, inArray } from "drizzle-orm";
import { materials, type QuoteWithRelations, type OrderWithRelations } from "@shared/schema";
import { calculateWrapNest, MAX_WRAP_COPIES, WrapTilePlanError, wrapPieceLabel, wrapAssumptionsSchema, wrapPreviewInput, wrapPreviewPath,
  type WrapAssumptions, type WrapLine, type WrapPreview, type WrapPreviewInput } from "@shared/wrapNesting";
import { resolveSavedLineItemOptions, type ResolvedSavedLineItemOption } from "@shared/lineItemOptionSelections";
import { normalizePbv2Tree } from "@shared/pbv2OrderEntryRuntime";
import { deriveRollPrintableWidth } from "@shared/pbv2/rollMediaLayout";
import { getProductAllowRotation, parseProductPricingBoolean } from "@shared/pbv2/productPricingRotation";
import { db } from "../db";
import { storage } from "../storage";
import { defineStaffRead, staffActorFromRequest, staffOperationsFor, StaffOperationError, type StaffOperationActor } from "./index";
import { internalQuoteRole } from "./quotes";

type SavedLine = QuoteWithRelations["lineItems"][number] | OrderWithRelations["lineItems"][number];
const opId = "wrap_nesting.preview";

const positive = (value: unknown) => {
  const n = (typeof value === "string" || typeof value === "number") ? Number(value) : NaN;
  return n > 0 && n <= 12000 ? n : null;
};
function savedRotation(line: SavedLine): { preferred: boolean | null; lock?: WrapLine["rotationLock"] } {
  const pricing = line.pbv2SnapshotJson?.pbv2PricingSnapshot;
  const saved = parseProductPricingBoolean(pricing?.formulaVariables?.allow_rotation)
    ?? parseProductPricingBoolean(pricing?.rollLayout?.allowRotation);
  const preferred = saved ?? getProductAllowRotation(line.product.pricingProfileConfig);
  if (saved !== false) return { preferred };

  const source = pricing?.formulaVariableSources?.allow_rotation ?? "";
  if (source === "default.allow_rotation=false" || source.startsWith("product.pricingProfileConfig.") ||
      source === "formula_library.config.variables") return { preferred };

  // Effective PBV2 selections may include defaults. Only the saved line choice proves a lock.
  const choice = source.startsWith("pbv2.choice:") ? source.slice("pbv2.choice:".length) : null;
  if (choice && Object.prototype.hasOwnProperty.call(pricing?.rawSelections ?? {}, choice)) return { preferred, lock: "explicit" };
  return { preferred, lock: "unverified" };
}

function savedLaminate(line: SavedLine): WrapLine["laminate"] {
  const tree = normalizePbv2Tree(line.pbv2SnapshotJson?.treeJson ?? line.product.optionTreeJson);
  const isLaminate = ({ optionLabel, optionKey }: ResolvedSavedLineItemOption) =>
    /\blaminat(?:e|ion)\b/i.test(optionLabel) ||
    /\blaminat(?:e|ion)\b/i.test(optionKey.replace(/[_-]/g, " "));
  const option = resolveSavedLineItemOptions(line, tree).find(isLaminate) ??
    (tree ? resolveSavedLineItemOptions(line, null).find(isLaminate) : undefined);
  if (!option) return null;

  const value = option.dropdownValue;
  const label = option.selectedLabel.trim();
  const absent = /^(?:none|no|off|no laminat(?:e|ion))$/i;
  if (value === false || absent.test(label) || (typeof value === "string" && absent.test(value.trim()))) return "none";
  if (typeof value !== "string" || !value.trim() || /^(?:yes|true)$/i.test(value.trim()) || !label) return null;

  // PBV2 keys and choice values are local to a product. Use the resolved
  // value for compatibility so equivalent saved formats can share a run.
  return { id: JSON.stringify([line.productId, option.optionKey, value.trim()]), label };
}

async function preview(actor: StaffOperationActor, input: WrapPreviewInput): Promise<WrapPreview> {
  const { kind, recordId } = input;
  const { organizationId } = actor;
  // Use the same tenant and quote-creator selector as the native detail reads.
  const record = kind === "quote"
    ? await storage.getQuoteById(organizationId, recordId, internalQuoteRole(actor.organizationRole) ? undefined : actor.userId)
    : await storage.getOrderById(organizationId, recordId);
  if (!record) throw new StaffOperationError(404, "The saved record was not found.");
  const title = "quoteNumber" in record ? "Quote " + (record.displayNumber ?? record.quoteNumber)
    : "Order " + (record.displayNumber ?? record.orderNumber);
  const requestedIds = new Set(input.lineIds);
  if (input.lineIds && requestedIds.size !== input.lineIds.length) throw new StaffOperationError(400, "Select each line once.");
  const rotationOverrides = new Map(input.rotationOverrides?.map(({ lineId, rotation }) => [lineId, rotation]));
  if (rotationOverrides.size !== (input.rotationOverrides?.length ?? 0)) {
    throw new StaffOperationError(400, "Supply one rotation override per selected line.");
  }
  if (Array.from(rotationOverrides.keys()).some(id => !requestedIds.has(id))) {
    throw new StaffOperationError(400, "Apply rotation overrides only to selected lines.");
  }
  const projected = record.lineItems.flatMap((line, index) => {
    const widthIn = positive(line.width), heightIn = positive(line.height);
    if (line.product?.organizationId !== organizationId || line.product.isService ||
        (line.productType !== "wide_roll" && line.product.materialType !== "roll") ||
        /^(cancell?ed|void(?:ed)?|deleted|archived)$/i.test(line.status) ||
        widthIn == null || heightIn == null || line.quantity < 1) return [];
    const raw = line.pbv2SnapshotJson?.pbv2PricingSnapshot;
    const roll = raw?.rollLayout;
    const filmId = roll?.materialId ?? ("materialId" in line ? line.materialId : null) ??
      (line.materialUsages.length === 1 ? line.materialUsages[0].materialId : null) ?? line.product.primaryMaterialId;
    return [{ line, widthIn, heightIn, number: index + 1, filmId: typeof filmId === "string" && filmId ? filmId : null, roll,
      printableWidthIn: positive(roll?.printableWidthIn) ?? positive(raw?.formulaVariables?.printable_width),
      rotation: savedRotation(line) }];
  });
  if (Array.from(requestedIds).some(id => !projected.some(row => row.line.id === id))) {
    throw new StaffOperationError(404, "One or more selected lines are no longer available as sized roll pieces.");
  }
  const rows = input.lineIds ? projected.filter(row => requestedIds.has(row.line.id)) : projected;
  const materialIds = Array.from(new Set(rows.flatMap(row => row.filmId ? [row.filmId] : [])));
  const materialRows = materialIds.length ? await db.select({ id: materials.id, label: materials.name, width: materials.width, edgeWaste: materials.edgeWasteInPerSide })
    .from(materials).where(and(eq(materials.organizationId, organizationId), inArray(materials.id, materialIds))) : [];
  const byMaterial = new Map(materialRows.map(row => [row.id, row]));
  const lines: WrapLine[] = rows.map(({ line, number, widthIn, heightIn, filmId, rotation }) => {
    const film = filmId ? byMaterial.get(filmId) : undefined;
    return { id: line.id, number, label: ("productName" in line ? line.productName : line.description).slice(0, 160),
      widthIn, heightIn, quantity: line.quantity, film: film ? { id: film.id, label: film.label } : null,
      laminate: savedLaminate(line), rotationLocked: rotation.lock != null, rotationLock: rotation.lock };
  });
  function common<T>(values: T[]) {
    return values.length > 0 && values.every(value => value === values[0]) ? values[0] : null;
  }
  const media = rows.map(({ filmId, roll, printableWidthIn }) => {
    const film = filmId ? byMaterial.get(filmId) : undefined;
    const physicalWidthIn = positive(roll?.physicalRollWidthIn) ?? positive(film?.width);
    const usableWidthIn = printableWidthIn ?? (film?.edgeWaste == null ? null
      : deriveRollPrintableWidth({ physicalRollWidthIn: physicalWidthIn, edgeWasteInPerSide: film.edgeWaste }));
    return { physicalWidthIn, usableWidthIn };
  });
  const assumptions: WrapAssumptions = {
    physicalWidthIn: common(media.map(row => row.physicalWidthIn)),
    usableWidthIn: common(media.map(row => row.usableWidthIn)),
    allowRotation: common(rows.map(row => row.rotation.preferred)) === true,
    ...input.assumptions,
  };
  // PBV2's piece, registration, and billing values are per-line formula inputs.
  // They don't define a shared panel's gap, cutter reserve or billing scope.
  if (!wrapAssumptionsSchema.safeParse(assumptions).success) {
    throw new StaffOperationError(400, "Usable width must not exceed the physical roll width.");
  }
  if (input.lineIds && lines.reduce((count, line) => count + line.quantity, 0) > MAX_WRAP_COPIES) {
    throw new StaffOperationError(400, "Select at most " + MAX_WRAP_COPIES + " copies per preview.");
  }
  const href = (kind === "quote" ? "/quotes/" : "/orders/") + encodeURIComponent(recordId);
  if (input.tilePlans?.length && (!input.lineIds || assumptions.usableWidthIn == null)) {
    throw new StaffOperationError(400, "Select the lines and enter the usable width before tiling.");
  }
  try {
    const previewLines = lines.map(line => ({ ...line, rotationOverride: rotationOverrides.get(line.id) }));
    const result = input.lineIds && assumptions.usableWidthIn != null
      ? calculateWrapNest(previewLines, { ...assumptions, usableWidthIn: assumptions.usableWidthIn }, input.tilePlans) : null;
    const prices: NonNullable<WrapPreview["prices"]> = {};
    if (result) for (const { line } of rows) {
      const snapshot = line.pbv2SnapshotJson as {
        pricing?: { optionsCents?: number; accountAdjustment?: unknown };
        pbv2PricingSnapshot?: { configuredRates?: { perSqftCents?: number }; rawBasePrice?: number };
      } | null;
      const runtime = snapshot?.pbv2PricingSnapshot;
      const rate = runtime?.configuredRates?.perSqftCents ?? Math.round(Number(runtime?.rawBasePrice) * 100);
      const options = snapshot?.pricing?.optionsCents;
      const amount = "linePrice" in line ? line.linePrice : "totalPrice" in line ? line.totalPrice : null;
      if (amount == null || !Number.isFinite(Number(amount))) continue;
      const savedAt = "updatedAt" in line ? line.updatedAt : null;
      const stamp = savedAt instanceof Date ? savedAt : savedAt ? new Date(String(savedAt)) : null;
      prices[line.id] = {
        currentCents: Math.round(Number(amount) * 100),
        rateCents: Number.isSafeInteger(rate) && rate > 0 ? rate : null,
        optionsCents: typeof options === "number" && Number.isSafeInteger(options) ? options : null,
        version: stamp && Number.isFinite(stamp.getTime())
          ? stamp.toISOString() : null,
        adjusted: !!snapshot?.pricing?.accountAdjustment || ("overridePriceCents" in line && line.overridePriceCents != null),
      };
    }
    return { label: title, href, lines, assumptions, supportsLineRotationOverrides: true, result,
      ...(result ? { prices } : {}) };
  } catch (error) {
    if (error instanceof WrapTilePlanError) throw new StaffOperationError(400, error.message);
    throw error;
  }
}

export const wrapNestingOperation = defineStaffRead({
  id: opId,
  mcpRead: { project(raw) {
    const data = raw as WrapPreview;
    const { lines, result } = data;
    return {
      label: data.label,
      assumptions: data.assumptions,
      lines: lines.slice(0, 100),
      lineCount: lines.length,
      result: result ? {
        requestedCopies: result.requestedCopies, placedCopies: result.placedCopies, placedTiles: result.placedTiles,
        finishedAreaSqFt: result.finishedAreaSqFt, occupiedIn: result.occupiedIn, knownAllowanceIn: result.knownAllowanceIn,
        productionIn: result.productionIn, billableIn: result.billableIn, runCount: result.runs.length,
        runs: result.runs.slice(0, 50).map(run => ({
          lineIds: run.lineIds, film: run.film, laminate: run.laminate, panelCount: run.panels.length,
          unplacedCopies: run.unplaced.length, occupiedIn: run.occupiedIn, knownAllowanceIn: run.knownAllowanceIn,
          productionIn: run.productionIn, billableIn: run.billableIn,
        })),
      } : null,
    };
  } },
  description: "Preview shared roll nesting and footage for saved sized quote or order lines. First omit lineIds to see eligible lines and saved assumptions. Use the stated preview width, spacing, rotation, panel limits and allowances. Optional rotationOverrides let selected line IDs allow rotation or keep the entered orientation for this preview. Optional tilePlans split oversized lines into finished widths before nesting, with seam overlap added to all but the last tile. If spacing is omitted the geometry uses zero; missing lead/trail or billing policy leaves those totals unknown. Read-only; never applies pricing.",
  transports: [{ method: "POST", path: wrapPreviewPath }],
  input: wrapPreviewInput, available: () => true, authorize: () => {},
  read: preview,
  // Chat gets the same calculation totals without sending SVG coordinates for every copy.
  projectForDispatch: (_actor, raw) => {
    const data = raw as WrapPreview;
    if (!data.result) return data;
    return { ...data, result: { ...data.result, runs: data.result.runs.map(({ panels, ...run }) => ({
      ...run,
      panels: panels.map(({ placements, ...panel }) => ({ ...panel, copyLabels: placements.map(wrapPieceLabel) })),
    })) } };
  },
  sourceLinks: (data, input) => [{ entityId: input.recordId, label: (data as WrapPreview).label, href: (data as WrapPreview).href }],
});

export function registerWrapNestingRoutes(app: Express, middleware: { isAuthenticated: RequestHandler; tenantContext: RequestHandler }) {
  const registry = staffOperationsFor(app);
  registry.register(wrapNestingOperation);
  app.post(wrapPreviewPath, middleware.isAuthenticated, middleware.tenantContext, async (req, res, next) => {
    try {
      const data = await registry.read(opId, staffActorFromRequest(req), req.body);
      return res.json({ success: true, data });
    } catch (error) {
      if (error instanceof StaffOperationError) return res.status(error.status).json({ message: error.message });
      return next(error);
    }
  });
}
