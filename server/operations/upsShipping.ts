import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { invoices, shipments, upsLabelPurchases, userOrganizations } from '@shared/schema';
import { fulfillmentShipmentDetailHref } from '@shared/fulfillmentNavigation';
import { hasAdminOrOwnerOperationalRole } from '@shared/roleAccess';
import { db } from '../db';
import { storage } from '../storage';
import { organizationBusinessToday } from '../lib/orderDueDate';
import { getOrganizationTimezone } from '../services/orderDueDateService';
import { upsEnvironmentMode, upsConnectionStatus } from '../services/ups/upsConnection';
import { billShipmentCustomerCharge, getUpsCustomerCharges, manualCustomerShippingCharge } from '../services/ups/upsCharges';
import { getUpsLabelHistory, recoverRecordedUpsPurchase } from '../services/ups/upsLabels';
import { getShipmentUpsPayerView } from '../services/ups/upsPayers';
import { getUpsProfitabilityReport } from '../services/ups/upsProfitability';
import { defineStaffProtected, defineStaffRead, StaffOperationError, type StaffOperationActor, type StaffOperationTransaction } from './index';
import { fingerprint } from './readEvidence';

const shipment = z.object({ shipmentId: z.string().min(1).max(200) }).strict();
const empty = z.object({}).strict();
const base = '/api/fulfillment/shipments/:shipmentId';
const get = (path: string) => [{ method: 'GET' as const, path }];
const staff = { available: () => true, authorize: () => {} };
const admin = { ...staff, available: async (a: StaffOperationActor, tx?: StaffOperationTransaction) => {
  if (!hasAdminOrOwnerOperationalRole(a.organizationRole)) return false;
  const [membership] = await (tx ?? db).select({ role: userOrganizations.role }).from(userOrganizations)
    .where(and(eq(userOrganizations.organizationId, a.organizationId), eq(userOrganizations.userId, a.userId))).limit(1);
  return hasAdminOrOwnerOperationalRole(membership?.role);
} };

export const environment = defineStaffRead({ ...staff, id: 'ups.environment', description: 'Read the UPS environment and shop business date.',
  transports: get('/api/fulfillment/ups-environment'), input: empty, read: async a => ({ mode: upsEnvironmentMode(),
    businessDate: organizationBusinessToday(new Date(), await getOrganizationTimezone(a.organizationId)) }) });
export const connection = defineStaffRead({ ...admin, id: 'ups.connectionStatus', description: 'Check UPS connection status. Connect or disconnect only in attended Shipping Settings.',
  transports: get('/api/integrations/ups/status'), input: empty, read: a => upsConnectionStatus(a.organizationId),
  projectForDispatch: (_a, data) => { const { configured, connected, verified, mode } = data as Awaited<ReturnType<typeof upsConnectionStatus>>;
    return { configured, connected, verified, mode, settingsHref: '/settings/shipping' }; } });
export const charges = defineStaffRead({ ...staff, id: 'ups.customerCharges', description: 'Inspect recorded order and invoice shipping charges without quoting or changing them.',
  transports: get(`${base}/ups-customer-charges`), input: shipment, read: (a, i) => getUpsCustomerCharges(a.organizationId, i.shipmentId) });
export const manualCharge = defineStaffProtected({ ...staff, id: 'ups.billManualShipping', version: '1',
  description: 'Bill an explicitly selected manual USD shipping amount or save a free-shipping decision. Does not purchase labels or send an invoice.',
  transports: [{ method: 'POST', path: `${base}/ups-customer-charge` }], input: shipment.extend({ intent: z.literal('bill_manual'),
    shippingCents: z.number().int().min(0).max(2_147_483_647), expectedOrderUpdatedAt: z.string().datetime({ offset: true }) }).strict(),
  effects: ['Update the linked order shipping decision', 'Update an editable invoice or create a supplemental shipping invoice when required'],
  async preview(a, i, tx) {
    const runner = tx ?? db;
    const ship = runner.select({ status: shipments.status, updatedAt: shipments.updatedAt }).from(shipments)
      .where(and(eq(shipments.organizationId, a.organizationId), eq(shipments.id, i.shipmentId))).limit(1);
    const [target] = await (tx ? ship.for('update') : ship);
    if (!target || !['DRAFT', 'SHIPPED'].includes(target.status)) throw new StaffOperationError(409, 'An active shipment is required.');
    const rows = await getUpsCustomerCharges(a.organizationId, i.shipmentId, tx);
    if (rows.length !== 1 || rows[0].billingStatus === 'review' || Date.parse(i.expectedOrderUpdatedAt) !== new Date(rows[0].updatedAt).getTime())
      throw new StaffOperationError(409, 'Refresh the shipment billing details before reviewing this charge.');
    const linked = await runner.select({ id: invoices.id, status: invoices.status, updatedAt: invoices.updatedAt, shippingCents: invoices.shippingCents }).from(invoices)
      .where(and(eq(invoices.organizationId, a.organizationId), eq(invoices.orderId, rows[0].orderId))).orderBy(invoices.id);
    return { revision: fingerprint([target, rows, linked]), summary: `Bill USD ${(i.shippingCents / 100).toFixed(2)} in manual shipping`,
      details: { shipmentId: i.shipmentId, orderId: rows[0].orderId, invoices: linked.map(({ id, status }) => ({ id, status })), previousShippingCents: rows[0].shippingCents, shippingCents: i.shippingCents } };
  }, execute: (a, i, tx) => billShipmentCustomerCharge({ organizationId: a.organizationId, actorUserId: a.userId, shipmentId: i.shipmentId,
    expectedOrderUpdatedAt: i.expectedOrderUpdatedAt, charge: manualCustomerShippingCharge(i.shippingCents) }, tx) });
