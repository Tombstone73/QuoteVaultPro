import { db } from "../db";
import { randomUUID } from "node:crypto";
import {
    auditLogs, companySettings, orders, vendors, purchaseOrderRevisions, type PurchaseOrderSnapshot,
    purchaseOrders,
    purchaseOrderLineItems,
    purchaseOrderPayments,
    materials,
    type Vendor,
    type InsertVendor,
    type PurchaseOrder,
    type PurchaseOrderLineItem,
    type InsertPurchaseOrder,
    type UpdatePurchaseOrder,
} from "@shared/schema";
import {
    editablePurchaseOrderStatuses, receivablePurchaseOrderStatuses, purchaseLineTotal, purchaseTotals,
    defaultPurchaseAllocation, otherPurchaseChargeKey, purchaseHeaderCharges, type PurchaseOtherCharge,
    scaledDecimal, formatScaledDecimal, roundPurchaseDecimal, type ActualPurchaseCost, type ActualPurchaseCostInput,
    configuredPurchaseConversion,
} from "@shared/purchaseOrderWorkflow";
import { actualPurchaseLandedCosts, expectedPurchaseLandedCosts } from "@shared/purchaseLandedCosts";
import { canRecordPurchaseOrderPayment, type PurchaseOrderPaymentEntry, type PurchaseOrderPaymentHistory,
    type RecordPurchaseOrderPayment } from "@shared/purchaseOrderPayments";
import type { InventoryRepository } from "./inventory.repo";
import { generatePurchaseOrderPdf } from "../lib/purchaseOrderPdf";
import { buildDocumentAddressBlock, buildDocumentCompanyBranding, resolveCompanyLogoDataUrl } from "../lib/documentCompanyBranding";
import { isInvoiceLogoDataUrl } from "@shared/companyInfoInvoiceBranding";
import { recoverPurchaseOrderIssuance } from "../lib/purchaseOrderLegacyBaseline";
import { formatNormalizedMaterialCost, normalizeMaterialPurchaseUnit } from "@shared/materialVendorCost";
import { normalizeMaterialUnit } from "@shared/materialUnits";
import { eq, and, or, gte, lte, ilike, desc, getTableColumns, inArray, sql } from "drizzle-orm";
import {
    allocateDocumentNumber,
    isDocumentNumberUniqueViolation,
    toDocumentNumberConflictError,
} from "../services/documentNumberingService";

type PurchaseOrderTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
type PurchaseOrderExecutor = typeof db | PurchaseOrderTransaction;

export type PurchaseOrderActor = { userId: string; userName?: string | null; ipAddress?: string; userAgent?: string };
type Payment = typeof purchaseOrderPayments.$inferSelect;
type Payable = Pick<PurchaseOrder,'status'|'actualTotal'|'actualProvisional'>;
function ledger(po: Payable, paid: bigint) {
    const totalPayable = po.actualProvisional || po.status === 'partially_received' || !canRecordPurchaseOrderPayment(po.status) ? null : po.actualTotal;
    const balance = totalPayable === null ? null : scaledDecimal(totalPayable, 2) - paid;
    return {currency:'USD' as const, totalPayable, totalPaid:formatScaledDecimal(paid, 2), balance:balance === null ? null : formatScaledDecimal(balance, 2),
        status:balance === null ? null : balance <= BigInt(0) ? 'paid' as const : paid > BigInt(0) ? 'partially_paid' as const : 'unpaid' as const};
}
function requireMatchingPayment(previous: Payment, data: RecordPurchaseOrderPayment, userId: string) {
    if (previous.recordedByUserId !== userId || previous.amount !== data.amount || previous.method !== data.method
        || previous.paymentDate !== data.paymentDate || previous.reference !== data.reference || previous.notes !== data.notes)
        throw poError('This request already recorded a different payment. Review Payment History.', 409);
}
function requireMatchingVoid(previous: Payment, reason: string, userId: string) {
    if (previous.voidedByUserId !== userId || previous.voidReason !== reason)
        throw poError('This vendor payment is already voided. Review Payment History.', 409);
}
export function previewPurchasePayment(po: Payable & {version:number}, rows: Payment[], userId:string, change:RecordPurchaseOrderPayment | {paymentId:string;reason:string}) {
    const paid = rows.reduce((sum,row)=>row.voidedAt ? sum : sum + scaledDecimal(row.amount,2),BigInt(0));
    let delta = BigInt(0), audit: string | null = null, paymentId: string | null = null;
    if ('paymentId' in change) {
        const row = rows.find(r=>r.id===change.paymentId);
        if (!row) throw poError('Vendor payment not found.',404);
        paymentId = row.id;
        if (row.voidedAt) requireMatchingVoid(row,change.reason,userId);
        else {delta = -scaledDecimal(row.amount,2); audit = 'PAYMENT_VOIDED';}
    } else {
        const row = rows.find(r=>r.requestId===change.requestId);
        if (row) {requireMatchingPayment(row,change,userId); paymentId=row.id;}
        else {
            if (!canRecordPurchaseOrderPayment(po.status)) throw poError('Record payments on an issued purchase order.',409);
            delta = scaledDecimal(change.amount,2); audit = 'PAYMENT_RECORDED';
        }
    }
    return {paymentId, audit, before:{...ledger(po,paid),version:po.version}, after:{...ledger(po,paid+delta),version:po.version}};
}
function poError(message: string, statusCode = 400) {
    return Object.assign(new Error(message), { statusCode });
}

function purchaseOrderPaymentEntry(payment: typeof purchaseOrderPayments.$inferSelect): PurchaseOrderPaymentEntry {
    return {
        id: payment.id, amount: payment.amount, currency: payment.currency, method: payment.method,
        paymentDate: payment.paymentDate, reference: payment.reference, notes: payment.notes,
        recordedBy: payment.recordedByName, createdAt: payment.createdAt.toISOString(),
        voidedAt: payment.voidedAt?.toISOString() ?? null, voidedBy: payment.voidedByName, voidReason: payment.voidReason,
    };
}

type PurchaseOrderRelatedOrderSummary = {
    id: string;
    orderNumber: string | null;
    displayNumber: string | null;
    jobNumber: string | null;
    customerName: string | null;
    status: string | null;
    state: string | null;
    primaryDescription: string | null;
    dueDate: string | Date | null;
    createdAt: string | Date | null;
    poNumber: string | null;
    label: string | null;
};

export class AccountingRepository {
    constructor(private readonly dbInstance: PurchaseOrderExecutor = db) { }

    // Vendor Operations
    async getVendors(organizationId: string, filters?: { search?: string; isActive?: boolean; page?: number; pageSize?: number; lookahead?: boolean }, onlyIds?:string[]): Promise<Vendor[]> {
        const conditions: any[] = [eq(vendors.organizationId, organizationId)];
        if(onlyIds) conditions.push(inArray(vendors.id,onlyIds));
        if (filters?.search) {
            const s = `%${filters.search}%`;
            conditions.push(or(
                ilike(vendors.name, s),
                ilike(vendors.email, s),
                ilike(vendors.phone, s),
                ilike(vendors.salesRepName, s),
                ilike(vendors.salesRepEmail, s),
                ilike(vendors.salesRepPhone, s),
                ilike(vendors.leadTimeText, s),
            ));
        }
        if (typeof filters?.isActive === 'boolean') {
            conditions.push(eq(vendors.isActive, filters.isActive));
        }
        const page = filters?.page && filters.page > 0 ? filters.page : 1;
        const pageSize = filters?.pageSize && filters.pageSize > 0 ? filters.pageSize : 50;
        const offset = (page - 1) * pageSize;
        return await this.dbInstance.select().from(vendors).where(and(...conditions)).orderBy(vendors.name, vendors.id).limit(pageSize + (filters?.lookahead ? 1 : 0)).offset(offset);
    }

    async getVendorById(organizationId: string, id: string): Promise<Vendor | undefined> {
        const [v] = await this.dbInstance.select().from(vendors).where(and(eq(vendors.id, id), eq(vendors.organizationId, organizationId)));
        return v;
    }

    async createVendor(organizationId: string, data: Omit<InsertVendor, 'organizationId'>): Promise<Vendor> {
        const [created] = await this.dbInstance.insert(vendors).values({ ...data, organizationId } as any).returning();
        return created;
    }

    async updateVendor(organizationId: string, id: string, data: Partial<Omit<InsertVendor, 'organizationId'>>): Promise<Vendor> {
        const [updated] = await this.dbInstance.update(vendors).set({ ...data, updatedAt: new Date() } as any).where(and(eq(vendors.id, id), eq(vendors.organizationId, organizationId))).returning();
        if (!updated) throw new Error('Vendor not found');
        return updated;
    }

