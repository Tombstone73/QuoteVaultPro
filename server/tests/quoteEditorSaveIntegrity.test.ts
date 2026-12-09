import { beforeAll, beforeEach, describe, expect, jest, test } from "@jest/globals";
import { getTableColumns, type SQL } from "drizzle-orm";
import { PgDialect, type AnyPgTable } from "drizzle-orm/pg-core";
import { assistantQuoteIntakeSessions, auditLogs, customers, organizations, productDesignConfigs, products, quoteLineItems, quotes } from "@shared/schema";
import { materializeLineItemDesignSnapshot } from "../services/designLineItemSnapshot";

// Real proposal, native editor-save, canonical transaction, bundle/totals and
// policy helpers. Synthetic persistence only; no database/provider or external IO.
type Row = Record<string, any>;
let tables: Map<AnyPgTable, Row[]>;
let workflowCorrection: Row;
let savePriceDrift: number;
const copy = <T,>(value: T): T => structuredClone(value);
const dialect = new PgDialect();
const rows = (table: AnyPgTable) => {
  const values = tables.get(table);
  if (!values) throw new Error(`Unallocated synthetic table: ${String(table)}`);
  return values;
};
function matching(table: AnyPgTable, predicate: SQL) {
  const query = dialect.sqlToQuery(predicate);
  const terms = Array.from(query.sql.matchAll(/"[^"]+"\."([^"]+)" = \$(\d+)/g));
  if (!terms.length || query.sql.replace(/"[^"]+"\."[^"]+" = \$\d+|\band\b|[()\s]/g, "")) throw new Error(`Unsupported predicate: ${query.sql}`);
  const columns = getTableColumns(table);
  return rows(table).filter((row) => terms.every(([, column, index]) => {
    const key = Object.keys(columns).find((key) => columns[key].name === column);
    if (!key) throw new Error(`Unknown column: ${column}`);
    return row[key] === query.params[Number(index) - 1];
  }));
}
const fakeDb = {
  select: (_projection?: unknown) => ({ from: (table: AnyPgTable) => {
    let selected: Row[] = [];
    const query = {
      where: (predicate: SQL) => { selected = matching(table, predicate); return query; },
      for: (mode: string) => { expect(mode).toBe("update"); return query; },
      limit: async (count: number) => copy(selected.slice(0, count)),
      then: (resolve: (value: Row[]) => unknown, reject: (error: unknown) => unknown) => Promise.resolve(copy(selected)).then(resolve, reject),
    };
    return query;
  } }),
  insert: (table: AnyPgTable) => ({ values: (values: Row) => {
    let inserted: Row | undefined;
    const perform = () => {
      if (!inserted) { inserted = { id: `new_${rows(table).length + 1}`, status: "draft", ...copy(values) }; rows(table).push(inserted); }
      return [copy(inserted)];
    };
    return { returning: async () => perform(), then: (resolve: (value: Row[]) => unknown, reject: (error: unknown) => unknown) => Promise.resolve().then(perform).then(resolve, reject) };
  } }),
  update: (table: AnyPgTable) => ({ set: (values: Row) => ({ where: (predicate: SQL) => {
    let updated: Row[] | undefined;
    const perform = () => {
      if (!updated) { updated = matching(table, predicate); updated.forEach((row) => Object.assign(row, copy(values))); }
      return copy(updated);
    };
    return { returning: async () => perform(), then: (resolve: (value: Row[]) => unknown, reject: (error: unknown) => unknown) => Promise.resolve().then(perform).then(resolve, reject) };
  } }) }),
  transaction: async <T,>(callback: (tx: object) => Promise<T>) => {
    const before = new Map(Array.from(tables, ([table, values]) => [table, copy(values)]));
    try { return await callback(fakeDb); } catch (error) { tables = before; throw error; }
  },
};
function readQuote(org: string, id: string) {
  const quote = rows(quotes).find((row) => row.id === id && row.organizationId === org);
  return quote ? copy({ ...quote, lineItems: rows(quoteLineItems).filter((row) => row.quoteId === id) }) : undefined;
}
const updateLineItem = jest.fn(async (id: string, update: Row) => {
  const line = rows(quoteLineItems).find((row) => row.id === id)!;
  Object.assign(line, copy(update), workflowCorrection);
  if (savePriceDrift) line.linePrice = Number(line.linePrice) + savePriceDrift;
  return copy(line);
});
jest.unstable_mockModule("../db", () => ({ db: fakeDb, hasQuoteAttachmentPagesTable: () => false, hasPageCountStatusColumn: () => false }));
jest.unstable_mockModule("../storage", () => ({ storage: { getQuoteById: async (org: string, id: string) => readQuote(org, id), getProductById: async (org: string, id: string) => copy(rows(products).find((row) => row.id === id && row.organizationId === org)) } }));
jest.unstable_mockModule("../storage/quotes.repo", () => ({ QuotesRepository: class {
  getQuoteById = async (org: string, id: string) => readQuote(org, id);
  updateQuote = async (org: string, id: string, update: Row) => { Object.assign(rows(quotes).find((row) => row.id === id && row.organizationId === org)!, copy(update)); };
  updateLineItem = updateLineItem;
  deleteLineItem = async (id: string) => { tables.set(quoteLineItems, rows(quoteLineItems).filter((row) => row.id !== id)); };
  addLineItem = async (quoteId: string, input: Row) => {
    // Model the verified repository omission: the native boundary must persist
    // productionNotes separately without refreshing workflow a second time.
    const { productionNotes: _omitted, ...data } = input;
    const design = materializeLineItemDesignSnapshot({ config: null, requestedEffectiveRequiresDesign: data.requiresDesign });
    const line = { ...data, ...design, requiresDesign: design.effectiveRequiresDesign, requiresProofApproval: data.requiresProofApproval ?? false, quoteId, id: "created_line" };
    rows(quoteLineItems).push(copy(line)); return copy(line);
  };
} }));
const priceLineItem = jest.fn(async (input: Row) => ({ lineTotalCents: input.quantity * 2500, pbv2TreeVersionId: "tree", pbv2SnapshotJson: { selectedOptions: [], totalCents: input.quantity * 2500 }, breakdown: { baseCents: input.quantity * 2500, optionsCents: 0 } }));
jest.unstable_mockModule("../services/pricing/PricingService", () => ({ priceLineItem, inspectProductPricing: priceLineItem, evaluatePricingPreviewFromTree: priceLineItem, getPbv2PricingVariableDefinitions: priceLineItem, loadCurrentPbv2DraftTreeVersion: priceLineItem, readablePbv2TreeVersionId: priceLineItem, ProductPricingReadError: Error }));
jest.unstable_mockModule("../tenantContext", () => ({ DEFAULT_ORGANIZATION_ID: "synthetic_org", getRequestOrganizationId: () => "synthetic_org" }));

let service: typeof import("../services/assistant/quoteEditorOperationService").quoteEditorOperationService;
let completeChanges: typeof import("../services/assistant/quoteEditorOperationService").completeQuoteEditorChanges;
let nativeSave: typeof import("../routes/quotes.routes").saveQuoteEditor;
beforeAll(async () => {
  ({ quoteEditorOperationService: service, completeQuoteEditorChanges: completeChanges } = await import("../services/assistant/quoteEditorOperationService"));
  ({ saveQuoteEditor: nativeSave } = await import("../routes/quotes.routes"));
});
const design = materializeLineItemDesignSnapshot({ config: null, requestedEffectiveRequiresDesign: false });
const line = (id: string, extra: Row = {}) => ({ ...design, id, quoteId: "q", productId: "p", productName: "Synthetic board", productType: "wide_roll", width: "12", height: "12", quantity: 1, status: "active", linePrice: "25.00", displayOrder: 0, requiresDesign: false, requiresPrepress: null, requiresProofApproval: false, specsJson: {}, optionSelectionsJson: { selected: {} }, pbv2SnapshotJson: { selectedOptions: [] }, isTaxableSnapshot: true, ...extra });
beforeEach(() => {
  tables = new Map<AnyPgTable, Row[]>([
    [quotes, [{ id: "q", organizationId: "org", status: "draft", revision: 7, quoteNumber: 1, displayNumber: "QT-1", customerId: null, contactId: null, subtotal: "25.00", taxableSubtotal: "25.00", taxAmount: "0.00", totalPrice: "25.00", taxRate: "0", discountAmount: "0", shippingCents: 0, convertedToOrderId: null, validUntil: null }]],
    [quoteLineItems, [line("parent", { lineItemRole: "parent", parentPriceMode: "sum_children", childCalculatedTotalCents: 2500 }), line("child", { lineItemRole: "child", parentLineItemId: "parent" })]],
    [organizations, [{ id: "org", settings: {} }]], [products, [{ id: "p", organizationId: "org", name: "Synthetic board", isActive: true, isTaxable: true, requiresProofApproval: false }]],
    [customers, []], [productDesignConfigs, []], [assistantQuoteIntakeSessions, []], [auditLogs, []],
  ]);
  workflowCorrection = {}; savePriceDrift = 0; jest.clearAllMocks();
});
const prepare = (request: Row) => service.prepare({ organizationId: "org", userId: "actor", conversationId: "conversation", request: { quoteId: "q", ...request } as any });
const execute = (preview: Awaited<ReturnType<typeof prepare>>) => service.execute({ organizationId: "org", actorUserId: "actor", quoteId: "q", quoteIntakeSessionId: preview.quoteIntakeSessionId, proposalFingerprint: preview.proposalFingerprint, expectedQuoteFingerprint: preview.expectedQuoteFingerprint });

describe("canonical Quote proposal-to-save integrity", () => {
  test("reviews and saves recalculated bundle parent with the child, not the stale wrapper total", async () => {
    const preview = await prepare({ lines: { update: [{ id: "child", changes: { quantity: 2 } }] } });
    expect(preview.subtotalCentsAfter).toBe(5000);
    expect(preview.totalCentsAfter).toBe(5000);
    expect(preview.changes.find((change) => change.field === "Bundle parent")?.after).toContain('"totalCents":5000');
    expect((await execute(preview)).quote.totalCents).toBe(5000);
    expect(rows(quoteLineItems).find((row) => row.id === "parent")?.childCalculatedTotalCents).toBe(5000);
    expect(rows(auditLogs)).toHaveLength(1);
    expect(rows(assistantQuoteIntakeSessions)[0].status).toBe("created");
  });

  test.each(["cancel", "delete"])("reviews bundle recalculation after child %s", async (operation) => {
    const preview = await prepare({ lines: operation === "delete" ? { delete: ["child"] } : { update: [{ id: "child", changes: { status: "canceled" } }] } });
    expect(preview.totalCentsAfter).toBe(0);
    expect((await execute(preview)).quote.totalCents).toBe(0);
  });

  test("preserves native manual bundle parent price while reviewing changed child calculation", async () => {
    Object.assign(rows(quoteLineItems)[0], { parentPriceMode: "manual_override", linePrice: "30.00" });
    Object.assign(rows(quotes)[0], { subtotal: "30.00", taxableSubtotal: "30.00", totalPrice: "30.00" });
    const preview = await prepare({ lines: { update: [{ id: "child", changes: { quantity: 2 } }] } });
    expect(preview.totalCentsAfter).toBe(3000);
    expect((await execute(preview)).quote.totalCents).toBe(3000);
    expect(rows(quoteLineItems)[0].childCalculatedTotalCents).toBe(5000);
  });

  test.each([
    ["price", { drift: 1 }], ["proof policy", { requiresProofApproval: true }],
    ["design snapshot", { estimatedDesignMinutesSnapshot: 60 }], ["production notes", { productionNotes: "Unreviewed" }],
    ["display order", { displayOrder: 99 }],
  ])("rolls back %s mismatch, proposal consumption and audit before commit", async (_label, correction) => {
    const preview = await prepare({ lines: { update: [{ id: "child", changes: { quantity: 2 } }] } });
    const beforeQuote = copy(rows(quotes)); const beforeLines = copy(rows(quoteLineItems));
    if ("drift" in correction) savePriceDrift = correction.drift as number; else workflowCorrection = correction;
    await expect(execute(preview)).rejects.toMatchObject({ code: "QUOTE_READBACK_MISMATCH" });
    expect(rows(quotes)).toEqual(beforeQuote); expect(rows(quoteLineItems)).toEqual(beforeLines);
    expect(rows(assistantQuoteIntakeSessions)[0].status).toBe("preview_ready");
    expect(rows(auditLogs)).toHaveLength(0);
  });

  test("native save persists update displayOrder and newly created productionNotes", async () => {
    const result = await nativeSave({ organizationId: "org", actorUserId: "actor", quoteId: "q", body: { expectedRevision: 7, header: {}, lines: {
      update: [{ id: "child", data: { productId: "p", width: 12, height: 12, quantity: 1, displayOrder: 4 } }],
      create: [{ clientKey: "new-1", data: { productId: "p", width: 12, height: 12, quantity: 1, productionNotes: "Pack flat", displayOrder: 5 } }], delete: [],
    } } });
    expect(updateLineItem).toHaveBeenCalledWith("child", expect.objectContaining({ displayOrder: 4 }));
    expect((result.quote as any).lineItems.find((row: Row) => row.id === "created_line")).toMatchObject({ productionNotes: "Pack flat", displayOrder: 5 });
  });

  test("reviewed line creation saves notes, ordering and native workflow defaults under the same guard", async () => {
    const preview = await prepare({ lines: { create: [{ productId: "p", width: 12, height: 12, quantity: 1, productionNotes: "Pack flat", displayOrder: 5 }] } });
    expect(preview.totalCentsAfter).toBe(5000);
    expect((await execute(preview)).quote.totalCents).toBe(5000);
    expect(rows(quoteLineItems).find((row) => row.id === "created_line")).toMatchObject({ productionNotes: "Pack flat", displayOrder: 5, requiresProofApproval: false });
  });

  test("rejects a same-price PBV2 snapshot change inside native save", async () => {
    const preview = await prepare({ lines: { update: [{ id: "child", changes: { quantity: 2 } }] } });
    workflowCorrection = { pbv2SnapshotJson: { selectedOptions: [], totalCents: 5000, unreviewedRule: true } };
    await expect(execute(preview)).rejects.toMatchObject({ code: "QUOTE_READBACK_MISMATCH" });
    expect(rows(quoteLineItems)[1].quantity).toBe(1);
    expect(rows(auditLogs)).toHaveLength(0);
  });

  test("does not mistake PostgreSQL JSONB object-key reordering for a pricing change", async () => {
    const preview = await prepare({ lines: { update: [{ id: "child", changes: { quantity: 2 } }] } });
    workflowCorrection = { pbv2SnapshotJson: { totalCents: 5000, selectedOptions: [] } };
    expect((await execute(preview)).quote.totalCents).toBe(5000);
  });

  test("reviews native customer billing snapshot effects without replacing a saved destination", async () => {
    rows(customers).push({ id: "customer", organizationId: "org", companyName: "Synthetic customer", billingStreet1: "123 Billing", billingCountry: "US", alwaysRequireProof: false });
    Object.assign(rows(quotes)[0], { shipToName: "Saved receiving", shipToAddress1: "456 Destination", shipToCountry: "US" });
    const preview = await prepare({ header: { customerId: "customer", taxRate: 0 } });
    expect(preview.changes.find((change) => change.field === "billToAddress1")?.after).toBe("123 Billing");
    expect(preview.changes.find((change) => change.field === "shipToAddress1")?.after).toBe("456 Destination");
    await execute(preview);
    expect(rows(quotes)[0]).toMatchObject({ customerId: "customer", billToAddress1: "123 Billing", shipToAddress1: "456 Destination" });
  });

  test("includes the shared native deadline projection in before/after review", async () => {
    Object.assign(rows(quotes)[0], { requestedDueDate: "2026-12-05T00:00:00.000Z", deadlineJson: { requested: { date: "2026-12-05", kind: "date_only", localTime: null, timezone: "America/New_York", instant: null, sourceText: null }, accepted: null } });
    const preview = await prepare({ header: { requestedDueDate: "2026-12-08T00:00:00.000Z" } });
    expect(preview.changes.find((change) => change.field === "requestedDueDate")).toMatchObject({ before: "2026-12-05", after: "2026-12-08" });
    expect(String(preview.changes.find((change) => change.field === "deadlineJson")?.after)).toContain("2026-12-08");
    await execute(preview);
    expect(rows(quotes)[0].deadlineJson.requested.date).toBe("2026-12-08");
  });

  test("rejects a review exceeding 200 complete parts instead of presenting truncated changes", async () => {
    const changes = Array.from({ length: 100 }, (_, index) => ({ id: `line_${index}`, changes: { description: "D".repeat(2000), productionNotes: "N".repeat(2000) } }));
    tables.set(quoteLineItems, changes.map((change) => line(change.id)));
    await expect(prepare({ lines: { update: changes } })).rejects.toMatchObject({ code: "QUOTE_REVIEW_TOO_LARGE" });
    expect(rows(assistantQuoteIntakeSessions)[0].status).toBe("abandoned");
    expect(rows(auditLogs)).toHaveLength(0);
  });

  test("review exposes workflow, productionNotes, status and ordering after long descriptions without losing any characters", async () => {
    const notes = "N".repeat(1990) + "NOTES-END";
    const preview = await prepare({ lines: { update: [{ id: "child", changes: { description: "D".repeat(2000), productionNotes: notes, requiresDesign: true, requiresPrepress: false, requiresProofApproval: true, displayOrder: 8, status: "canceled" } }] } });
    const after = preview.changes.filter((change) => change.field.startsWith("Line child")).map((change) => change.after).join("");
    expect(JSON.parse(after)).toMatchObject({ description: "D".repeat(2000), productionNotes: notes, requiresDesign: true, requiresPrepress: false, requiresProofApproval: true, displayOrder: 8, status: "canceled" });
    expect(preview.changes.every((change) => typeof change.after !== "string" || change.after.length <= 2000)).toBe(true);
  });

  test("retains full 4000-character header notes in numbered before/after review parts", async () => {
    const before = "B".repeat(4000); const after = "A".repeat(3997) + "END";
    const changes = completeChanges([{ field: "customerNotes", before, after }]);
    expect(changes.map((change) => change.before).join("")).toBe(before);
    expect(changes.map((change) => change.after).join("")).toBe(after);
    expect(changes.map((change) => change.field)).toEqual(["customerNotes (part 1/2)", "customerNotes (part 2/2)"]);
  });
});