export const payer = defineStaffRead({ ...staff, id: 'ups.payer', description: 'Identify the shipment transportation payer mode. Account details belong in the attended shipment page.',
  transports: get(`${base}/ups-payer`), input: shipment, read: (a, i) => getShipmentUpsPayerView(a.organizationId, i.shipmentId),
  projectForDispatch: (_a, data) => ({ mode: (data as Awaited<ReturnType<typeof getShipmentUpsPayerView>>).mode }) });
export const history = defineStaffRead({ ...staff, id: 'ups.labelHistory', description: 'Inspect recorded label attempts and whether recovery evidence is available. Does not retry a purchase.',
  transports: get(`${base}/ups-labels`), input: shipment, read: async (a, i) => {
    const canRecoverRecordedPurchase = await admin.available(a);
    return (await getUpsLabelHistory(a.organizationId, i.shipmentId)).map(row => ({ ...row, canRecoverRecordedPurchase }));
  }, projectForDispatch: (_a, data) => (data as Array<{id:string;status:string;savedPurchaseResponseAvailable:boolean;canRecoverRecordedPurchase:boolean}>)
    .map(({ id, status, savedPurchaseResponseAvailable, canRecoverRecordedPurchase }) => ({ id, status, savedPurchaseResponseAvailable, canRecoverRecordedPurchase })) });
export const profitability = defineStaffRead({ ...admin, id: 'ups.profitability', description: 'Read native UPS profitability for an inclusive UTC date range; carrier costs stay grouped by currency.',
  transports: get('/api/reports/ups-shipping-profitability'), input: z.object({ from: z.string().date(), to: z.string().date() }).strict(),
  read: (a, i) => getUpsProfitabilityReport(a.organizationId, new Date(i.from), new Date(Date.parse(i.to) + 86_400_000)),
  projectForDispatch: (_a, data) => { const { rows, totals } = data as Awaited<ReturnType<typeof getUpsProfitabilityReport>>;
    return { purchaseCount: rows.length, totals, reportHref: '/reports/ups-shipping-profitability' }; } });
export const orderShipments = defineStaffRead({ ...staff, id: 'fulfillment.orderShipments', description: 'List native shipments for an order.',
  transports: get('/api/orders/:id/shipments'), input: z.object({ orderId: z.string().min(1).max(200) }).strict(),
  read: (a, i) => storage.getShipmentsByOrder(a.organizationId, i.orderId),
  projectForDispatch: (_a, data) => (data as Awaited<ReturnType<typeof storage.getShipmentsByOrder>>).map(({ id, status }) => ({ id, status, href: fulfillmentShipmentDetailHref(id) })) });

export const recover = defineStaffProtected({ ...admin, id: 'ups.recoverRecordedPurchase', version: '1',
  description: 'Recover an uncertain purchase from its saved UPS response. Never requests another label or contacts UPS.',
  transports: [{ method: 'POST', path: `${base}/ups-labels/:purchaseId/recover` }],
  input: shipment.extend({ purchaseId: z.string().uuid() }).strict(), effects: ['Persist the saved label, carrier cost, order links, and shipment tracking'],
  async preview(a, i, tx) {
    const runner = tx ?? db;
    const query = runner.select({ status: upsLabelPurchases.status, updatedAt: upsLabelPurchases.updatedAt,
      environment: upsLabelPurchases.environment, shipmentStatus: shipments.status, shipmentUpdatedAt: shipments.updatedAt }).from(upsLabelPurchases)
      .innerJoin(shipments, and(eq(shipments.organizationId, a.organizationId), eq(shipments.id, upsLabelPurchases.shipmentId)))
      .where(and(eq(upsLabelPurchases.organizationId, a.organizationId), eq(upsLabelPurchases.id, i.purchaseId), eq(upsLabelPurchases.shipmentId, i.shipmentId))).limit(1);
    const [row] = await query;
    if (!row || row.status !== 'UNCERTAIN' || row.shipmentStatus !== 'DRAFT') throw new StaffOperationError(409, 'No recoverable uncertain attempt on this draft shipment.');
    return { revision: fingerprint(row), summary: 'Recover the recorded UPS purchase without sending a new request', details: { ...i, environment: row.environment } };
  }, execute: (a, i, tx) => recoverRecordedUpsPurchase(a.organizationId, i.shipmentId, i.purchaseId, a.userId, tx) });

// Never dispatch a carrier POST from a read, including rating and address verification.
// The attended page owns private inputs, carrier confirmation and native attempt recovery.
export const handoff = defineStaffRead({ ...staff, id: 'ups.shipmentHandoff', description: 'Open the attended UPS workflow for address verification, rates, payer, customer charge, label purchase, package mapping, or label downloads. Admins can also investigate, recover, retire, void or record a carrier adjustment.',
  transports: get(`${base}/ups-handoff`), input: shipment, read: async (a, i) => {
    const [target] = await db.select({ id: shipments.id }).from(shipments).where(and(eq(shipments.organizationId, a.organizationId), eq(shipments.id, i.shipmentId))).limit(1);
    if (!target) throw new StaffOperationError(404, 'Shipment not found');
    return { attended: true, href: fulfillmentShipmentDetailHref(target.id), adminRecovery: await admin.available(a),
      instruction: 'No carrier request was sent. Review the shipment and confirm the intended action in the shipment page. For an uncertain purchase or void, inspect the recorded attempt before taking another action.' };
  } });