    async deleteVendor(organizationId: string, id: string): Promise<void> {
        // Soft delete if vendor has purchase orders; hard delete otherwise
        const existingPO = await this.dbInstance.select({ id: purchaseOrders.id }).from(purchaseOrders).where(and(eq(purchaseOrders.vendorId, id), eq(purchaseOrders.organizationId, organizationId))).limit(1);
        if (existingPO.length) {
            await this.dbInstance.update(vendors).set({ isActive: false, updatedAt: new Date() } as any).where(and(eq(vendors.id, id), eq(vendors.organizationId, organizationId)));
        } else {
            await this.dbInstance.delete(vendors).where(and(eq(vendors.id, id), eq(vendors.organizationId, organizationId)));
        }
    }

    // Purchase Order Operations
    private async generateNextPoNumber(organizationId: string, tx?: any): Promise<string> {
        const executor = tx || this.dbInstance;
        const { displayNumber } = await allocateDocumentNumber(organizationId, "purchase_order", executor);
        return displayNumber;
    }

    async getMaxPurchaseOrderNumber(organizationId: string): Promise<number | null> {
        const result = await this.dbInstance.execute(
            sql`SELECT MAX(NULLIF(regexp_replace(po_number, '\\D', '', 'g'), '')::integer) AS max_num FROM purchase_orders WHERE organization_id = ${organizationId}`
        );
        const val = (result as any).rows?.[0]?.max_num;
        return val != null ? Number(val) : null;
    }

    private async getRelatedOrderSummary(organizationId: string, orderId: string, executor: any = this.dbInstance): Promise<PurchaseOrderRelatedOrderSummary | null> {
        const result = await executor.execute(sql`
            SELECT
                o.id,
                o.order_number AS "orderNumber",
                o.display_number AS "displayNumber",
                o.order_number AS "jobNumber",
                c.company_name AS "customerName",
                o.status,
                o.state,
                o.due_date AS "dueDate",
                o.created_at AS "createdAt",
                o.po_number AS "poNumber",
                o.label,
                (
                    SELECT oli.description
                    FROM order_line_items oli
                    WHERE oli.order_id = o.id
                    ORDER BY oli.sort_order ASC, oli.created_at ASC
                    LIMIT 1
                ) AS "primaryDescription"
            FROM orders o
            LEFT JOIN customers c
              ON c.id = o.customer_id
             AND c.organization_id = ${organizationId}
            WHERE o.organization_id = ${organizationId}
              AND o.id = ${orderId}
            LIMIT 1
        `);
        const rows = Array.isArray(result) ? result : ((result as any)?.rows ?? []);
        return rows[0] ?? null;
    }

    async getPurchaseOrderRelatedOrder(organizationId: string, orderId: string): Promise<PurchaseOrderRelatedOrderSummary | null> {
        return this.getRelatedOrderSummary(organizationId, orderId);
    }

    private async assertRelatedOrderIsLinkable(organizationId: string, orderId: string | null | undefined, executor: any = this.dbInstance): Promise<string | null> {
        if (!orderId) return null;
        const relatedOrder = await this.getRelatedOrderSummary(organizationId, orderId, executor);
        if (!relatedOrder) {
            const error = new Error("Related Job / Order was not found for this organization.");
            (error as any).statusCode = 400;
            (error as any).code = "RELATED_ORDER_NOT_FOUND";
            throw error;
        }
        if (/^TEMP[-_]/i.test(String(relatedOrder.orderNumber ?? relatedOrder.displayNumber ?? ""))) {
            const error = new Error("Related Job / Order must be a permanent order.");
            (error as any).statusCode = 400;
            (error as any).code = "RELATED_ORDER_TEMP";
            throw error;
        }
        return relatedOrder.id;
    }

    async searchPurchaseOrderRelatedOrders(organizationId: string, options: { query?: string; limit?: number; recent?: boolean } = {}): Promise<PurchaseOrderRelatedOrderSummary[]> {
        const query = String(options.query ?? "").trim();
        const limit = Math.min(25, Math.max(1, Number(options.limit) || 10));
        const recent = Boolean(options.recent);

        if (!recent && query.length < 2) return [];

        const pattern = `%${query}%`;
        const searchFilter = recent && query.length < 2
            ? sql`o.state <> 'canceled' AND o.status <> 'canceled'`
            : sql`(
                o.order_number ILIKE ${pattern}
                OR o.display_number ILIKE ${pattern}
                OR o.po_number ILIKE ${pattern}
                OR o.label ILIKE ${pattern}
                OR c.company_name ILIKE ${pattern}
                OR EXISTS (
                    SELECT 1
                    FROM order_line_items oli_search
                    WHERE oli_search.order_id = o.id
                      AND oli_search.description ILIKE ${pattern}
                )
            )`;

        const result = await this.dbInstance.execute(sql`
            SELECT
                o.id,
                o.order_number AS "orderNumber",
                o.display_number AS "displayNumber",
                o.order_number AS "jobNumber",
                c.company_name AS "customerName",
                o.status,
                o.state,
                o.due_date AS "dueDate",
                o.created_at AS "createdAt",
                o.po_number AS "poNumber",
                o.label,
                (
                    SELECT oli.description
                    FROM order_line_items oli
                    WHERE oli.order_id = o.id
                    ORDER BY oli.sort_order ASC, oli.created_at ASC
                    LIMIT 1
                ) AS "primaryDescription"
            FROM orders o
            LEFT JOIN customers c
              ON c.id = o.customer_id
             AND c.organization_id = ${organizationId}
            WHERE o.organization_id = ${organizationId}
              AND ${searchFilter}
            ORDER BY o.created_at DESC
            LIMIT ${limit}
        `);
        return Array.isArray(result) ? result as PurchaseOrderRelatedOrderSummary[] : (((result as any)?.rows ?? []) as PurchaseOrderRelatedOrderSummary[]);
    }

    async getPurchaseOrders(organizationId: string, filters?: { vendorId?: string; status?: string; search?: string; startDate?: string; endDate?: string; page?: number; pageSize?: number; lookahead?: boolean }, onlyIds?:string[]) {
        const conditions = [eq(purchaseOrders.organizationId, organizationId)];
        if (onlyIds) conditions.push(inArray(purchaseOrders.id,onlyIds));
        if (filters?.vendorId) conditions.push(eq(purchaseOrders.vendorId, filters.vendorId));
        if (filters?.status) conditions.push(eq(purchaseOrders.status, filters.status));
        if (filters?.search) {
            const s = "%" + filters.search + "%";
            conditions.push(or(ilike(purchaseOrders.poNumber, s), ilike(purchaseOrders.notes, s))!);
        }
        if (filters?.startDate) conditions.push(gte(purchaseOrders.issueDate, new Date(filters.startDate)));
        if (filters?.endDate) conditions.push(lte(purchaseOrders.issueDate, new Date(filters.endDate)));
        const { actualCosts, ...summaryColumns } = getTableColumns(purchaseOrders);
        const query = this.dbInstance.select({
            po: summaryColumns,
            vendor: { id: vendors.id, name: vendors.name },
            relatedOrder: { id: orders.id, orderNumber: orders.orderNumber, displayNumber: orders.displayNumber },
            itemSummary: sql<string | null>`(
                SELECT string_agg(summary.description, ', ') FROM (
                    SELECT description FROM purchase_order_line_items
                    WHERE purchase_order_id = ${purchaseOrders.id}
                    ORDER BY position, created_at, id LIMIT 2
                ) summary
            )`,
        }).from(purchaseOrders)
            .leftJoin(vendors, and(eq(vendors.id, purchaseOrders.vendorId), eq(vendors.organizationId, organizationId)))
            .leftJoin(orders, and(eq(orders.id, purchaseOrders.relatedOrderId), eq(orders.organizationId, organizationId)))
            .where(and(...conditions)).orderBy(desc(purchaseOrders.createdAt), desc(purchaseOrders.id)).$dynamic();
        const rows = filters?.pageSize ? await query.limit(filters.pageSize + (filters.lookahead ? 1 : 0)).offset((Math.max(1, filters.page ?? 1) - 1) * filters.pageSize) : await query;
        return rows.map(({ po, ...details }) => ({ ...po, ...details }));
    }

    private poScope(organizationId: string, id: string) {
        return and(eq(purchaseOrders.id, id), eq(purchaseOrders.organizationId, organizationId));
    }

    private async lockPurchaseOrder(tx: PurchaseOrderTransaction, organizationId: string, id: string, expectedVersion?: number) {
        const [po] = await tx.select().from(purchaseOrders).where(this.poScope(organizationId, id)).for('update');
        if (!po) throw poError('Purchase order not found.', 404);
        if (expectedVersion !== undefined && po.version !== expectedVersion) {
            throw poError('This purchase order changed. Reload the saved version before retrying; keep a copy of your edits.', 409);
        }
        return po;
    }

