import { createHash } from "node:crypto";
import { and, asc, eq, inArray, or, sql } from "drizzle-orm";
import { auditLogs, inventoryReservations, materials } from "@shared/schema";
import { inkIssueInventoryQuantity, inkIssueUnits, type InkIssueStation, type ProductionInkIssue,
  type ProductionInkIssueReceipt, type ProductionInkOptions } from "@shared/productionInkIssue";
import { getProductionMachineOptions } from "@shared/productionMachineOptions";
import { normalizeMaterialUnit, roundMaterialQuantity } from "@shared/materialUnits";
import { db } from "../db";
import { getProductionConfigForOrganization } from "../routes/production.shared";
import { InventoryRepository } from "../storage/inventory.repo";
import { readStockAvailability } from "./fulfillment/stockAvailability";

export class ProductionInkIssueError extends Error {
  constructor(public readonly status: number, message: string) { super(message); }
}

async function inkMachines(organizationId: string, station: InkIssueStation, runner: Pick<typeof db, "select">) {
  const config = await getProductionConfigForOrganization(organizationId, runner);
  const configured = config.printerOptionsByStation?.[station];
  return getProductionMachineOptions(station, Array.isArray(configured) ? configured : undefined);
}

function inkMaterials(organizationId: string) {
  return and(eq(materials.organizationId, organizationId), eq(materials.isActive, true),
    or(eq(materials.type, "ink"), and(inArray(materials.materialForm, ["liquid", "each"]),
      sql`lower(trim(${materials.category})) = 'ink'`)));
}

export async function listProductionInkOptions(organizationId: string, station: InkIssueStation): Promise<ProductionInkOptions> {
  const [machines, rows] = await Promise.all([
    inkMachines(organizationId, station, db),
    db.select().from(materials).where(inkMaterials(organizationId)).orderBy(asc(materials.name), asc(materials.sku)),
  ]);
  return { machines, materials: rows.map(row => ({
    id: row.id, name: row.name, sku: row.sku, color: row.color, stock: row.stockQuantity, units: inkIssueUnits(row),
  })) };
}

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

async function availableInkStock(tx: Pick<Transaction,'select'>, material: typeof materials.$inferSelect, unit: "each" | "milliliter") {
  const { organizationId, id, sku } = material;
  if (unit === "each") {
    const stock = (await readStockAvailability(tx, organizationId, [{ id, materialId: id }])).get(id);
    if (stock?.status === "tracked") return stock.availableQuantity ?? 0;
    throw new ProductionInkIssueError(409, "Inventory reservations need reconciliation before this ink can be issued.");
  }
  const reservations = await tx.select({ unit: inventoryReservations.uom, quantity: inventoryReservations.qty })
    .from(inventoryReservations).where(and(eq(inventoryReservations.organizationId, organizationId),
      eq(inventoryReservations.status, "RESERVED"),
      or(and(eq(inventoryReservations.sourceType, "PBV2_MATERIAL"), inArray(inventoryReservations.sourceKey, [id, sku])),
        and(eq(inventoryReservations.sourceType, "MANUAL"), eq(inventoryReservations.sourceKey, sku)))));
  if (reservations.some(row => normalizeMaterialUnit(row.unit) !== unit))
    throw new ProductionInkIssueError(409, "Inventory reservations need reconciliation before this ink can be issued.");
  return roundMaterialQuantity(Number(material.stockQuantity) - reservations.reduce((total, row) => total + Number(row.quantity), 0));
}

