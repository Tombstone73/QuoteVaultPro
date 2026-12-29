import { and, desc, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { companySettings, invoices, shipments, upsLabelPurchases, upsShipmentRateQuotes, userOrganizations } from '@shared/schema';
import { fulfillmentShipmentDetailHref } from '@shared/fulfillmentNavigation';
import { hasAdminOrOwnerOperationalRole } from '@shared/roleAccess';
import { db } from '../db';
import { storage } from '../storage';
import { organizationBusinessToday } from '../lib/orderDueDate';
import { getOrganizationTimezone } from '../services/orderDueDateService';
import { upsEnvironmentMode, upsConnectionStatus } from '../services/ups/upsConnection';
import { applyUpsRateToCustomerCharge, billShipmentCustomerCharge, customerShippingChargeFromUpsRate, getUpsCustomerCharges, manualCustomerShippingCharge } from '../services/ups/upsCharges';
import { getUpsLabelHistory, recoverRecordedUpsPurchase, upsPurchaseConfirmsShipment } from '../services/ups/upsLabels';
import { enqueueUpsSubmission } from '../services/ups/upsStaffSubmissions';
import { getUpsRates, resolveUpsShippingContext, selectedUpsQuoteRate, verifyUpsShipmentDestination } from '../services/ups/upsRates';
import { canonicalFulfillmentOperations } from '../services/fulfillment/canonicalFulfillmentOperations';
import { FulfillmentHttpError } from '../services/fulfillment/types';
import { upsRatesReceipt, upsVerificationReceipt } from './staffBatchReceipt';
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
export const connection = defineStaffRead({ ...admin, id: 'ups.connectionStatus', description: 'Check UPS connection status. Connect in attended Shipping Settings; local disconnect can be reviewed separately.',
  transports: get('/api/integrations/ups/status'), input: empty, read: a => upsConnectionStatus(a.organizationId),
  projectForDispatch: (_a, data) => { const { configured, connected, verified, mode } = data as Awaited<ReturnType<typeof upsConnectionStatus>>;
    return { configured, connected, verified, mode, settingsHref: '/settings/shipping' }; } });
export const charges = defineStaffRead({ ...staff, id: 'ups.customerCharges', mcpRead: true, description: 'Inspect recorded order and invoice shipping charges without quoting or changing them.',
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
export const payer = defineStaffRead({ ...staff, id: 'ups.payer', mcpRead: true, description: 'Identify the shipment transportation payer mode. Account details belong in the attended shipment page.',
  transports: get(`${base}/ups-payer`), input: shipment, read: (a, i) => getShipmentUpsPayerView(a.organizationId, i.shipmentId),
  projectForDispatch: (_a, data) => ({ mode: (data as Awaited<ReturnType<typeof getShipmentUpsPayerView>>).mode }) });
export const history = defineStaffRead({ ...staff, id: 'ups.labelHistory', description: 'Inspect recorded label attempts and whether recovery evidence is available. Does not retry a purchase.',
  transports: get(`${base}/ups-labels`), input: shipment, read: async (a, i) => {
    const canRecoverRecordedPurchase = await admin.available(a);
    return (await getUpsLabelHistory(a.organizationId, i.shipmentId)).map(row => ({ ...row, canRecoverRecordedPurchase }));
  }, projectForDispatch: (_a, data) => (data as Array<{id:string;status:string;savedPurchaseResponseAvailable:boolean;canRecoverRecordedPurchase:boolean}>)
    .map(({ id, status, savedPurchaseResponseAvailable, canRecoverRecordedPurchase }) => ({ id, status, savedPurchaseResponseAvailable, canRecoverRecordedPurchase })) });
export const profitability = defineStaffRead({ ...admin, id: 'ups.profitability', mcpRead: true, description: 'Read native UPS profitability for an inclusive UTC date range; carrier costs stay grouped by currency.',
  transports: get('/api/reports/ups-shipping-profitability'), input: z.object({ from: z.string().date(), to: z.string().date() }).strict(),
  read: (a, i) => getUpsProfitabilityReport(a.organizationId, new Date(i.from), new Date(Date.parse(i.to) + 86_400_000)),
  projectForDispatch: (_a, data) => { const { rows, totals } = data as Awaited<ReturnType<typeof getUpsProfitabilityReport>>;
    return { purchaseCount: rows.length, totals, reportHref: '/reports/ups-shipping-profitability' }; } });
export const orderShipments = defineStaffRead({ ...staff, id: 'fulfillment.orderShipments', mcpRead: true, description: 'List native shipments for an order.',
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

const selection = shipment.extend({ quoteId:z.string().uuid(), optionId:z.string().min(1).max(12) }).strict();
const cents = z.number().int().min(0).max(2_147_483_647);
type Target = {shipmentId:string;quoteId:string;optionId:string};
async function selectedOffer(a: StaffOperationActor, i: Target, tx?: StaffOperationTransaction) {
  const runner = tx ?? db;
  const [quote] = await runner.select().from(upsShipmentRateQuotes).where(and(eq(upsShipmentRateQuotes.organizationId,a.organizationId),
    eq(upsShipmentRateQuotes.shipmentId,i.shipmentId),eq(upsShipmentRateQuotes.id,i.quoteId))).limit(1);
  const rate = quote && selectedUpsQuoteRate(quote.rates,i.optionId);
  if (!rate || quote.expiresAt.getTime() <= Date.now() || quote.environment !== upsEnvironmentMode()) throw new StaffOperationError(409,'Get fresh UPS rates for this shipment.');
  const [settings] = await runner.select({ fee:companySettings.upsShippingHandlingFeeCents }).from(companySettings).where(eq(companySettings.organizationId,a.organizationId)).limit(1);
  const charges = await getUpsCustomerCharges(a.organizationId,i.shipmentId,runner);
  const details = await resolveUpsShippingContext(a.organizationId,i.shipmentId);
  const fee = details.payer.mode === 'company' ? settings?.fee ?? 0 : 0;
  return { rate, quote, fee, details, charges, display:{ service:rate.serviceName, estimate:rate.total, currency:rate.currency,
    environment:quote.environment, expiresAt:quote.expiresAt.toISOString(), payer:details.payer.mode, handlingFeeCents:fee,
    orders:charges.map(o=>({orderId:o.orderId, shippingCents:o.shippingCents, decision:o.shippingChargeDecision, billingStatus:o.billingStatus})),
    packageCount:details.packages.length, shipmentStatus:details.shipment.status } };
}
export const savedRates = defineStaffRead({ ...staff, id:'ups.savedRates', description:'Inspect the most recent saved UPS quote for this shipment, including individual service options, prices and expiry. Does not contact UPS.',
  transports:get(`${base}/ups-rates`),input:shipment,async read(a,i){
    const [row] = await db.select({ quoteId:upsShipmentRateQuotes.id,rates:upsShipmentRateQuotes.rates,expiresAt:upsShipmentRateQuotes.expiresAt,environment:upsShipmentRateQuotes.environment })
      .from(upsShipmentRateQuotes).where(and(eq(upsShipmentRateQuotes.organizationId,a.organizationId),eq(upsShipmentRateQuotes.shipmentId,i.shipmentId)))
      .orderBy(desc(upsShipmentRateQuotes.createdAt),desc(upsShipmentRateQuotes.id)).limit(1);
    return row ?? null;
  } });

export const rate = defineStaffProtected({ ...staff, id:'ups.requestRates', version:'1',description:'Get UPS rate estimates for the boxes and quantities on the saved draft shipment. Use fulfillment.shipment_detail to inspect the saved packing. Only GO submits the saved addresses and packages. Does not buy or bill.',
  input:shipment.extend({packages:z.array(z.object({id:z.string().min(1),packagingType:z.enum(['02','21']),weightLbs:z.number().positive(),lengthIn:z.number().positive(),widthIn:z.number().positive(),heightIn:z.number().positive()}).strict()).min(1).max(20).optional()}).strict(),
  transports:[{method:'POST',path:`${base}/ups-rates`}],effects:['Verify saved shipping addresses with UPS','Request and save a rate quote'],
  async preview(a,i){const d=await resolveUpsShippingContext(a.organizationId,i.shipmentId);
    if (!d.packages.length || d.packages.length>20 || (i.packages && fingerprint(i.packages)!==fingerprint(d.packages))) throw new StaffOperationError(409,'Save current package measurements before requesting rates.');
    const ratedPackageIds = new Set(d.packages.map(pkg => pkg.id));
    const ratedItems = d.shipment.items.filter(item => item.packageId && ratedPackageIds.has(item.packageId));
    const allocations = ratedItems.map(({ orderLineItemId, packageId, quantity }) => [orderLineItemId, packageId, quantity]).sort();
    const ratedUnits = ratedItems.reduce((sum, item) => sum + item.quantity, 0);
    return {summary:`Request UPS rates for ${ratedUnits.toLocaleString('en-US')} allocated units in ${d.packages.length} saved ${d.packages.length === 1 ? 'box' : 'boxes'}. Estimate only.`,
      revision:fingerprint([d.shipment.updatedAt,d.origin,d.sender,d.destination,d.packages,allocations,d.payer,upsEnvironmentMode(),d.customerShippingHandlingFeeCents]),
      details:{shipmentId:i.shipmentId,ratedUnits,packages:d.packages,environment:upsEnvironmentMode(),payer:d.payer.mode,handlingFeeCents:d.customerShippingHandlingFeeCents}};
  }, async execute(a,i){const packages=i.packages ?? (await resolveUpsShippingContext(a.organizationId,i.shipmentId)).packages;
    return upsRatesReceipt(await getUpsRates(a.organizationId,i.shipmentId,packages));} });

export const verify = defineStaffProtected({ ...staff,id:'ups.verifyDestination',version:'1',description:'Verify the saved draft destination with UPS on GO. Review suggested corrections privately; never replace a saved address automatically.',
  input:shipment,transports:[{method:'POST',path:`${base}/ups-verify-address`}],effects:['Submit the saved destination for UPS address validation'],
  async preview(a,i){const d=await canonicalFulfillmentOperations.getShipment(a.organizationId,i.shipmentId);
    if(!d?.shippingContext || d.status!=='DRAFT')throw new StaffOperationError(409,'Save a draft destination before verifying it.');
    return {summary:'Verify saved destination; no address change or label purchase',revision:fingerprint([d.updatedAt,d.shippingContext.destination,upsEnvironmentMode()]),details:{shipmentId:i.shipmentId,environment:upsEnvironmentMode()}};
  },async execute(a,i){return upsVerificationReceipt(await verifyUpsShipmentDestination(a.organizationId,i.shipmentId));} });

export const selectRate = defineStaffProtected({ ...staff,id:'ups.applySelectedRate',version:'1',description:'Apply the reviewed UPS rate and handling fee to the linked order and billing. Does not buy a label.',
  input:selection.extend({intent:z.enum(['use_ups_rate','default_if_unset']),expectedShippingCents:cents.optional()}).strict(),transports:[{method:'POST',path:`${base}/ups-customer-charge`}],
  effects:['Apply native customer shipping decision','Amend applicable invoice or create supplemental invoice'],
  async preview(a,i,tx){const v=await selectedOffer(a,i,tx);
    if(v.details.payer.mode!=='company' || v.details.shipment.repackSourceId || v.charges.length!==1 || v.details.shipment.packages.some(p=>p.manualTrackingNumber))throw new StaffOperationError(409,'Selected rate cannot be billed for this shipment.');
    const preserved=i.intent==='default_if_unset' && v.charges[0].shippingChargeDecision!=='unset';
    const total=preserved?v.charges[0].shippingCents:customerShippingChargeFromUpsRate(i.quoteId,v.rate,v.fee).shippingCents;
    if(!preserved && (i.expectedShippingCents===undefined?v.fee!==0:total!==i.expectedShippingCents))throw new StaffOperationError(409,'Specify the exact UPS customer charge including the handling fee.');
    return {summary:preserved?'Preserve existing shipping decision':`Apply USD ${(total/100).toFixed(2)} in shipping`,revision:fingerprint([v.display,v.charges,v.details.shipment.updatedAt]),details:{...v.display,customerShippingCents:total,preserveExisting:preserved}};
  },async execute(a,i,tx){return applyUpsRateToCustomerCharge({...i,organizationId:a.organizationId,actorUserId:a.userId},tx);} });

export const purchase = defineStaffProtected({ ...staff,id:'ups.purchaseLabel',version:'2',description:'Queue the reviewed UPS purchase for post-commit submission. The estimate is not a guaranteed final carrier cost. Do not retry an uncertain purchase.',
  input:selection.extend({markShipped:z.boolean().optional(),customerCharge:z.discriminatedUnion('source',[
    z.object({source:z.literal('selected_rate'),expectedShippingCents:cents.optional()}).strict(),
    z.object({source:z.literal('manual'),shippingCents:cents,expectedOrderUpdatedAt:z.string().datetime({offset:true})}).strict()]).optional()}).strict(),
  transports:[{method:'POST',path:`${base}/ups-labels/purchase`}],effects:['Commit native billing decision and purchase claim','Request UPS labels once; retain uncertain attempts for investigation','Confirm the packed shipment when the enabled tenant setting and saved labels allow it'],
  async preview(a,i,tx){const v=await selectedOffer(a,i,tx);
    const history=await getUpsLabelHistory(a.organizationId,i.shipmentId);
    if(history.some(p=>['REQUESTING','UNCERTAIN','PURCHASED','MAPPING_REQUIRED','VOID_REQUESTING','VOID_UNCERTAIN'].includes(p.status)))throw new StaffOperationError(409,'Existing or uncertain purchase: inspect attempt history.');
    const automatic=v.details.payer.mode==='company'&&!v.details.shipment.repackSourceId&&v.charges.some(o=>o.shippingChargeDecision==='unset');
    if(automatic && !i.customerCharge)throw new StaffOperationError(409,'Choose and review the customer shipping charge first.');
    const total=i.customerCharge?.source==='manual'?i.customerCharge.shippingCents:i.customerCharge?.source==='selected_rate'&&automatic?customerShippingChargeFromUpsRate(i.quoteId,v.rate,v.fee).shippingCents:null;
    if(i.customerCharge?.source==='selected_rate' && i.customerCharge.expectedShippingCents !== (total ?? v.charges[0]?.shippingCents))throw new StaffOperationError(409,'Specify the exact reviewed customer shipping amount.');
    const markShipped = await upsPurchaseConfirmsShipment(a.organizationId, upsEnvironmentMode(), tx ?? db);
    if (i.markShipped !== undefined && i.markShipped !== markShipped) throw new StaffOperationError(409, 'The shipment confirmation setting changed. Review the purchase again.');
    return {summary:`Purchase ${v.rate.serviceName}: estimated ${v.rate.currency} ${v.rate.total}${markShipped ? ' and confirm the packed shipment when labels are ready' : ''}`,revision:fingerprint(markShipped ? [v.display,v.charges,v.details.shipment.updatedAt,history.map(p=>[p.id,p.status,p.updatedAt]),markShipped] : [v.display,v.charges,v.details.shipment.updatedAt,history.map(p=>[p.id,p.status,p.updatedAt])]),details:{...v.display,...(markShipped ? {markShipped} : {}),customerCharge:total===null?'preserve existing':'set reviewed amount',newCustomerShippingCents:total}};
  },execute:(a,i,tx)=>enqueueUpsSubmission(a,'ups.purchaseLabel','2',i,tx) });

export const voidLabel = defineStaffProtected({ ...admin,id:'ups.voidLabel',version:'2',description:'Queue an owner/admin UPS void after commit. Carrier acceptance and credits are not implied.',
  input:shipment.extend({purchaseId:z.string().uuid()}).strict(),transports:[{method:'POST',path:`${base}/ups-labels/:purchaseId/void`}],effects:['Claim native void attempt','Submit void for the purchased label; do not reverse order charges or infer a refund'],
  async preview(a,i){const p=(await getUpsLabelHistory(a.organizationId,i.shipmentId)).find(p=>p.id===i.purchaseId);
    if(!p||!['PURCHASED','MAPPING_REQUIRED'].includes(p.status)||!p.labels.length||p.environment!==upsEnvironmentMode())throw new StaffOperationError(409,'No eligible UPS label in its original environment.');
    return {summary:`Void ${p.labels.length} UPS box label(s); no credit confirmed`,revision:fingerprint([p.id,p.status,p.updatedAt,p.labels.map(l=>l.id)]),details:{...i,environment:p.environment,status:p.status,carrierCostCents:p.carrierCostCents,currency:p.carrierCurrency,creditConfirmed:false}};
  },execute:(a,i,tx)=>enqueueUpsSubmission(a,'ups.voidLabel','2',i,tx) });

export const submissionStatus = defineStaffRead({...staff,id:'ups.submissionStatus',description:'Read a committed UPS submission. Queued is not accepted. A claimed or uncertain submission must never be resubmitted automatically.',
  transports:get('/api/fulfillment/ups-submissions/:submissionId'),input:z.object({submissionId:z.string().uuid()}).strict(),async read(a,i){
    const {rows:[row]}=await db.execute(sql`select id,state,operation,shipment_id,purchase_id,updated_at from ups_staff_submissions where organization_id=${a.organizationId} and actor_user_id=${a.userId} and id=${i.submissionId}`);
    if(!row)throw new FulfillmentHttpError(404,'Submission not found.','NOT_FOUND');return row;
  }});

const privateForms = {
  payer: ['ups.savePayer','Enter the transportation payer details in the private shipment form.','Save the payer and expire outstanding shipment rates.'],
  mapping: ['ups.mapPackages','Physically match every saved label to its box and confirm the assignments. Do not infer them from label order.','Record the confirmed box assignments and finalize label mapping.'],
  retire: ['ups.retireSample','Inspect the placeholder tracking and supply the reason and any required sandbox evidence.','Retire the sample locally and clear sample tracking; no UPS void or credit.'],
  cancellation: ['ups.reportExternalCancellation','Verify the cancellation with UPS yourself. For an unresolved void, supply every confirmed tracking identity and the UPS reference.','Record externally reported cancellation; no UPS request, fulfillment reversal, or credit.'],
  adjustment: ['ups.recordCarrierAdjustment','Inspect the carrier statement and enter the actual reference, currency, and amount.','Record a carrier credit or adjustment in profitability; no refund or change to customer billing.'],
} as const;
export const handoff = defineStaffRead({ ...staff, id: 'ups.shipmentHandoff', description: 'Open the authenticated shipment form for private inputs or human evidence. Specify payer, mapping, retire, cancellation or adjustment to see what the human must verify and what the separate action records.',
  transports: get(`${base}/ups-handoff`), input: shipment.extend({action:z.enum(['payer','mapping','retire','cancellation','adjustment']).optional()}).strict(), read: async (a, i) => {
    const [target] = await db.select({ id: shipments.id }).from(shipments).where(and(eq(shipments.organizationId, a.organizationId), eq(shipments.id, i.shipmentId))).limit(1);
    if (!target) throw new StaffOperationError(404, 'Shipment not found');
    const adminRecovery=await admin.available(a);
    if(i.action){
      if(i.action!=='payer' && i.action!=='mapping' && !adminRecovery)throw new StaffOperationError(403,'Organization owner or admin required.');
      const [operation,humanInput,effectOnSubmission]=privateForms[i.action];
      return {attended:true,href:fulfillmentShipmentDetailHref(target.id),operation,humanInput,effectOnSubmission,submitted:false};
    }
    return { attended: true, href: fulfillmentShipmentDetailHref(target.id), adminRecovery,
      instruction: 'No carrier request was sent. Review the shipment and confirm the intended action in the shipment page. For an uncertain purchase or void, inspect the recorded attempt before taking another action.' };
  } });