    private readLines(executor: PurchaseOrderExecutor, id: string) {
        return executor.select().from(purchaseOrderLineItems)
            .where(eq(purchaseOrderLineItems.purchaseOrderId, id))
            .orderBy(purchaseOrderLineItems.position, purchaseOrderLineItems.createdAt, purchaseOrderLineItems.id);
    }

    private readPurchaseOrderActivity(executor: PurchaseOrderExecutor, organizationId: string, id: string, action?: string) {
        return executor.select().from(auditLogs).where(and(eq(auditLogs.organizationId, organizationId),
            eq(auditLogs.entityType, 'purchase_order'), eq(auditLogs.entityId, id), action ? eq(auditLogs.actionType, action) : undefined))
            .orderBy(desc(auditLogs.createdAt), desc(auditLogs.id));
    }

    async getPurchaseReceiptDate(organizationId: string, id: string, receiptEventId: string, executor: PurchaseOrderExecutor = this.dbInstance) {
        const activity = await this.readPurchaseOrderActivity(executor, organizationId, id);
        const receipt = activity.find(event => event.id === receiptEventId && event.actionType === 'RECEIVE');
        const original = receipt?.newValues && typeof receipt.newValues === 'object' && 'receivedDate' in receipt.newValues
            ? receipt.newValues.receivedDate : undefined;
        if (typeof original !== 'string' || Number.isNaN(new Date(original).getTime())) throw poError('Receipt was not found on this purchase order.', 404);
        const correction = activity.filter(event => event.actionType === 'RECEIPT_DATE_CORRECT' && event.newValues
            && typeof event.newValues === 'object' && 'receiptEventId' in event.newValues && event.newValues.receiptEventId === receiptEventId)
            .sort((a,b) => Number((b.newValues as Record<string,unknown>).poVersion ?? 0)-Number((a.newValues as Record<string,unknown>).poVersion ?? 0))[0];
        const corrected = correction?.newValues && typeof correction.newValues === 'object' && 'receivedDate' in correction.newValues
            ? correction.newValues.receivedDate : undefined;
        return {receiptEventId,receivedDate:typeof corrected === 'string' ? corrected : original};
    }

    async correctPurchaseReceiptDate(organizationId: string, id: string, receiptEventId: string, receivedDate: Date,
        expectedVersion: number, actor: PurchaseOrderActor) {
        return this.dbInstance.transaction(async tx => {
            const po = await this.lockPurchaseOrder(tx, organizationId, id, expectedVersion);
            const current = await this.getPurchaseReceiptDate(organizationId, id, receiptEventId, tx);
            const previous = new Date(current.receivedDate);
            if (previous.getTime() === receivedDate.getTime()) return this.hydratePurchaseOrder(tx, po);
            const [updated] = await tx.update(purchaseOrders).set({
                version:po.version+1,updatedAt:new Date(),
                ...(po.receivedDate?.getTime() === previous.getTime() ? {receivedDate} : {}),
            }).where(this.poScope(organizationId,id)).returning();
            await this.auditPurchaseOrder(tx,updated,actor,'RECEIPT_DATE_CORRECT','Corrected effective receipt date',
                {receiptEventId,receivedDate:current.receivedDate},{receiptEventId,receivedDate:receivedDate.toISOString(),poVersion:updated.version});
            return this.hydratePurchaseOrder(tx,updated);
        });
    }

    private async hydratePurchaseOrder(executor: PurchaseOrderExecutor, po: PurchaseOrder, lines?: PurchaseOrderLineItem[]) {
        const [vendor] = await executor.select().from(vendors).where(and(eq(vendors.id, po.vendorId), eq(vendors.organizationId, po.organizationId)));
        const relatedOrder = po.relatedOrderId ? await this.getRelatedOrderSummary(po.organizationId, po.relatedOrderId, executor) : null;
        const lineItems = lines ?? await this.readLines(executor, po.id);
        return { ...po, vendor: vendor ?? null, relatedOrder, lineItems,
            expectedLandedCosts: expectedPurchaseLandedCosts(po, lineItems),
            actualLandedCosts: actualPurchaseLandedCosts(po, lineItems),
        };
    }

    async getPurchaseOrderWithLines(organizationId: string, id: string) {
        return this.dbInstance.transaction(async tx => {
            const [po] = await tx.select().from(purchaseOrders).where(this.poScope(organizationId, id)).for('share');
            if (!po) return undefined;
            const hydrated = await this.hydratePurchaseOrder(tx, po);
            const revisions = await tx.select({
                revision: purchaseOrderRevisions.revision,
                source: purchaseOrderRevisions.source,
                reason: purchaseOrderRevisions.reason,
                actorId: purchaseOrderRevisions.actorId,
                createdAt: purchaseOrderRevisions.createdAt,
                snapshot: purchaseOrderRevisions.snapshot,
            }).from(purchaseOrderRevisions).where(eq(purchaseOrderRevisions.purchaseOrderId, id)).orderBy(purchaseOrderRevisions.revision);
            const timeline = await this.readPurchaseOrderActivity(tx, organizationId, id);
            const correctedDates = new Map<string,{date:string;version:number}>();
            for (const event of timeline) {
                if (event.actionType !== 'RECEIPT_DATE_CORRECT' || !event.newValues || typeof event.newValues !== 'object') continue;
                const values = event.newValues as Record<string,unknown>;
                if (typeof values.receiptEventId === 'string' && typeof values.receivedDate === 'string') {
                    const version=typeof values.poVersion === 'number' ? values.poVersion : 0;
                    if (version > (correctedDates.get(values.receiptEventId)?.version ?? -1)) correctedDates.set(values.receiptEventId,{date:values.receivedDate,version});
                }
            }
            const legacy = !revisions.length ? recoverPurchaseOrderIssuance(timeline, organizationId, id) : null;
            const originalSnapshot = revisions[0]?.source === 'issued' ? revisions[0].snapshot : legacy?.snapshot;
            return {
                ...hydrated,
                originalTotal: hydrated.originalTotal ?? legacy?.snapshot.grandTotal ?? null,
                originalLines: originalSnapshot?.lines ?? null,
                originalCharges: originalSnapshot ? {
                    shippingTotal: originalSnapshot.shippingTotal, taxTotal: originalSnapshot.taxTotal, expectedTaxProvisional: originalSnapshot.expectedTaxProvisional, otherCharges: originalSnapshot.otherCharges ?? [],
                } : null,
                revisions: revisions.map(({ snapshot, ...revision }) => ({ ...revision, total: snapshot.grandTotal })),
                timeline: timeline.map(({ ipAddress, userAgent, organizationId, ...event }) => ({...event,
                    ...(event.actionType === 'RECEIVE' ? {effectiveReceivedDate:correctedDates.get(event.id)?.date
                        ?? (event.newValues && typeof event.newValues === 'object' && 'receivedDate' in event.newValues ? event.newValues.receivedDate : null)} : {}),
                })),
            };
        });
    }

    private async auditPurchaseOrder(
        executor: PurchaseOrderExecutor, po: Pick<PurchaseOrder,'organizationId'|'id'|'poNumber'>, actor: PurchaseOrderActor,
        actionType: string, description: string, oldValues: unknown = null, newValues: unknown = null,
    ) {
        await executor.insert(auditLogs).values({
            organizationId: po.organizationId, entityType: 'purchase_order', entityId: po.id, entityName: po.poNumber,
            userId: actor.userId, userName: actor.userName, ipAddress: actor.ipAddress, userAgent: actor.userAgent,
            actionType, description, oldValues, newValues,
        });
    }

    private async requireVendor(tx: PurchaseOrderTransaction, organizationId: string, vendorId: string) {
        // Take the FK lock before allocating a number, in the same order as
        // the reviewed-document path which first checks for candidate POs.
        const [vendor] = await tx.select().from(vendors).where(and(eq(vendors.id, vendorId), eq(vendors.organizationId, organizationId))).for('key share');
        if (!vendor) throw poError('Select a vendor from this organization.');
        return vendor;
    }

