import { db } from "../db";
import { purchasingCatalog, recoverPurchasingSource } from "../services/assistant/vendorPurchasingStore";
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

test.each(['current','foreign review','replaced','removed replacement','multiple','removed','hash','identity','deleted'])('recover purchasing source from scoped persisted metadata: %s', async scenario => {
  const scope = {organizationId:'tenant',userId:'staff',conversationId:'chat'};
  const original = {attachmentId:'a',fileRecordId:'f',fileName:'invoice.pdf',mimeType:'application/pdf',sha256:'a'.repeat(64)};
  const state = {original,version:8,sourceChecks:{},selections:{target:'draft'},review:null};
  const latest = {sequence:9,upload:{id:['replaced','removed replacement'].includes(scenario)?'new':'a',fileRecordId:scenario==='identity'?'other':'f',originalFilename:original.fileName,mimeType:original.mimeType,removedAt:scenario.includes('removed')?new Date():null},checksum:scenario==='hash'?'b'.repeat(64):original.sha256,lifecycle:scenario==='deleted'?'deleted':'stored_hot'};
  const predicates: SQL[] = [];
  function selection(rows: unknown[]) {
    const query = {from:()=>query,innerJoin:()=>query,leftJoin:()=>query,where:(condition:SQL)=>{predicates.push(condition);return query;},orderBy:()=>query,limit:async()=>rows};
    return query;
  }
  (db.select as jest.Mock).mockReturnValueOnce(selection([])); // No in-flight submission.
  (db.select as jest.Mock).mockReturnValueOnce(selection(scenario==='foreign review'?[]:[{id:'review',semanticChanges:{vendorPurchasing:state}}]));
  if (scenario!=='foreign review') (db.select as jest.Mock).mockReturnValueOnce(selection(scenario==='multiple'?[latest,latest]:[latest]));
  const lookup = recoverPurchasingSource(scope);
  if (scenario==='current') await expect(lookup).resolves.toMatchObject({original,version:8,awaitingInput:true,requiresDraftPermission:true});
  else if (['foreign review','replaced','multiple'].includes(scenario)) await expect(lookup).resolves.toBeNull();
  else await expect(lookup).rejects.toThrow();
  for (const predicate of predicates) expect(new PgDialect().sqlToQuery(predicate).params).toEqual(expect.arrayContaining(['tenant','staff','chat']));
});

test("automatic SKU lookup checks both exact fields in active tenant rows without name fallback", async () => {
  const candidates = [{id:"one"}, {id:"two"}];
  const query = capture(candidates);
  expect(await purchasingCatalog.materials("tenant","vendor","  Code-2 ","Film",null)).toEqual(candidates);
  const {sql, params} = query();
  expect(params).toEqual(["tenant",true,"Code-2","Code-2"]);
  expect(sql).toMatch(/organization_id.* and .*is_active.* and .*lower\(trim\("materials"\."sku"\)\).* or .*lower\(trim\("materials"\."vendor_sku"\)\)/);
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