async function inspectInkIssue(tx: Pick<Transaction,'select'>, organizationId:string,userId:string,input:ProductionInkIssue, lock:boolean) {
  const fingerprint = createHash("sha256").update(JSON.stringify(input)).digest("hex");
    const [prior] = await tx.select({ userId: auditLogs.userId, values: auditLogs.newValues }).from(auditLogs).where(and(
      eq(auditLogs.organizationId, organizationId), eq(auditLogs.entityType, "production_ink_issue"),
      eq(auditLogs.entityId, input.requestId), eq(auditLogs.actionType, "CREATE"),
    )).limit(1);
    if (prior) {
      const saved = prior.values as { fingerprint: string; receipt: ProductionInkIssueReceipt };
      if (prior.userId !== userId || saved?.fingerprint !== fingerprint || !saved.receipt)
        throw new ProductionInkIssueError(409, "This request belongs to a different ink issue.");
      return { receipt:saved.receipt, duplicate:true as const };
    }

    if (!(await inkMachines(organizationId, input.station, tx)).includes(input.machine))
      throw new ProductionInkIssueError(400, "Choose a configured machine for this production station.");

    const selection=tx.select().from(materials).where(and(inkMaterials(organizationId),eq(materials.id,input.materialId))).limit(1);
    const [material]=await (lock?selection.for('update'):selection);
    if (!material) throw new ProductionInkIssueError(404, "Choose an active ink Material or SKU from this organization.");
    const units = inkIssueUnits(material);
    if (!units) throw new ProductionInkIssueError(409, "Configure the ink's inventory and consumption units before issuing it.");
    const inventoryQuantity = inkIssueInventoryQuantity(units, input.quantity, input.unit);
    if (inventoryQuantity === null)
      throw new ProductionInkIssueError(400, "Enter a whole container count or a quantity in the ink's configured inventory unit.");
    const available=await availableInkStock(tx,material,units.unit);
    if (inventoryQuantity > available)
      throw new ProductionInkIssueError(409, "Available, unreserved ink stock is insufficient. Refresh stock or reduce the quantity.");

    return {duplicate:false as const,material,units,inventoryQuantity,available,fingerprint};
}

export async function reviewProductionInkIssue(org:string,user:string,input:ProductionInkIssue,tx?:Transaction){
  const state=await inspectInkIssue(tx??db,org,user,input,!!tx);
  const details=state.duplicate?{alreadyRecorded:true,stockAfter:state.receipt.stockAfter}:{material:state.material.name,sku:state.material.sku,stock:state.material.stockQuantity,available:state.available,inventoryQuantity:state.inventoryQuantity,unit:state.units.unit,machine:input.machine};
  return {summary:state.duplicate?'This inventory issue was already recorded.':'Decrease available ink stock and record a production issue.',details,revision:createHash('sha256').update(JSON.stringify(details)).digest('hex')};
}

export function recordProductionInkIssue(organizationId:string,userId:string,input:ProductionInkIssue){return db.transaction(tx=>recordProductionInkIssueInTransaction(tx,organizationId,userId,input));}
export async function recordProductionInkIssueInTransaction(tx:Transaction,organizationId:string,userId:string,input:ProductionInkIssue){
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`production-ink:${organizationId}:${input.requestId}`}, 0))`);
    const state=await inspectInkIssue(tx,organizationId,userId,input,true);
    if(state.duplicate)return {...state.receipt,duplicate:true};
    const {material,units,inventoryQuantity,fingerprint}=state;

    const activity = input.action === "ink_refill" ? "Ink refill" : "Cartridge replacement";
    const notes = [input.lot && `Lot ${input.lot}`, input.notes].filter(Boolean).join(" · ");
    const adjustment = await new InventoryRepository(tx).adjustInventory(organizationId, material.id, "manual_decrease",
      -inventoryQuantity, userId, `Ink issued to ${input.machine} · ${input.color} · ${activity}`, undefined, { notes });
    if (adjustment.quantityAfter === null) throw new Error("Inventory movement did not return a stock balance.");
    const receipt: ProductionInkIssueReceipt = {
      adjustmentId: adjustment.id, materialId: material.id, inventoryQuantity,
      inventoryUnit: units.unit, stockAfter: adjustment.quantityAfter,
    };
    await tx.insert(auditLogs).values({
      organizationId, userId, actionType: "CREATE", entityType: "production_ink_issue", entityId: input.requestId,
      entityName: material.sku, description: `${activity} · ${input.machine} · ${input.color}`,
      newValues: { ...input, materialSku: material.sku, materialColor: material.color, units, fingerprint, receipt },
    });
    return { ...receipt, duplicate: false };
}