    private async prepareLine(tx: PurchaseOrderExecutor, organizationId: string, input: InsertPurchaseOrder['lineItems'][number], position: number, prior?: PurchaseOrderLineItem) {
        const materialId = input.materialId ?? null;
        let conversion = '1.000000';
        let purchaseUnit = prior?.materialId === materialId ? prior?.purchaseUnit ?? null : null;
        if (prior && (prior.materialId ?? null) === materialId) {
            conversion = prior.inventoryUnitsPerPurchaseUnit;
        }
        if (materialId && (!prior || materialId !== prior.materialId || !purchaseUnit || scaledDecimal(input.quantityOrdered, 2) !== scaledDecimal(prior.quantityOrdered, 2))) {
            const [material] = await tx.select().from(materials).where(and(eq(materials.id, materialId), eq(materials.organizationId, organizationId)));
            if (!material) throw poError('A selected material was not found in this organization.');
            if (!prior || materialId !== prior.materialId) {
                const purchaseUnit = normalizeMaterialPurchaseUnit(material.vendorCostUnit);
                const inventoryUnit = normalizeMaterialUnit(material.inventoryUnit);
                // Equal, named units establish a 1:1 conversion even on legacy
                // Materials without a stored multiplier. Different or missing
                // units still require an explicit purchasing conversion.
                const configured = configuredPurchaseConversion(material.inventoryUnitsPerPurchaseUnit)
                    ?? (material.inventoryUnitsPerPurchaseUnit === null && purchaseUnit && inventoryUnit && purchaseUnit === inventoryUnit ? '1.000000' : null);
                if (configured === null) throw poError(material.name + ' needs a positive inventory-units-per-purchase-unit conversion. Set it in the Material editor before saving this line.');
                conversion = configured;
            }
            purchaseUnit ??= normalizeMaterialPurchaseUnit(material.vendorCostUnit);
            const minimum = material.minimumPurchaseQuantity ?? '1';
            if ((!prior || prior.materialId !== materialId || scaledDecimal(input.quantityOrdered, 2) !== scaledDecimal(prior.quantityOrdered, 2)) &&
                scaledDecimal(input.quantityOrdered, 6) < scaledDecimal(minimum, 6)) throw poError(material.name + ' requires a minimum purchase quantity of ' + minimum + '.');
        }
        if (scaledDecimal(conversion, 6) <= BigInt(0)) throw poError('Material has an invalid purchase-unit conversion.');
        if (prior && scaledDecimal(prior.quantityReceived, 2) > BigInt(0) &&
            (prior.materialId !== materialId || scaledDecimal(input.quantityOrdered, 2) < scaledDecimal(prior.quantityReceived, 2))) {
            throw poError('A received line must keep its material and at least its received quantity.');
        }
        const lineTotal = purchaseLineTotal(input.quantityOrdered, input.unitCost);
        if (scaledDecimal(lineTotal, 4) > BigInt('9999999999')) throw poError('Line total exceeds the purchase order limit.');
        const manualLandedAmount = materialId
            ? input.manualLandedAmount ?? (prior?.materialId === materialId ? prior.manualLandedAmount : '0') : '0';
        if (!materialId && input.manualLandedAmount && scaledDecimal(input.manualLandedAmount, 2) > BigInt(0)) {
            throw poError('Only material lines can receive landed-cost allocations.');
        }
        return {
            materialId, description: input.description, vendorSku: input.vendorSku ?? null,
            quantityOrdered: input.quantityOrdered, unitCost: input.unitCost, lineTotal,
            inventoryUnitsPerPurchaseUnit: conversion, purchaseUnit,
            manualLandedAmount: formatScaledDecimal(scaledDecimal(manualLandedAmount, 2), 2),
            position, notes: input.notes ?? null,
        };
    }

    private checkedTotals(lines: Parameters<typeof expectedPurchaseLandedCosts>[1], charges: Pick<PurchaseOrder, 'taxTotal' | 'shippingTotal' | 'otherCharges' | 'landedCostAllocation'>) {
        const totals = purchaseTotals(lines, charges.taxTotal, charges.shippingTotal, charges.otherCharges);
        if (scaledDecimal(totals.grandTotal, 2) > BigInt('9999999999')) throw poError('Purchase order total exceeds the supported limit.');
        const allocation = expectedPurchaseLandedCosts(charges, lines);
        if (allocation.error) throw poError(allocation.error);
        return totals;
    }

    private prepareOtherCharges(charges: NonNullable<InsertPurchaseOrder['otherCharges']>): PurchaseOtherCharge[] {
        return charges.map(charge => ({
            ...charge, id: charge.id ?? randomUUID(), amount: formatScaledDecimal(scaledDecimal(charge.amount, 2), 2),
        }));
    }

    async createPurchaseOrder(organizationId: string, data: InsertPurchaseOrder & { createdByUserId: string }, actor: PurchaseOrderActor = { userId: data.createdByUserId }) {
        try {
            return await this.dbInstance.transaction(async (tx) => this.createPurchaseOrderInTransaction(tx, organizationId, data, actor));
        } catch (error) {
            if (isDocumentNumberUniqueViolation(error)) throw toDocumentNumberConflictError(error);
            throw error;
        }
    }

    async prepareDraftValues(tx: PurchaseOrderExecutor, organizationId: string, data: InsertPurchaseOrder & { createdByUserId: string; expectedTaxProvisional?: boolean }, vendor:Pick<Vendor,'paymentTerms'>) {
        const relatedOrderId = await this.assertRelatedOrderIsLinkable(organizationId, data.relatedOrderId, tx);
        const lineValues = [];
        for (let position = 0; position < data.lineItems.length; position++) {
            const input = data.lineItems[position];
            if (input.id) throw poError('New purchase order lines cannot use an existing line ID.');
            lineValues.push(await this.prepareLine(tx, organizationId, input, position));
        }
        const charges = {
            shippingTotal: data.shippingTotal ?? '0', taxTotal: data.taxTotal ?? '0',
            expectedTaxProvisional: data.expectedTaxProvisional ?? false,
            otherCharges: this.prepareOtherCharges(data.otherCharges ?? []),
            landedCostAllocation: data.landedCostAllocation ?? defaultPurchaseAllocation,
        };
        const header = {
            organizationId, relatedOrderId, vendorId: data.vendorId, issueDate: data.issueDate,
            expectedDate: data.expectedDate, notes: data.notes, createdByUserId: data.createdByUserId,
            paymentTerms: data.paymentTerms === undefined ? vendor.paymentTerms : data.paymentTerms,
            paymentMethod: data.paymentMethod, paymentInstructions: data.paymentInstructions,
            ...charges, ...this.checkedTotals(lineValues, charges),
        };
        return {header,lineValues,charges};
    }

    async createPurchaseOrderInTransaction(tx: PurchaseOrderTransaction, organizationId: string, data: InsertPurchaseOrder & { createdByUserId: string; expectedTaxProvisional?: boolean }, actor: PurchaseOrderActor) {
        const vendor = await this.requireVendor(tx, organizationId, data.vendorId);
        const {header,lineValues,charges}=await this.prepareDraftValues(tx,organizationId,data,vendor);
        const poNumber = await this.generateNextPoNumber(organizationId, tx);
        const [created] = await tx.insert(purchaseOrders).values({...header,poNumber}).returning();
        const lines = await tx.insert(purchaseOrderLineItems).values(lineValues.map(line => ({ ...line, purchaseOrderId: created.id }))).returning();
        await this.auditPurchaseOrder(tx, created, actor, 'CREATE', 'Created purchase order', null, { ...charges, lineCount: lines.length, total: created.grandTotal });
        return this.hydratePurchaseOrder(tx, created, lines);
    }

    private async buildPurchaseOrderSnapshot(tx: PurchaseOrderTransaction, po: PurchaseOrder, lines: PurchaseOrderLineItem[]): Promise<PurchaseOrderSnapshot> {
        const { vendor, relatedOrder } = await this.hydratePurchaseOrder(tx, po, lines);
        const [settings] = await tx.select({
            companyName: companySettings.companyName, companyDisplayName: companySettings.companyDisplayName,
            legalCompanyName: companySettings.legalCompanyName, address: companySettings.address, physicalAddress: companySettings.physicalAddress,
            phone: companySettings.phone, email: companySettings.email, website: companySettings.website,
            invoiceLogoAssetId: companySettings.invoiceLogoAssetId, invoiceLogoUrl: companySettings.invoiceLogoUrl, logoUrl: companySettings.logoUrl,
        }).from(companySettings).where(eq(companySettings.organizationId, po.organizationId));
        const branding = buildDocumentCompanyBranding(settings ?? null);
        const address = buildDocumentAddressBlock({ ...settings?.physicalAddress, legacy: settings?.address, includeCountry: true });
        return {
            poNumber: po.poNumber, issueDate: po.issueDate.toISOString(), expectedDate: po.expectedDate?.toISOString() ?? null,
            vendor: vendor ? { name: vendor.name, email: vendor.email, phone: vendor.phone } : null,
            orderNumber: relatedOrder?.displayNumber ?? relatedOrder?.orderNumber ?? null,
            shipTo: [settings?.companyName, address].filter(Boolean).join(' - ') || null,
            company: settings ? {
                name: branding.companyDisplayName, address, phone: branding.phone, email: branding.email, website: branding.website,
                logoAssetId: branding.invoiceLogoAssetId || null,
                inlineLogo: isInvoiceLogoDataUrl(branding.invoiceLogoUrl) ? branding.invoiceLogoUrl : null,
            } : undefined,
            subtotal: po.subtotal, taxTotal: po.taxTotal, shippingTotal: po.shippingTotal, grandTotal: po.grandTotal,
            expectedTaxProvisional: po.expectedTaxProvisional,
            otherCharges: po.otherCharges, landedCostAllocation: po.landedCostAllocation,
            expectedLandedCosts: expectedPurchaseLandedCosts(po, lines),
            paymentTerms: po.paymentTerms, paymentMethod: po.paymentMethod, paymentInstructions: po.paymentInstructions, notes: po.notes,
            lines: lines.map(({ id, description, vendorSku, quantityOrdered, unitCost, lineTotal }) =>
                ({ id, description, vendorSku, quantityOrdered, unitCost, lineTotal })),
        };
    }

