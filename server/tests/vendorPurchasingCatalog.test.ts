import { db } from "../db";
import { purchasingCatalog } from "../services/assistant/vendorPurchasingStore";
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import { materials } from "@shared/schema";

jest.mock("../db", () => ({ db: { select: jest.fn() } }));

// Compile the actual predicate without opening a connection. The preparation suite
// separately checks that two returned candidates block an executable draft.
function capture(rows: unknown[] = []) {
  const where = jest.fn((_condition: SQL) => ({ orderBy: () => ({ limit: async () => rows }) }));
  (db.select as jest.Mock).mockReturnValue({ from: () => ({ where }) });
  return () => new PgDialect().sqlToQuery(where.mock.calls[0]![0]);
}

beforeEach(() => jest.clearAllMocks());

test("automatic SKU matching is tenant-, active- and vendor-scoped and never falls through to a name", async () => {
  const candidates = [{id:"one"}, {id:"two"}];
  const query = capture(candidates);
  expect(await purchasingCatalog.materials("tenant","vendor","  Code-2 ","Film",null)).toEqual(candidates);
  const {sql, params} = query();
  expect(params).toEqual(["tenant",true,"vendor","Code-2","","Code-2"]);
  expect(sql).toMatch(/organization_id.* and .*is_active.* and .*preferred_vendor_id.* and .*vendor_sku.* or .*vendor_sku" is null.* and .*"sku"/);
  expect(sql).not.toMatch(/"name"|ilike|ai_parsing_description/i);
  expect(db.select).toHaveBeenCalledWith(expect.objectContaining({purchaseUnit:materials.vendorCostUnit,conversion:materials.inventoryUnitsPerPurchaseUnit,minimum:materials.minimumPurchaseQuantity}));
});

test("without a printed SKU, only the exact native name within this vendor is considered", async () => {
  const query = capture();
  await purchasingCatalog.materials("tenant","vendor",null,"Film",null);
  expect(query().params).toEqual(["tenant",true,"vendor","Film"]);
  expect(query().sql).toMatch(/preferred_vendor_id.* and lower\(trim\("materials"\."name"\)\) = lower\(trim\(/);
});

test("staff can use tenant-native identity, but supplier SKU is still qualified by vendor", async () => {
  const query = capture();
  await purchasingCatalog.materials("tenant","vendor","printed","Film"," selected ");
  expect(query().params).toEqual(["tenant",true,"selected","selected","selected","vendor","selected"]);
  expect(query().sql).toMatch(/"id".* or .*"sku".* or .*"name".* or .*preferred_vendor_id.* and .*vendor_sku/);
});

test("empty identity or blank explicit selection cannot broaden the lookup", async () => {
  await expect(purchasingCatalog.materials("tenant","vendor",null,"  ",null)).resolves.toEqual([]);
  await expect(purchasingCatalog.materials("tenant","vendor","printed","Film","  ")).resolves.toEqual([]);
  expect(db.select).not.toHaveBeenCalled();
});