    private async saveSnapshot(
        tx: PurchaseOrderTransaction, po: PurchaseOrder, lines: PurchaseOrderLineItem[], revision: number,
        source: 'issued' | 'revision' | 'legacy_capture', actor: PurchaseOrderActor, reason?: string,
    ) {
        const snapshot = await this.buildPurchaseOrderSnapshot(tx, po, lines);
        await this.archiveSnapshot(tx, po, actor, snapshot, revision, source, reason);
    }

    private async renderSnapshotPdf(
        organizationId: string, snapshot: PurchaseOrderSnapshot, revision: number | null, at: Date,
        draftLineNotes?: ReadonlyMap<string, string | null>,
    ) {
        const company = snapshot.company;
        const logoDataUrl = company && (company.logoAssetId || company.inlineLogo)
            ? await resolveCompanyLogoDataUrl({ organizationId, invoiceLogoAssetId: company.logoAssetId, logoUrl: company.inlineLogo })
            : null;
        return generatePurchaseOrderPdf(snapshot, revision, at, { draftLineNotes, logoDataUrl });
    }

    private async archiveSnapshot(
        tx: PurchaseOrderTransaction, po: PurchaseOrder, actor: PurchaseOrderActor, snapshot: PurchaseOrderSnapshot, revision: number,
        source: 'issued' | 'revision' | 'legacy_capture', reason?: string, originalEvent?: { userId: string | null; createdAt: Date },
    ) {
        const createdAt = originalEvent?.createdAt ?? new Date();
        const pdfBytes = await this.renderSnapshotPdf(po.organizationId, snapshot, revision, createdAt);
        await tx.insert(purchaseOrderRevisions).values({ purchaseOrderId: po.id, revision, source, reason, snapshot, pdfBytes,
            actorId: originalEvent ? originalEvent.userId : actor.userId, createdAt });
        await this.auditPurchaseOrder(tx, po, actor, 'PDF_GENERATED', 'Generated the PDF for revision ' + revision, null, { revision, source });
    }

    private async archiveLegacyOriginal(tx: PurchaseOrderTransaction, po: PurchaseOrder, actor: PurchaseOrderActor) {
        const audit = await this.readPurchaseOrderActivity(tx, po.organizationId, po.id, 'ISSUE');
        const original = recoverPurchaseOrderIssuance(audit, po.organizationId, po.id);
        if (!original) return null;
        await this.archiveSnapshot(tx, po, actor, original.snapshot, 0, 'issued', 'Reconstructed from the recorded issuance.', original.event);
        return original.snapshot.grandTotal;
    }

    async updatePurchaseOrder(organizationId: string, id: string, data: UpdatePurchaseOrder, actor: PurchaseOrderActor) {
        return this.dbInstance.transaction(async tx => {
            const po = await this.lockPurchaseOrder(tx, organizationId, id, data.expectedVersion);
            const existing = await this.readLines(tx, id);
            const { status, expectedVersion, revisionReason, lineItems, relatedOrderId, ...input } = data;
            if (status) {
                if (lineItems || relatedOrderId !== undefined || Object.keys(input).length) throw poError('Save changes before changing the purchase order status.');
                const canClose = status === 'closed' && po.status === 'received';
                const canCancel = status === 'cancelled' && ['draft', 'issued', 'sent'].includes(po.status)
                    && existing.every(line => scaledDecimal(line.quantityReceived, 2) === BigInt(0));
                if (!canClose && !canCancel) throw poError('The current purchase order status does not allow this transition.', 409);
                const [updated] = await tx.update(purchaseOrders).set({ status, version: po.version + 1, updatedAt: new Date() })
                    .where(this.poScope(organizationId, id)).returning();
                await this.auditPurchaseOrder(tx, updated, actor, status === 'closed' ? 'CLOSE' : 'CANCEL',
                    status === 'closed' ? 'Closed purchase order' : 'Cancelled purchase order', { status: po.status }, { status, reason: revisionReason });
                return this.hydratePurchaseOrder(tx, updated, existing);
            }
            if (!editablePurchaseOrderStatuses.includes(po.status)) {
                if (!['received','closed'].includes(po.status) || Object.keys(input).length !== 1 || !input.issueDate || lineItems || relatedOrderId !== undefined)
                    throw poError('This purchase order cannot be edited in its current status.', 409);
                const [updated] = await tx.update(purchaseOrders).set({issueDate:input.issueDate,version:po.version+1,updatedAt:new Date()})
                    .where(this.poScope(organizationId,id)).returning();
                await this.auditPurchaseOrder(tx,updated,actor,'PO_DATE_CORRECT','Changed effective PO date',
                    {issueDate:po.issueDate.toISOString()},{issueDate:updated.issueDate.toISOString()});
                return this.hydratePurchaseOrder(tx,updated,existing);
            }
            const isRevision = po.status !== 'draft';
            if (isRevision && !revisionReason) throw poError('Enter a reason for revising this issued purchase order.');
            if (input.vendorId && input.vendorId !== po.vendorId) {
                if (existing.some(line => scaledDecimal(line.quantityReceived, 2) > BigInt(0))) throw poError('The vendor cannot change after receipt.');
                const [payment] = await tx.select({ id: purchaseOrderPayments.id }).from(purchaseOrderPayments).where(and(
                    eq(purchaseOrderPayments.organizationId, organizationId), eq(purchaseOrderPayments.purchaseOrderId, id),
                )).limit(1);
                if (payment) throw poError('The vendor cannot change after vendor payment history has been recorded.', 409);
                await this.requireVendor(tx, organizationId, input.vendorId);
            }
            const charges = {
                shippingTotal: input.shippingTotal ?? po.shippingTotal,
                taxTotal: input.taxTotal ?? po.taxTotal,
                expectedTaxProvisional: po.expectedTaxProvisional && scaledDecimal(input.taxTotal ?? po.taxTotal, 2) === BigInt(0),
                otherCharges: input.otherCharges ? this.prepareOtherCharges(input.otherCharges) : po.otherCharges,
                landedCostAllocation: input.landedCostAllocation ?? po.landedCostAllocation,
            };
            const remainingChargeIds = new Set(charges.otherCharges.map(charge => charge.id));
            if (po.otherCharges.some(charge => po.actualCosts[otherPurchaseChargeKey(charge.id)] && !remainingChargeIds.has(charge.id))) {
                throw poError('A charge with recorded actual cost cannot be removed. Set its expected amount to zero if needed.');
            }
            const headerUpdates = { ...input, ...charges, relatedOrderId: po.relatedOrderId };
            if (relatedOrderId !== undefined && relatedOrderId !== po.relatedOrderId) {
                headerUpdates.relatedOrderId = await this.assertRelatedOrderIsLinkable(organizationId, relatedOrderId, tx);
            }
            let originalTotal = po.originalTotal;
            if (isRevision && po.revision === null) {
                originalTotal = await this.archiveLegacyOriginal(tx, po, actor);
                if (originalTotal === null) await this.saveSnapshot(tx, po, existing, 0, 'legacy_capture', actor);
            }
            if (lineItems) {
                const incomingIds = new Set<string>();
                for (const item of lineItems) {
                    if (!item.id) continue;
                    if (incomingIds.has(item.id) || !existing.some(line => line.id === item.id)) throw poError('An edited line is duplicated or no longer belongs to this purchase order.', 409);
                    incomingIds.add(item.id);
                }
                for (const line of existing) {
                    if (incomingIds.has(line.id)) continue;
                    if (scaledDecimal(line.quantityReceived, 2) > BigInt(0) || po.actualCosts[line.id]) throw poError('A line with receipts or actual costs cannot be removed.');
                    await tx.delete(purchaseOrderLineItems).where(and(eq(purchaseOrderLineItems.id, line.id), eq(purchaseOrderLineItems.purchaseOrderId, id)));
                    await this.auditPurchaseOrder(tx, po, actor, 'LINE_REMOVE', 'Removed ' + line.description, line);
                }
                for (let position = 0; position < lineItems.length; position++) {
                    const item = lineItems[position];
                    const prior = existing.find(line => line.id === item.id);
                    const values = await this.prepareLine(tx, organizationId, item, position, prior);
                    if (prior) {
                        const normalized = { ...values, quantityOrdered: formatScaledDecimal(scaledDecimal(values.quantityOrdered, 2), 2),
                            unitCost: formatScaledDecimal(scaledDecimal(values.unitCost, 4), 4),
                            inventoryUnitsPerPurchaseUnit: formatScaledDecimal(scaledDecimal(values.inventoryUnitsPerPurchaseUnit, 6), 6) };
                        if (Object.entries(normalized).every(([key, value]) => prior[key as keyof PurchaseOrderLineItem] === value)) continue;
                        if (po.actualCosts[prior.id] && prior.materialId !== values.materialId) throw poError('A line with actual costs cannot change its material.');
                        await tx.update(purchaseOrderLineItems).set({ ...values, updatedAt: new Date() }).where(and(eq(purchaseOrderLineItems.id, prior.id), eq(purchaseOrderLineItems.purchaseOrderId, id)));
                        await this.auditPurchaseOrder(tx, po, actor, 'LINE_EDIT', 'Edited ' + values.description, prior, { id: prior.id, ...normalized });
                    } else {
                        const [added] = await tx.insert(purchaseOrderLineItems).values({ ...values, purchaseOrderId: id }).returning();
                        await this.auditPurchaseOrder(tx, po, actor, 'LINE_ADD', 'Added ' + added.description, null, added);
                    }
                }
            }
            const lines = lineItems ? await this.readLines(tx, id) : existing;
            const revision = isRevision ? (po.revision ?? 0) + 1 : null;
            const totals = this.checkedTotals(lines, charges);
            const nextStatus = po.status === 'partially_received' && lines.every(line =>
                scaledDecimal(line.quantityOrdered, 2) === scaledDecimal(line.quantityReceived, 2)) ? 'received' : po.status;
            const [updated] = await tx.update(purchaseOrders).set({
                ...headerUpdates, ...totals, ...this.summarizeActualCosts({ ...po, ...charges }, lines),
                status: nextStatus,
                originalTotal, revision, version: po.version + 1, updatedAt: new Date(),
            }).where(this.poScope(organizationId, id)).returning();
            if (revision !== null) await this.saveSnapshot(tx, updated, lines, revision, 'revision', actor, revisionReason);
            if (po.expectedDate?.getTime() !== updated.expectedDate?.getTime()) {
                await this.auditPurchaseOrder(tx, updated, actor, 'EXPECTED_DELIVERY', 'Changed expected delivery', po.expectedDate, updated.expectedDate);
            }
            if (po.issueDate.getTime() !== updated.issueDate.getTime()) {
                await this.auditPurchaseOrder(tx, updated, actor, 'PO_DATE_CORRECT', 'Changed effective PO date',
                    {issueDate:po.issueDate.toISOString()},{issueDate:updated.issueDate.toISOString()});
            }
            await this.auditPurchaseOrder(tx, updated, actor, isRevision ? 'REVISE' : 'DRAFT_SAVE',
                isRevision ? 'Saved revision ' + revision : 'Saved draft',
                { total: po.grandTotal, status: po.status, shippingTotal: po.shippingTotal, taxTotal: po.taxTotal,
                    otherCharges: po.otherCharges, landedCostAllocation: po.landedCostAllocation },
                { total: updated.grandTotal, revision, reason: revisionReason, status: updated.status, ...charges });
            return this.hydratePurchaseOrder(tx, updated, lines);
        });
    }

    async deletePurchaseOrder(organizationId: string, id: string, actor: PurchaseOrderActor) {
        await this.dbInstance.transaction(async tx => {
            const po = await this.lockPurchaseOrder(tx, organizationId, id);
            if (po.status !== 'draft') throw poError('Only draft purchase orders can be deleted.');
            const lines = await this.readLines(tx, id);
            if (lines.some(line => scaledDecimal(line.quantityReceived, 2) > BigInt(0))) throw poError('Cannot delete a purchase order with receipts.');
            await tx.delete(purchaseOrders).where(this.poScope(organizationId, id));
            await this.auditPurchaseOrder(tx, po, actor, 'DELETE', 'Deleted draft purchase order', { ...po, lineItems: lines });
        });
    }

    async sendPurchaseOrder(organizationId: string, id: string, expectedVersion: number, actor: PurchaseOrderActor) {
        return this.dbInstance.transaction(async tx => {
            const po = await this.lockPurchaseOrder(tx, organizationId, id, expectedVersion);
            if (po.status !== 'draft') throw poError('Only draft purchase orders can be issued.', 409);
            await this.requireVendor(tx, organizationId, po.vendorId);
            const lines = await this.readLines(tx, id);
            if (!lines.length) throw poError('Add at least one line before issuing.');
            const [issued] = await tx.update(purchaseOrders).set({
                status: 'issued', revision: 0, originalTotal: po.grandTotal, version: po.version + 1, updatedAt: new Date(),
            }).where(this.poScope(organizationId, id)).returning();
            await this.saveSnapshot(tx, issued, lines, 0, 'issued', actor);
            await this.auditPurchaseOrder(tx, issued, actor, 'ISSUE', 'Issued purchase order', { status: po.status }, { revision: 0, total: issued.grandTotal });
            return issued;
        });
    }

    async archiveCurrentPurchaseOrder(organizationId: string, id: string, expectedVersion: number, actor: PurchaseOrderActor) {
        return this.dbInstance.transaction(async tx => {
            const po = await this.lockPurchaseOrder(tx, organizationId, id, expectedVersion);
            if (po.revision !== null || !['issued', 'sent', 'partially_received', 'received', 'closed'].includes(po.status)) {
                throw poError('This purchase order is not an issued agreement awaiting its first PDF.', 409);
            }
            await this.requireVendor(tx, organizationId, po.vendorId);
            const lines = await this.readLines(tx, id);
            if (!lines.length) throw poError('There are no saved lines to include in the purchase order PDF.');
            const originalTotal = await this.archiveLegacyOriginal(tx, po, actor);
            const revision = originalTotal === null ? 0 : 1;
            await this.saveSnapshot(tx, po, lines, revision, 'legacy_capture', actor, 'Captured the current saved agreement.');
            const [updated] = await tx.update(purchaseOrders).set({
                revision, originalTotal, version: po.version + 1, updatedAt: new Date(),
            }).where(this.poScope(organizationId, id)).returning();
            await this.auditPurchaseOrder(tx, updated, actor, 'ARCHIVE_AGREEMENT', 'Archived the current saved agreement', null, { revision });
            return updated;
        });
    }

    async getPurchaseOrderPayments(organizationId: string, id: string): Promise<PurchaseOrderPaymentHistory> {
        // One statement keeps the payable amount and payment history on the same read snapshot.
        const rows = await this.dbInstance.select({
            actualTotal: purchaseOrders.actualTotal, actualProvisional: purchaseOrders.actualProvisional,
            status: purchaseOrders.status, payment: getTableColumns(purchaseOrderPayments),
        }).from(purchaseOrders).leftJoin(purchaseOrderPayments, and(
            eq(purchaseOrderPayments.organizationId, purchaseOrders.organizationId),
            eq(purchaseOrderPayments.purchaseOrderId, purchaseOrders.id),
        )).where(this.poScope(organizationId, id))
            .orderBy(desc(purchaseOrderPayments.paymentDate), desc(purchaseOrderPayments.createdAt), desc(purchaseOrderPayments.id));
        const po = rows[0];
        if (!po) throw poError('Purchase order not found.', 404);
        const entries = rows.flatMap(row => row.payment ? [purchaseOrderPaymentEntry(row.payment)] : []);
        const paid = entries.reduce((sum, row) => row.voidedAt ? sum : sum + scaledDecimal(row.amount, 2), BigInt(0));
        return {...ledger(po,paid),entries};
    }

    async recordPurchaseOrderPayment(organizationId: string, id: string, data: RecordPurchaseOrderPayment, actor: PurchaseOrderActor) {
        return this.dbInstance.transaction(async tx => {
            // Use the same lock as PO edits so vendor ownership and eligibility cannot change mid-recording.
            const po = await this.lockPurchaseOrder(tx, organizationId, id);
            const scope = and(eq(purchaseOrderPayments.organizationId, organizationId), eq(purchaseOrderPayments.purchaseOrderId, id));
            const [previous] = await tx.select().from(purchaseOrderPayments).where(and(scope, eq(purchaseOrderPayments.requestId, data.requestId)));
            if (previous) {
                requireMatchingPayment(previous,data,actor.userId);
                return purchaseOrderPaymentEntry(previous);
            }
            if (!canRecordPurchaseOrderPayment(po.status)) throw poError('Record payments on an issued purchase order.', 409);
            const [record] = await tx.insert(purchaseOrderPayments).values({
                ...data, organizationId, purchaseOrderId: id, vendorId: po.vendorId,
                recordedByUserId: actor.userId, recordedByName: actor.userName,
            }).returning();
            const entry = purchaseOrderPaymentEntry(record);
            await this.auditPurchaseOrder(tx, po, actor, 'PAYMENT_RECORDED', 'Recorded a vendor payment', null,
                { paymentId: entry.id, amount: entry.amount, currency: entry.currency, method: entry.method, paymentDate: entry.paymentDate });
            return entry;
        });
    }

    async voidPurchaseOrderPayment(organizationId: string, id: string, paymentId: string, reason: string, actor: PurchaseOrderActor) {
        return this.dbInstance.transaction(async tx => {
            const po = await this.lockPurchaseOrder(tx, organizationId, id);
            const scope = and(eq(purchaseOrderPayments.organizationId, organizationId), eq(purchaseOrderPayments.purchaseOrderId, id),
                eq(purchaseOrderPayments.id, paymentId));
            const [record] = await tx.select().from(purchaseOrderPayments).where(scope);
            if (!record) throw poError('Vendor payment not found.', 404);
            if (record.voidedAt) {
                requireMatchingVoid(record,reason,actor.userId);
                return purchaseOrderPaymentEntry(record);
            }
            const [corrected] = await tx.update(purchaseOrderPayments).set({
                voidedAt: new Date(), voidedByUserId: actor.userId, voidedByName: actor.userName, voidReason: reason,
            }).where(scope).returning();
            const entry = purchaseOrderPaymentEntry(corrected);
            await this.auditPurchaseOrder(tx, po, actor, 'PAYMENT_VOIDED', 'Voided a vendor payment entry',
                { paymentId, amount: entry.amount, currency: entry.currency }, { paymentId, voidedAt: entry.voidedAt, reason });
            return entry;
        });
    }

    private summarizeActualCosts(po: PurchaseOrder, lines: PurchaseOrderLineItem[]) {
        const keys = lines.map(line => line.id);
        for (const charge of purchaseHeaderCharges(po)) {
            if (po.actualCosts[charge.key] || scaledDecimal(charge.amount, 2) > BigInt(0) || (charge.key === 'tax' && po.expectedTaxProvisional)) keys.push(charge.key);
        }
        const entries = keys.map(key => po.actualCosts[key]);
        const known = entries.filter(Boolean);
        const total = known.reduce((sum, cost) => sum + scaledDecimal(cost.total, 2), BigInt(0));
        if (total > BigInt('9999999999')) throw poError('Actual cost exceeds the purchase order limit.');
        return {
            actualTotal: known.length ? formatScaledDecimal(total, 2) : null,
            actualProvisional: entries.some(cost => !cost?.final),
        };
    }

    private async planActualCost(tx: PurchaseOrderExecutor, po: PurchaseOrder, data: ActualPurchaseCostInput) {
            const { organizationId, id } = po;
            if (!['issued', 'sent', 'partially_received', 'received', 'closed'].includes(po.status)) throw poError('Actual costs require an issued purchase order.', 409);
            const lines = await this.readLines(tx, id);
            const line = lines.find(item => item.id === data.lineId);
            if (data.lineId && !line) throw poError('The selected line does not belong to this purchase order.', 404);
            const otherCharge = po.otherCharges.find(charge => charge.id === data.otherChargeId);
            if (data.otherChargeId && !otherCharge) throw poError('The selected charge does not belong to this purchase order.', 404);
            const key = line?.id ?? (otherCharge ? otherPurchaseChargeKey(otherCharge.id) : data.charge ?? 'freight');
            if (!line && !otherCharge && !po.actualCosts[key] && !(key === 'tax' && po.expectedTaxProvisional) &&
                scaledDecimal(key === 'tax' ? po.taxTotal : po.shippingTotal, 2) <= BigInt(0) && !(data.charge && data.unplannedHeaderCharge)) {
                throw poError('Confirm this is a separate unplanned header charge, or record the cost on its existing line.');
            }
            if (!line && (data.quantity !== undefined || data.unitCost !== undefined)) throw poError('Enter the total for a header charge.');
            if (line?.materialId && data.final && data.quantity !== undefined &&
                scaledDecimal(data.quantity, 2) !== scaledDecimal(line.quantityReceived, 2)) {
                throw poError('Final actual quantities for material must match receiving in purchase units. Record the cost as provisional while quantities are reconciled.');
            }
            const calculated = data.quantity && data.unitCost !== undefined
                ? formatScaledDecimal(roundPurchaseDecimal(scaledDecimal(data.quantity, 2) * scaledDecimal(data.unitCost, 4), BigInt(10000)), 2) : null;
            if (data.total && calculated && scaledDecimal(data.total, 2) !== scaledDecimal(calculated, 2)) {
                throw poError('Actual total must match the entered quantity and unit cost.');
            }
            const total = data.total ?? calculated;
            if (total === null) throw poError('Enter an actual total or quantity and unit cost.');
            const actual: ActualPurchaseCost = {
                quantity: data.quantity ?? null, unitCost: data.unitCost ?? null, total,
                final: data.final, reason: data.reason, reference: data.reference || null, date: data.date,
            };
            const actualCosts = { ...po.actualCosts, [key]: actual };
            const summary = this.summarizeActualCosts({ ...po, actualCosts }, lines);
            const legacy = po.revision === null && po.originalTotal === null
                ? recoverPurchaseOrderIssuance(await this.readPurchaseOrderActivity(tx, organizationId, id, 'ISSUE'), organizationId, id) : null;
            const originalTotal = po.originalTotal ?? legacy?.snapshot.grandTotal ?? null;
            return {lines, line, otherCharge, key, actual, update:{actualCosts, ...summary, originalTotal, version:po.version + 1}};
    }

    async previewActualCost(po: PurchaseOrder, data: ActualPurchaseCostInput) {
        const { lines, key, update } = await this.planActualCost(this.dbInstance, po, data);
        const rows = await this.dbInstance.select({amount:purchaseOrderPayments.amount,voidedAt:purchaseOrderPayments.voidedAt}).from(purchaseOrderPayments)
            .where(and(eq(purchaseOrderPayments.organizationId,po.organizationId),eq(purchaseOrderPayments.purchaseOrderId,po.id)));
        const paid = rows.reduce((sum,row)=>row.voidedAt ? sum : sum + scaledDecimal(row.amount,2),BigInt(0));
        const project = (row: PurchaseOrder) => {
            const entry = row.actualCosts[key];
            const landed = actualPurchaseLandedCosts(row, lines);
            return {entry:entry ? {quantity:entry.quantity, unitCost:entry.unitCost, total:entry.total, final:entry.final, date:entry.date} : null,
                actualTotal:row.actualTotal, actualProvisional:row.actualProvisional, originalTotal:row.originalTotal, version:row.version,
                ledger:ledger(row,paid), landedCosts:landed && {...landed,lines:landed.lines.map(l=>({...l,lineId:lines[l.index].id}))}};
        };
        return {key, before:project(po), after:project({...po, ...update}), audit:'ACTUAL_COST'};
    }

    async recordPurchaseOrderActualCost(organizationId: string, id: string, data: ActualPurchaseCostInput, actor: PurchaseOrderActor) {
        return this.dbInstance.transaction(async tx => {
            const po = await this.lockPurchaseOrder(tx, organizationId, id, data.expectedVersion);
            const {lines, line, otherCharge, key, actual, update} = await this.planActualCost(tx, po, data);
            const [updated] = await tx.update(purchaseOrders).set({ ...update, updatedAt: new Date() })
                .where(this.poScope(organizationId, id)).returning();
            await this.auditPurchaseOrder(tx, updated, actor, 'ACTUAL_COST', 'Adjusted actual cost for ' + (line?.description ?? otherCharge?.description ?? key),
                po.actualCosts[key] ?? null, { ...actual, lineId: line?.id ?? null, scope: key, unplannedHeaderCharge: data.unplannedHeaderCharge === true });
            return this.hydratePurchaseOrder(tx, updated, lines);
        });
    }

    async getCurrentPurchaseOrderPdfSource(organizationId: string, id: string) {
        return this.dbInstance.transaction(async tx => {
            // PO writes lock this row first. Read the saved header and lines from
            // one version, then release the lock before rendering the printable copy.
            const [po] = await tx.select().from(purchaseOrders).where(this.poScope(organizationId, id)).for('share');
            if (!po) throw poError('Purchase order not found.', 404);
            if (po.status === 'draft') {
                const lines = await this.readLines(tx, po.id);
                return { poNumber: po.poNumber, revision: null, snapshot: await this.buildPurchaseOrderSnapshot(tx, po, lines),
                    at: po.updatedAt, lineNotes: new Map(lines.map(line => [line.id, line.notes])) };
            }
            if (po.revision === null) throw poError('No saved agreement PDF is available for this purchase order.', 409);
            const { revision } = await this.getPurchaseOrderRevision(organizationId, id, po.revision, false, tx);
            return { poNumber: revision.snapshot.poNumber, revision: revision.revision, snapshot: revision.snapshot,
                at: revision.createdAt, lineNotes: undefined };
        });
    }

    async getCurrentPurchaseOrderPdf(organizationId: string, id: string) {
        const saved = await this.getCurrentPurchaseOrderPdfSource(organizationId, id);
        return this.renderCurrentPurchaseOrderPdf(organizationId, saved);
    }

    async renderCurrentPurchaseOrderPdf(organizationId: string, saved: Awaited<ReturnType<AccountingRepository['getCurrentPurchaseOrderPdfSource']>>) {
        const pdfBytes = await this.renderSnapshotPdf(organizationId, saved.snapshot, saved.revision, saved.at, saved.lineNotes);
        return { poNumber: saved.poNumber, revision: saved.revision, pdfBytes };
    }

    async getPurchaseOrderRevision(organizationId: string, id: string, revision: number, currentOnly = false, executor: PurchaseOrderExecutor = this.dbInstance) {
        const [row] = await executor.select({ revision: purchaseOrderRevisions, po: purchaseOrders })
            .from(purchaseOrderRevisions).innerJoin(purchaseOrders, eq(purchaseOrderRevisions.purchaseOrderId, purchaseOrders.id))
            .where(and(this.poScope(organizationId, id), eq(purchaseOrderRevisions.revision, revision),
                currentOnly ? eq(purchaseOrders.revision, revision) : undefined));
        if (!row) throw poError('The saved purchase order revision is unavailable. Reload the purchase order.', currentOnly ? 409 : 404);
        if (currentOnly && !['issued', 'sent', 'partially_received', 'received', 'closed'].includes(row.po.status)) {
            throw poError('This purchase order cannot be sent in its current status.', 409);
        }
        return row;
    }

    async recordPurchaseOrderActivity(po: Pick<PurchaseOrder,'organizationId'|'id'|'poNumber'>, actor: PurchaseOrderActor, action: string, description: string, values: unknown) {
        await this.auditPurchaseOrder(this.dbInstance, po, actor, action, description, null, values);
    }

    async claimPurchaseOrderEmail(
        organizationId: string, id: string, actor: PurchaseOrderActor,
        request: { key: string; fingerprint: string; revision: number; recipients: unknown },
    ) {
        return this.dbInstance.transaction(async tx => {
            const po = await this.lockPurchaseOrder(tx, organizationId, id);
            const events = await tx.select({ action: auditLogs.actionType, data: auditLogs.newValues }).from(auditLogs)
                .where(and(eq(auditLogs.organizationId, organizationId), eq(auditLogs.entityType, 'purchase_order'), eq(auditLogs.entityId, id),
                    sql`${auditLogs.newValues}->>'key' = ${request.key}`));
            if (events.length) {
                const data = events[0].data as { fingerprint: string };
                if (data.fingerprint !== request.fingerprint) throw poError('The send key already belongs to a different email draft.', 409);
                const accepted = events.find(event => event.action === 'EMAIL_ACCEPTED');
                if (accepted) return { po, providerMessageId: (accepted.data as { providerMessageId: string }).providerMessageId };
                const failed = events.find(event => event.action === 'EMAIL_FAILED');
                if (failed) throw poError('Gmail did not accept this attempt. Retry from the composer.', 422);
                throw poError('This email is in progress or its outcome is unknown. Check the timeline and Gmail Sent before retrying.', 409);
            }
            if (po.revision !== request.revision || !['issued', 'sent', 'partially_received', 'received', 'closed'].includes(po.status)) {
                throw poError('The current saved revision changed. Reload before sending.', 409);
            }
            const [unconfirmed] = await tx.select({ id: auditLogs.id }).from(auditLogs)
                .where(and(eq(auditLogs.organizationId, organizationId), eq(auditLogs.entityType, 'purchase_order'), eq(auditLogs.entityId, id),
                    eq(auditLogs.actionType, 'EMAIL_SUBMIT'), sql`${auditLogs.newValues}->>'fingerprint' = ${request.fingerprint}`,
                    sql`NOT EXISTS (
                        SELECT 1 FROM audit_logs AS result WHERE result.organization_id = ${organizationId}
                            AND result.entity_type = 'purchase_order' AND result.entity_id = ${id}
                            AND result.new_values->>'key' = ${auditLogs.newValues}->>'key'
                            AND result.action_type IN ('EMAIL_ACCEPTED', 'EMAIL_FAILED')
                    )`)).limit(1);
            if (unconfirmed) throw poError('A matching email is in progress or unconfirmed. Check the timeline and Gmail Sent.', 409);
            await this.auditPurchaseOrder(tx, po, actor, 'EMAIL_SUBMIT', 'Submitted revision ' + request.revision + ' for email', null, request);
            return { po, providerMessageId: null };
        });
    }

    async receivePurchaseOrderLines(
        organizationId: string, id: string, items: { lineItemId: string; quantityToReceive: string; receivedDate?: Date }[],
        actor: PurchaseOrderActor, expectedVersion: number, inventoryRepo: InventoryRepository,
    ) {
        return this.dbInstance.transaction(async tx => {
            const po = await this.lockPurchaseOrder(tx, organizationId, id, expectedVersion);
            if (!receivablePurchaseOrderStatuses.includes(po.status)) throw poError('Only issued purchase orders can receive items.', 409);
            const lines = await this.readLines(tx, id);
            const received = new Set<string>();
            const expectedLanded = po.landedCostAllocation ? expectedPurchaseLandedCosts(po, lines) : null;
            const landedCostByLine = new Map(expectedLanded?.error ? [] : expectedLanded?.lines.map(value => [lines[value.index].id, value.purchaseUnitCost]));
            for (const item of items) {
                const line = lines.find(row => row.id === item.lineItemId);
                if (!line || received.has(item.lineItemId)) throw poError('Receipt contains a duplicate or unknown line.');
                received.add(line.id);
                const previous = scaledDecimal(line.quantityReceived, 2);
                const next = previous + scaledDecimal(item.quantityToReceive, 2);
                if (next > scaledDecimal(line.quantityOrdered, 2)) throw poError('Cannot receive more than ordered for ' + line.description + '.');
                const conversion = Number(line.inventoryUnitsPerPurchaseUnit);
                if (line.materialId) {
                    if (!Number.isFinite(conversion) || conversion <= 0) throw poError('Purchase order line has an invalid inventory-unit conversion.');
                    await inventoryRepo.recordPurchaseReceipt(tx, organizationId, line.materialId, Number(item.quantityToReceive) * conversion, actor.userId, 'PO receipt ' + po.poNumber);
                    await tx.update(materials).set({
                        vendorCostPerUnit: line.unitCost,
                        costPerUnit: formatNormalizedMaterialCost(Number(line.unitCost) / conversion),
                        vendorLastPriceCents: Number(roundPurchaseDecimal(scaledDecimal(line.unitCost, 4), BigInt(100))),
                        vendorLastPriceUpdatedAt: new Date(), updatedAt: new Date(),
                    }).where(and(eq(materials.id, line.materialId), eq(materials.organizationId, organizationId)));
                }
                line.quantityReceived = formatScaledDecimal(next, 2);
                await tx.update(purchaseOrderLineItems).set({ quantityReceived: line.quantityReceived, updatedAt: new Date() })
                    .where(and(eq(purchaseOrderLineItems.id, line.id), eq(purchaseOrderLineItems.purchaseOrderId, id)));
                await this.auditPurchaseOrder(tx, po, actor, 'RECEIVE', 'Received ' + line.description,
                    { quantityReceived: formatScaledDecimal(previous, 2) }, {
                        quantityReceived: line.quantityReceived, receivedDate: item.receivedDate ?? new Date(),
                        lineId: line.id, revision: po.revision, expectedLandedPurchaseUnitCost: landedCostByLine.get(line.id) ?? null,
                    });
            }
            const allReceived = lines.every(line => scaledDecimal(line.quantityReceived, 2) >= scaledDecimal(line.quantityOrdered, 2));
            const [updated] = await tx.update(purchaseOrders).set({
                status: allReceived ? 'received' : 'partially_received', updatedAt: new Date(),
                receivedDate: allReceived ? items[0]?.receivedDate ?? new Date() : po.receivedDate, version: po.version + 1,
            }).where(this.poScope(organizationId, id)).returning();
            return this.hydratePurchaseOrder(tx, updated, lines);
        });
    }
}
