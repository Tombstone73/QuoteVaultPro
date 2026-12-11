import { assertUpsShipmentCarrier, carrierSelectionRequiredSql } from '../fulfillment/shipmentCarrier';
import { createHash, randomUUID } from 'node:crypto';
import { and, eq, getTableColumns, gt, inArray, ne, sql } from 'drizzle-orm';
import { companySettings, fulfillmentEvents, invoices, orderLineItems, organizations, orders, shipmentItems, shipmentOrders, shipmentPackages, shipments,
  upsCarrierAdjustments, upsLabelPurchases, upsLabelPurchaseOrders, upsPackageLabels, upsShipmentRateQuotes } from '@shared/schema';
import type { ShippingParty } from '@shared/shippingDocuments';
import { db } from '../../db';
import type { StaffOperationActor, StaffOperationTransaction } from '../../operations';
import { hasCurrentStaffMembership } from '../../operations/currentStaffMembership';
import { isFulfillmentQueueEligibleOrder } from '../fulfillment/eligibility';
import { FulfillmentDashboardRepo, ShipmentRepo } from '../fulfillment/repository';
import { FulfillmentHttpError } from '../fulfillment/types';
import { canonicalFulfillmentOperations } from '../fulfillment/canonicalFulfillmentOperations';
import { withOperationalEventScope } from '../operationalDependencyEvents';
import { fulfillmentShippingPreferences } from '@shared/fulfillmentVerification';
import { assertRepackAllocations, repackSourceSql } from '../fulfillment/shipmentRepackEvidence';
import { assertUnusedPackageTracking } from '../fulfillment/packageTracking';
import { isCanceledOrder } from '@shared/operationalState';
import { upsRateCredentials } from './upsConnection';
import { isOriginalUpsEnvironment, isRetirableUpsSample, isUpsPlaceholderTracking } from './upsLabelEnvironment';
import { countryCode, resolveUpsShippingContext, upsProviderRateError, upsShippingFingerprint, type UpsRatePackage } from './upsRates';
import { assertExpectedUpsCustomerCharge, billShipmentCustomerCharge, customerShippingChargeFromUpsRate, manualCustomerShippingCharge, readUpsShippingHandlingFeeCents } from './upsCharges';
import { methodChangeAccountingBlock } from '../fulfillment/methodChangePolicy';

import { readShipmentUpsPayer, sameUpsPayer, upsPayerEvidence, upsTransportationCharge } from './upsPayers';
import type { UpsPayerEvidence, UpsTransportationPayer } from '@shared/upsTransportationPayer';
import { upsPurchaseRejectionSchema, type UpsPurchaseRejection } from '@shared/upsPurchaseRejection';

type UpsPurchaseResult = { providerShipmentId: string; carrierCostCents: number; carrierCurrency: string;
  labels: Array<{ trackingNumber: string; format: 'GIF'; base64: string; sha256: string }> };
const object = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const purchasedBoxIds = (evidence: unknown): string[] | null => {
  const ids = object(evidence).packageIds;
  return Array.isArray(ids) && ids.length && ids.every(id => typeof id === 'string') ? ids : null;
};
function boxesInPurchase<T extends { id: string }>(boxes: T[], evidence: unknown) {
  const ids = purchasedBoxIds(evidence);
  return ids ? boxes.filter(box => ids.includes(box.id)) : boxes;
}
const str = (value: unknown): string => typeof value === 'string' ? value.trim() : '';
const array = (value: unknown): unknown[] => Array.isArray(value) ? value : value == null ? [] : [value];
const cents = (value: string): number | null => {
  const amount = Math.round(Number(value) * 100);
  return /^\d+(?:\.\d{1,2})?$/.test(value) && Number.isSafeInteger(amount) && amount <= 2_147_483_647 ? amount : null;
};
const upsAddress = (party: ShippingParty) => ({ AddressLine: [party.address1, party.address2].filter(Boolean),
  City: party.city, StateProvinceCode: party.state, PostalCode: party.postalCode,
  CountryCode: countryCode(party.country) });
const upsParty = (party: ShippingParty) => ({ Name: (party.company || party.name || '').slice(0, 35),
  AttentionName: (party.name || party.company || '').slice(0, 35),
  ...(party.phone ? { Phone: { Number: party.phone.replace(/[^\d]/g, '').slice(0, 15) } } : {}),
  Address: upsAddress(party) });

export function supportsUpsPackageReference(originCountry: string | null, destinationCountry: string | null) {
  const origin = countryCode(originCountry);
  const destination = countryCode(destinationCountry);
  return (origin === 'US' && destination === 'US') || (origin === 'PR' && destination === 'PR');
}

/** Official UPS Shipping API v2409 uses one ShipmentRequest for the entire package set. */
export function buildUpsLabelRequest(input: { origin: ShippingParty; sender: ShippingParty; destination: ShippingParty;
  accountNumber: string; serviceCode: string; payer?: UpsTransportationPayer; packages: Array<UpsRatePackage & { packageReference?: string }> }) {
  return { ShipmentRequest: { Request: { RequestOption: 'nonvalidate', SubVersion: '1601' },
    Shipment: { Shipper: { ...upsParty(input.origin), ShipperNumber: input.accountNumber },
      ShipFrom: upsParty(input.sender), ShipTo: upsParty(input.destination),
      PaymentInformation: { ShipmentCharge: upsTransportationCharge(input.accountNumber, input.payer, input.destination.country) },
      Service: { Code: input.serviceCode },
      ...(!input.payer || input.payer.mode === 'company' ? { ShipmentRatingOptions: { NegotiatedRatesIndicator: 'Y' } } : {}),
      Package: input.packages.map(pkg => ({ Packaging: { Code: pkg.packagingType },
        ...(pkg.packageReference && supportsUpsPackageReference(input.origin.country, input.destination.country)
          ? { ReferenceNumber: [{ Value: pkg.packageReference.slice(-35) }] } : {}),
        Dimensions: { UnitOfMeasurement: { Code: 'IN' }, Length: String(pkg.lengthIn), Width: String(pkg.widthIn), Height: String(pkg.heightIn) },
        PackageWeight: { UnitOfMeasurement: { Code: 'LBS' }, Weight: String(pkg.weightLbs) } })) },
    LabelSpecification: { LabelImageFormat: { Code: 'GIF' }, LabelStockSize: { Height: '6', Width: '4' } } } };
}

export function normalizeUpsPurchase(payload: unknown, expectedPackages: number, externalQuoteCurrency?: string): UpsPurchaseResult | null {
  const results = object(object(payload).ShipmentResponse).ShipmentResults;
  const row = object(results);
  const providerShipmentId = str(row.ShipmentIdentificationNumber);
  const negotiated = object(object(row.NegotiatedRateCharges).TotalCharge);
  const published = object(object(row.ShipmentCharges).TotalCharges);
  const charge = str(negotiated.MonetaryValue) ? negotiated : published;
  const carrierCostCents = externalQuoteCurrency ? 0 : cents(str(charge.MonetaryValue));
  const carrierCurrency = (externalQuoteCurrency ?? str(charge.CurrencyCode)).toUpperCase();
  const labels = array(row.PackageResults).map(raw => {
    const pkg = object(raw);
    const label = object(pkg.ShippingLabel);
    const base64 = str(label.GraphicImage);
    const format = str(object(label.ImageFormat).Code).toUpperCase();
    const trackingNumber = str(pkg.TrackingNumber);
    if (format !== 'GIF' || !/^[A-Za-z0-9+/]+={0,2}$/.test(base64) ||
      !/^[A-Za-z0-9]{8,80}$/.test(trackingNumber)) return null;
    const bytes = Buffer.from(base64, 'base64');
    if (bytes.length < 20 || !['GIF89a', 'GIF87a'].includes(bytes.subarray(0, 6).toString('ascii')) ||
      bytes.readUInt16LE(6) === 0 || bytes.readUInt16LE(8) === 0 || bytes.at(-1) !== 0x3b) return null;
    return { trackingNumber, format: 'GIF' as const, base64, sha256: createHash('sha256').update(bytes).digest('hex') };
  });
  if (!/^[A-Za-z0-9]{8,80}$/.test(providerShipmentId) || carrierCostCents == null || !/^[A-Z]{3}$/.test(carrierCurrency)
    || labels.length !== expectedPackages || labels.some(label => !label)
    || new Set(labels.map(label => label?.trackingNumber)).size !== labels.length) return null;
  return { providerShipmentId, carrierCostCents, carrierCurrency, labels: labels as UpsPurchaseResult['labels'] };
}

function purchasePayerEvidence(evidence: unknown): UpsPayerEvidence {
  const payer = object(object(evidence).transportationPayer);
  const accountLast4 = str(payer.accountLast4);
  if ((payer.mode === 'third_party' || payer.mode === 'receiver') && /^[A-Z0-9]{4}$/.test(accountLast4)) {
    return { mode: payer.mode, accountLast4 };
  }
  return { mode: 'company' };
}

function recoverablePurchaseResponse(payload: unknown, external: boolean) {
  if (!external) return object(payload);
  const row = object(object(object(payload).ShipmentResponse).ShipmentResults);
  return { ShipmentResponse: { ShipmentResults: {
    ShipmentIdentificationNumber: str(row.ShipmentIdentificationNumber),
    PackageResults: array(row.PackageResults).map(raw => {
      const pkg = object(raw);
      const label = object(pkg.ShippingLabel);
      return { TrackingNumber: str(pkg.TrackingNumber), ShippingLabel: {
        ImageFormat: { Code: str(object(label.ImageFormat).Code) }, GraphicImage: str(label.GraphicImage),
      } };
    }),
  } } };
}

/** UPS Shipping v2409: package status 1 means voided OR already voided; 0 means not voided. */
export function upsVoidEvidence(httpStatus: number, payload: unknown) {
  const details = object(object(payload).VoidShipmentResponse);
  return { httpStatus, responseCode: str(object(object(details.Response).ResponseStatus).Code),
    summaryCode: str(object(object(details.SummaryResult).Status).Code),
    packagesTruncated: array(details.PackageLevelResults).length > 200,
    packages: array(details.PackageLevelResults).slice(0, 200).map(value => ({
      trackingNumber: str(object(value).TrackingNumber).slice(0, 80),
      code: str(object(object(value).Status).Code).slice(0, 8),
    })),
    errorCodes: array(object(object(payload).response).errors).slice(0, 20)
      .map(value => str(object(value).code).slice(0, 80)).filter(Boolean) };
}
export function classifyUpsVoidResponse(httpStatus: number, payload: unknown,
  expectedTrackingNumbers: string[] = []): 'ACCEPTED' | 'REJECTED' | 'UNCERTAIN' {
  const evidence = upsVoidEvidence(httpStatus, payload);
  if (evidence.packagesTruncated) return 'UNCERTAIN';
  if (httpStatus < 200 || httpStatus >= 300) {
    if (evidence.packages.some(row => row.code === '1')) return 'UNCERTAIN';
    return httpStatus >= 500 || [408, 429].includes(httpStatus) ? 'UNCERTAIN' : 'REJECTED';
  }
  if (evidence.packages.length) {
    const numbers = evidence.packages.map(row => row.trackingNumber);
    if (numbers.some(number => !number) || new Set(numbers).size !== numbers.length ||
      (expectedTrackingNumbers.length && (numbers.length !== expectedTrackingNumbers.length ||
        expectedTrackingNumbers.some(number => !numbers.includes(number))))) return 'UNCERTAIN';
    if (evidence.packages.every(row => row.code === '0')) return 'REJECTED';
    if (evidence.packages.some(row => row.code !== '1')) return 'UNCERTAIN';
  }
  return evidence.responseCode === '1' && evidence.summaryCode === '1' ? 'ACCEPTED' : 'UNCERTAIN';
}

export class UpsPurchaseRejectedError extends FulfillmentHttpError {
  constructor(public readonly rejection: UpsPurchaseRejection) {
    const { httpStatus, providerCode, providerDescription, affectedField, requestReference } = rejection;
    const reason = providerDescription ? providerDescription.replace(/[.!?]$/, '')
      : 'UPS did not provide a usable explanation';
    const code = providerCode ? " (UPS " + providerCode + ")" : '';
    const action = affectedField === 'the UPS connection'
      ? 'Ask an administrator to check the UPS connection and account permissions in Shipping Settings.'
      : affectedField
        ? "Review " + affectedField + "."
        : 'Review the saved addresses, packages, and UPS billing details.';
    const reference = requestReference ? " Request reference " + requestReference + "." : '';
    super(httpStatus === 401 || httpStatus === 403 ? 409 : 422,
      "UPS rejected this label request. " + reason + code + ". " + action + " Get fresh UPS rates before trying again." + reference,
      'UPS_PURCHASE_REJECTED');
  }
}

async function purchaseHistory(orgId: string, shipmentId: string) {
  const rows = await db.select().from(upsLabelPurchases).where(and(eq(upsLabelPurchases.organizationId, orgId),
    eq(upsLabelPurchases.shipmentId, shipmentId))).orderBy(upsLabelPurchases.createdAt);
  const labels = rows.length ? await db.select({ id: upsPackageLabels.id, purchaseId: upsPackageLabels.purchaseId,
    packageId: upsPackageLabels.packageId, providerResultOrdinal: upsPackageLabels.providerResultOrdinal,
    trackingNumber: upsPackageLabels.trackingNumber,
    labelFormat: upsPackageLabels.labelFormat }).from(upsPackageLabels).where(and(eq(upsPackageLabels.organizationId, orgId),
      inArray(upsPackageLabels.purchaseId, rows.map(row => row.id)))) : [];
  const adjustments = rows.length ? await db.select({ id: upsCarrierAdjustments.id, purchaseId: upsCarrierAdjustments.purchaseId,
    kind: upsCarrierAdjustments.kind, amountCents: upsCarrierAdjustments.amountCents,
    currency: upsCarrierAdjustments.currency, providerReference: upsCarrierAdjustments.providerReference,
    createdAt: upsCarrierAdjustments.createdAt }).from(upsCarrierAdjustments).where(and(
      eq(upsCarrierAdjustments.organizationId, orgId), inArray(upsCarrierAdjustments.purchaseId, rows.map(row => row.id)))) : [];
  return rows.map(({ providerEvidence, providerTransactionId, requestFingerprint, ...row }) => {
    const stored = upsPurchaseRejectionSchema.safeParse(object(providerEvidence).purchaseRejection);
    const legacyHttpStatus = /^UPS_HTTP_(4\d{2})$/.exec(row.errorCode ?? '');
    const rejection: UpsPurchaseRejection | null = row.status !== 'REJECTED' ? null : stored.success ? stored.data : {
      httpStatus: legacyHttpStatus ? Number(legacyHttpStatus[1]) : null,
      providerCode: null, providerDescription: null, affectedField: null,
      requestReference: /^[a-f0-9]{32}$/i.test(providerTransactionId) ? providerTransactionId : null,
      failedAt: row.updatedAt.toISOString(),
    };
    return { ...row, rejection,
      transportationPayer: purchasePayerEvidence(providerEvidence),
      packageIds: purchasedBoxIds(providerEvidence),
      autoConfirmShipment: object(providerEvidence).autoConfirmShipment === true,
      selectedOptionId: str(object(providerEvidence).selectedQuoteOptionId),
      savedPurchaseResponseAvailable: Boolean(object(providerEvidence).response),
      voidProviderCode: str(object(providerEvidence).voidProviderCode) || null,
      voidResult: object(providerEvidence).voidResult ?? null,
      labels: labels.filter(label => label.purchaseId === row.id)
        .sort((a, b) => (a.providerResultOrdinal ?? 0) - (b.providerResultOrdinal ?? 0)),
      adjustments: adjustments.filter(adjustment => adjustment.purchaseId === row.id) };
  });
}
export { purchaseHistory as getUpsLabelHistory };

/** Retires only a proven sample placeholder; no UPS request, void, or carrier credit is implied. */
export async function retireUpsSampleLabel(orgId: string, shipmentId: string, purchaseId: string,
  actorUserId: string, input: { reason: string; evidenceReference?: string }, runner: Pick<typeof db,'transaction'> = db) {
  return runner.transaction(async tx => {
    const [shipment] = await tx.select().from(shipments).where(and(eq(shipments.organizationId, orgId),
      eq(shipments.id, shipmentId))).for('update').limit(1);
    if (!shipment || shipment.status !== 'DRAFT') throw new FulfillmentHttpError(409,
      'Only a DRAFT shipment can retire a sample label.', 'UPS_SAMPLE_RETIRE_UNAVAILABLE');
    const [purchase] = await tx.select().from(upsLabelPurchases).where(and(eq(upsLabelPurchases.organizationId, orgId),
      eq(upsLabelPurchases.shipmentId, shipmentId), eq(upsLabelPurchases.id, purchaseId))).for('update').limit(1);
    if (!purchase) throw new FulfillmentHttpError(404, 'UPS purchase not found.', 'NOT_FOUND');
    const labels = await tx.select({ trackingNumber: upsPackageLabels.trackingNumber }).from(upsPackageLabels)
      .where(and(eq(upsPackageLabels.organizationId, orgId), eq(upsPackageLabels.purchaseId, purchaseId)));
    if (!isRetirableUpsSample({ status: purchase.status, environment: purchase.environment,
      providerShipmentId: purchase.providerShipmentId, trackingNumbers: labels.map(label => label.trackingNumber) }))
      throw new FulfillmentHttpError(409, 'Only a saved sandbox sample with placeholder tracking can be retired here. Investigate any real or uncertain UPS purchase before retrying.', 'UPS_SAMPLE_RETIRE_UNAVAILABLE');
    if (purchase.environment === 'unknown' && !input.evidenceReference?.trim()) throw new FulfillmentHttpError(409,
      'Record evidence that this historical sample was created in UPS test mode before retiring it.', 'UPS_SAMPLE_EVIDENCE_REQUIRED');
    if (shipment.carrierShipmentId !== purchase.providerShipmentId || !isUpsPlaceholderTracking(shipment.trackingNumber))
      throw new FulfillmentHttpError(409, 'Shipment tracking changed. Reload and investigate before retiring this sample.', 'UPS_SAMPLE_RETIRE_STALE');
    await tx.update(upsLabelPurchases).set({ status: 'SAMPLE_RETIRED', updatedAt: new Date() })
      .where(and(eq(upsLabelPurchases.organizationId, orgId), eq(upsLabelPurchases.id, purchaseId)));
    await tx.update(shipments).set({ carrier: null, serviceLevel: null, trackingNumber: null,
      carrierShipmentId: null, updatedAt: new Date() }).where(and(eq(shipments.organizationId, orgId), eq(shipments.id, shipmentId)));
    await tx.insert(fulfillmentEvents).values({ organizationId: orgId, actorUserId, entityType: 'SHIPMENT',
      entityId: shipmentId, eventType: 'SHIPMENT_UPDATED', payloadJson: { action: 'ups_sample_label_retired', purchaseId,
        recordedEnvironment: purchase.environment, reason: input.reason.trim(),
        evidenceReference: input.evidenceReference?.trim() || null, providerVoidConfirmed: false,
        carrierCreditConfirmed: false } });
    return { status: 'SAMPLE_RETIRED' as const, environment: purchase.environment };
  });
}

async function markUncertain(orgId: string, purchaseId: string, errorCode: string, evidence?: Record<string, unknown>) {
  const [purchase] = evidence ? await db.select({ providerEvidence: upsLabelPurchases.providerEvidence }).from(upsLabelPurchases)
    .where(and(eq(upsLabelPurchases.organizationId, orgId), eq(upsLabelPurchases.id, purchaseId))).limit(1) : [];
  await db.update(upsLabelPurchases).set({ status: 'UNCERTAIN', errorCode,
    ...(evidence ? { providerEvidence: { ...object(purchase?.providerEvidence), ...evidence } } : {}), updatedAt: new Date() })
    .where(and(eq(upsLabelPurchases.organizationId, orgId), eq(upsLabelPurchases.id, purchaseId),
      eq(upsLabelPurchases.status, 'REQUESTING')));
}

async function persistUpsPurchase(orgId: string, attempt: typeof upsLabelPurchases.$inferSelect,
  normalized: UpsPurchaseResult, packageIds: string[], actorUserId?: string | null, runner: Pick<typeof db, 'transaction'> = db) {
  let stage = "lock_shipment";
  try { await runner.transaction(async tx => {
    const [locked] = await tx.select({ id: shipments.id, status: shipments.status }).from(shipments).where(and(
      eq(shipments.organizationId, orgId), eq(shipments.id, attempt.shipmentId))).for('update').limit(1);
    if (!locked || locked.status !== 'DRAFT') throw new FulfillmentHttpError(409, 'Shipment changed after the UPS response. Review the attempt and shipment before recovery.', 'UPS_RECOVERY_SHIPMENT_CHANGED');
    stage = "lock_attempt";
    const [current] = await tx.select({ status: upsLabelPurchases.status }).from(upsLabelPurchases).where(and(
      eq(upsLabelPurchases.organizationId, orgId), eq(upsLabelPurchases.id, attempt.id))).for('update').limit(1);
    if (!current || !['REQUESTING', 'UNCERTAIN'].includes(current.status)) throw new FulfillmentHttpError(409, 'Purchase state changed. Refresh UPS history before another action.', 'UPS_PURCHASE_STATE_CHANGED');
    stage = "validate_packages";
    if (packageIds.length !== normalized.labels.length) throw new Error('Package count changed');
    const allPackages = await tx.select({ id: shipmentPackages.id, manualTrackingNumber: shipmentPackages.manualTrackingNumber }).from(shipmentPackages).where(and(
      eq(shipmentPackages.organizationId, orgId), eq(shipmentPackages.shipmentId, attempt.shipmentId))).orderBy(shipmentPackages.ordinal);
    const savedPackages = boxesInPurchase(allPackages, attempt.providerEvidence);
    if (savedPackages.length !== packageIds.length || savedPackages.some((pkg, i) => pkg.id !== packageIds[i] || pkg.manualTrackingNumber)) throw new Error('Packages changed');
    if (attempt.environment === 'live') await assertUnusedPackageTracking(tx, orgId, normalized.labels.map(label => ({ carrier: 'UPS', trackingNumber: label.trackingNumber })));
    stage = "load_order_links";
    const linkedOrders = await tx.select({ orderId: orders.id, shippingCents: orders.shippingCents,
      chargeDecision: orders.shippingChargeDecision }).from(shipmentOrders)
      .innerJoin(orders, and(eq(orders.id, shipmentOrders.orderId), eq(orders.organizationId, orgId)))
      .where(and(eq(shipmentOrders.organizationId, orgId), eq(shipmentOrders.shipmentId, attempt.shipmentId)));
    if (!linkedOrders.length) throw new Error('Shipment Order links changed');
    stage = "load_invoice_links";
    const linkedInvoices = await tx.select({ id: invoices.id, orderId: invoices.orderId, shippingCents: invoices.shippingCents,
      status: invoices.status }).from(invoices).where(and(eq(invoices.organizationId, orgId),
        inArray(invoices.orderId, linkedOrders.map(order => order.orderId)), ne(invoices.status, 'void')));
    stage = "save_order_links";
    await tx.insert(upsLabelPurchaseOrders).values(linkedOrders.map(order => {
      const matching = linkedInvoices.filter(invoice => invoice.orderId === order.orderId);
      const charged = matching.filter(invoice => invoice.shippingCents > 0);
      const billingInvoice = matching.length === 1 ? matching[0] : charged.length === 1 ? charged[0] : null;
      return { organizationId: orgId, purchaseId: attempt.id, orderId: order.orderId,
        customerShippingChargeCents: order.shippingCents, customerChargeDecision: order.chargeDecision,
        invoiceId: billingInvoice?.id ?? null,
        invoiceShippingCents: billingInvoice?.shippingCents ?? null,
        invoiceStatus: billingInvoice?.status ?? (matching.length > 1 ? 'multiple_live_invoices' : null) };
    }));
    const mappingRequired = packageIds.length > 1;
    stage = "save_label_artifacts";
    await tx.insert(upsPackageLabels).values(normalized.labels.map((label, i) => ({ organizationId: orgId,
      purchaseId: attempt.id, packageId: mappingRequired ? null : packageIds[i], providerResultOrdinal: i + 1,
      trackingNumber: label.trackingNumber,
      labelFormat: label.format, labelBytes: Buffer.from(label.base64, 'base64'), labelSha256: label.sha256 })));
    stage = "save_purchase";
    await tx.update(upsLabelPurchases).set({ status: mappingRequired ? 'MAPPING_REQUIRED' : 'PURCHASED',
      carrierCostCents: normalized.carrierCostCents,
      carrierCurrency: normalized.carrierCurrency, providerShipmentId: normalized.providerShipmentId,
      errorCode: null,
      providerEvidence: { ...object(attempt.providerEvidence), providerShipmentId: normalized.providerShipmentId,
        trackingNumbers: normalized.labels.map(label => label.trackingNumber) },
      purchasedAt: new Date(), updatedAt: new Date() }).where(and(eq(upsLabelPurchases.organizationId, orgId), eq(upsLabelPurchases.id, attempt.id)));
    stage = "save_shipment";
    await tx.update(shipments).set({ carrier: 'UPS', serviceLevel: attempt.serviceName,
      trackingNumber: mappingRequired ? null : normalized.labels[0].trackingNumber,
      carrierShipmentId: normalized.providerShipmentId,
      updatedAt: new Date() }).where(and(eq(shipments.organizationId, orgId), eq(shipments.id, attempt.shipmentId), eq(shipments.status, 'DRAFT')));
    stage = "save_audit";
    await tx.insert(fulfillmentEvents).values({ organizationId: orgId, actorUserId: actorUserId ?? null,
      entityType: 'SHIPMENT', entityId: attempt.shipmentId, eventType: 'SHIPMENT_UPDATED',
      payloadJson: { action: 'ups_label_purchased', purchaseId: attempt.id,
        providerShipmentId: normalized.providerShipmentId, boxMappingRequired: mappingRequired } });
  }); } catch (error) {
    const cause = object(object(error).cause ?? error);
    console.error("[ups-label] local purchase persistence failed", {
      organizationId: orgId, shipmentId: attempt.shipmentId, attemptId: attempt.id, stage,
      databaseCode: /^[A-Z0-9]{5}$/.test(String(cause.code ?? "")) ? cause.code : null,
      constraint: /^[a-zA-Z0-9_]{1,100}$/.test(String(cause.constraint ?? "")) ? cause.constraint : null,
    });
    throw error;
  }
}

export async function upsPurchaseConfirmsShipment(orgId: string, environment: string, runner: Pick<typeof db, 'select'> = db) {
  if (environment !== 'live') return false;
  const [organization] = await runner.select({ settings: organizations.settings }).from(organizations)
    .where(eq(organizations.id, orgId)).limit(1);
  return fulfillmentShippingPreferences(organization?.settings).autoConfirmLabelPurchases;
}

type ShipmentConfirmation = 'manual' | 'mapping_required' | 'needs_confirmation' | 'shipped';

export async function finishPurchasedShipment(actor: StaffOperationActor, shipmentId: string, purchaseId: string): Promise<ShipmentConfirmation> {
  const orgId = actor.organizationId;
  try {
    await withOperationalEventScope(() => db.transaction(async tx => {
      if (!await hasCurrentStaffMembership(actor, tx)) {
        throw new FulfillmentHttpError(403, 'Current staff authority required to confirm shipment.', 'FORBIDDEN');
      }
      await canonicalFulfillmentOperations.inTransaction(tx).markShipmentShipped(orgId, shipmentId, actor.userId, {
        clientRequestId: purchaseId, confirmingUpsPurchaseId: purchaseId,
      });
    }));
    return 'shipped';
  } catch {
    // A failure after the transition commits can leave only post-commit work
    // unacknowledged. The saved shipment is authoritative for this response.
    const [shipment] = await db.select({ status: shipments.status }).from(shipments)
      .where(and(eq(shipments.organizationId, orgId), eq(shipments.id, shipmentId))).limit(1).catch(() => []);
    if (shipment?.status === 'SHIPPED') return 'shipped';
    console.warn('[ups-label] Purchased label saved; shipment confirmation pending.', { shipmentId, purchaseId });
    return 'needs_confirmation';
  }
}

export async function buyUpsLabel(orgId: string, shipmentId: string, input: {
  quoteId: string;
  optionId: string;
  markShipped?: boolean;
  customerCharge?: { source: 'selected_rate'; expectedShippingCents?: number }
    | { source: 'manual'; shippingCents: number; expectedOrderUpdatedAt: string };
}, actorUserId?: string | null, beforeClaim?: (tx: StaffOperationTransaction) => Promise<void>, recordClaim?: (tx: StaffOperationTransaction, attemptId:string) => Promise<void>, actor?: StaffOperationActor) {
  // Browser retries may arrive after the rate expired or the shipment became
  // terminal. Recover only the exact recorded auto-confirmation purchase.
  const prior = input.markShipped === false ? undefined : (await purchaseHistory(orgId, shipmentId)).find(row =>
    row.autoConfirmShipment && row.quoteId === input.quoteId && row.selectedOptionId === input.optionId &&
    (row.status === 'PURCHASED' || row.status === 'MAPPING_REQUIRED'));
  if (prior) {
    const [shipment] = await db.select({ status: shipments.status }).from(shipments)
      .where(and(eq(shipments.organizationId, orgId), eq(shipments.id, shipmentId))).limit(1);
    const shipmentConfirmation: ShipmentConfirmation = shipment?.status === 'SHIPPED' ? 'shipped' :
      prior.status === 'MAPPING_REQUIRED' ? 'mapping_required' : 'needs_confirmation';
    return { attemptId: prior.id, environment: prior.environment, providerShipmentId: prior.providerShipmentId,
      transportationPayer: prior.transportationPayer, carrierCostCents: prior.carrierCostCents, carrierCurrency: prior.carrierCurrency,
      shipmentConfirmation, mappingRequired: prior.status === 'MAPPING_REQUIRED',
      labels: prior.labels.map(({ packageId, trackingNumber }) => ({ packageId, trackingNumber })) };
  }
  const details = await resolveUpsShippingContext(orgId, shipmentId);
  const credentials = await upsRateCredentials(orgId);
  if (!details.packages.length) throw new FulfillmentHttpError(409, 'All boxes already have external tracking.', 'UPS_NO_UNLABELED_PACKAGES');
  if (details.packages.length > 1 && !supportsUpsPackageReference(details.origin.country, details.destination.country))
    throw new FulfillmentHttpError(409,
      'UPS does not support the box references needed to verify labels for this route. Use separate one-box shipments.',
      'UPS_MULTI_BOX_ROUTE_UNSUPPORTED');
  const fingerprint = upsShippingFingerprint({ origin: details.origin, sender: details.sender,
    destination: details.destination, accountNumber: credentials.accountNumber, packages: details.packages, payer: details.payer,
    shipDate: details.shipment.shipDate ? new Date(details.shipment.shipDate).toISOString().slice(0, 10) : null });
  const external = details.payer.mode !== 'company';
  // Validate the carrier's payer requirements before recording a purchase attempt.
  upsTransportationCharge(credentials.accountNumber, details.payer, details.destination.country);
  const attempt = await db.transaction(async tx => {
    const [shipment] = await tx.select({ ...getTableColumns(shipments), repackSourceId: repackSourceSql, carrierSelectionRequired: carrierSelectionRequiredSql })
      .from(shipments).where(and(eq(shipments.organizationId, orgId), eq(shipments.id, shipmentId))).for('update').limit(1);
    if (!shipment || shipment.status !== 'DRAFT') throw new FulfillmentHttpError(409, 'Only a saved DRAFT shipment can purchase a label.', 'UPS_INVALID_SHIPMENT');
    assertUpsShipmentCarrier(shipment);
    if (shipment.updatedAt.getTime() !== details.shipment.updatedAt.getTime()) throw new FulfillmentHttpError(409,
      'Shipment changed. Get fresh UPS rates before purchasing.', 'UPS_RATE_STALE');
    const [active] = await tx.select({ id: upsLabelPurchases.id, status: upsLabelPurchases.status }).from(upsLabelPurchases)
      .where(and(eq(upsLabelPurchases.organizationId, orgId), eq(upsLabelPurchases.shipmentId, shipmentId),
        inArray(upsLabelPurchases.status, ['REQUESTING', 'UNCERTAIN', 'PURCHASED', 'MAPPING_REQUIRED', 'VOID_REQUESTING', 'VOID_UNCERTAIN']))).limit(1);
    if (active) throw new FulfillmentHttpError(409, 'A UPS label exists or its outcome needs investigation. Review the purchase history before another purchase.', 'UPS_PURCHASE_EXISTS');
    const [packages, links, items] = await Promise.all([
      tx.select().from(shipmentPackages).where(and(eq(shipmentPackages.organizationId, orgId), eq(shipmentPackages.shipmentId, shipmentId))).orderBy(shipmentPackages.ordinal),
      tx.select({ id: orders.id, state: orders.state, status: orders.status, canceledAt: orders.canceledAt,
        fulfillmentStatus: orders.fulfillmentStatus, shippingMethod: orders.shippingMethod,
        shippingChargeDecision: orders.shippingChargeDecision, shippingCents: orders.shippingCents }).from(shipmentOrders)
        .innerJoin(orders, eq(orders.id, shipmentOrders.orderId)).where(and(eq(shipmentOrders.organizationId, orgId),
          eq(shipmentOrders.shipmentId, shipmentId), eq(orders.organizationId, orgId)))
        .orderBy(orders.id).for('update', { of: orders }),
      tx.select().from(shipmentItems).where(and(eq(shipmentItems.organizationId, orgId), eq(shipmentItems.shipmentId, shipmentId))),
    ]);
    const currentPayer = await readShipmentUpsPayer(tx, orgId, shipmentId, links.map(link => link.id));
    if (!sameUpsPayer(currentPayer, details.payer)) throw new FulfillmentHttpError(409,
      'The UPS payer changed. Get fresh rates before buying.', 'UPS_RATE_STALE');
    const [quote] = await tx.select().from(upsShipmentRateQuotes).where(and(eq(upsShipmentRateQuotes.id, input.quoteId),
      eq(upsShipmentRateQuotes.organizationId, orgId), eq(upsShipmentRateQuotes.shipmentId, shipmentId))).limit(1);
    const rate = quote?.rates.find(item => item.optionId === input.optionId);
    if (!quote || quote.environment !== credentials.row.mode || !rate || quote.expiresAt.getTime() <= Date.now() || quote.requestFingerprint !== fingerprint) throw new FulfillmentHttpError(409,
        'UPS rates expired or shipment details changed. Get fresh rates before buying.', 'UPS_RATE_STALE');
    const boxesForUps = packages.filter(pkg => !pkg.manualTrackingNumber);
    if (boxesForUps.length !== details.packages.length || boxesForUps.some((pkg, i) => pkg.id !== details.packages[i].id ||
      Number(pkg.weightLbs) !== details.packages[i].weightLbs || Number(pkg.dimLengthIn) !== details.packages[i].lengthIn ||
      Number(pkg.dimWidthIn) !== details.packages[i].widthIn || Number(pkg.dimHeightIn) !== details.packages[i].heightIn ||
      pkg.upsPackagingType !== details.packages[i].packagingType)) throw new FulfillmentHttpError(409,
        'Saved packages changed. Get fresh UPS rates.', 'UPS_RATE_STALE');
    if (!links.length || links.some(link => link.shippingMethod === 'pickup' || (!isFulfillmentQueueEligibleOrder(link) &&
      !(shipment.repackSourceId && link.state === 'closed' && !isCanceledOrder(link)))))
      throw new FulfillmentHttpError(409, 'An associated Order is not eligible for shipping.', 'UPS_ORDER_INELIGIBLE');
    if (external && input.customerCharge?.source === 'selected_rate') throw new FulfillmentHttpError(409,
      'Customer UPS transportation cannot be added to the Invoice. Enter a separate handling charge if authorized.',
      'UPS_EXTERNAL_PAYER_CHARGE');
    if (external && links.some(link => link.shippingChargeDecision === 'ups_rate')) throw new FulfillmentHttpError(409,
      'Review the existing UPS rate-based shipping charge in Billing before buying this label.', 'SHIPPING_BILLING_REVIEW');
    const needsCharge = !external && !shipment.repackSourceId && links.some(link => link.shippingChargeDecision === 'unset');
    const override = input.customerCharge?.source === 'manual' ? input.customerCharge : null;
    const automatic = input.customerCharge?.source === 'selected_rate' ? input.customerCharge : null;
    const useSelectedRate = needsCharge && automatic &&
      credentials.row.mode === 'live' && links.length === 1 && boxesForUps.length === packages.length;
    if (needsCharge && !useSelectedRate && !override) throw new FulfillmentHttpError(409,
      'Set the customer shipping charge on each Order before buying a label. An automatic UPS charge requires a live rate for every box on a single Order.',
      'UPS_CUSTOMER_CHARGE_UNSET');
    if (override && (shipment.repackSourceId || links.length !== 1)) throw new FulfillmentHttpError(409,
      'Use the linked Order or original shipment to review the customer charge before buying the label.',
      'SHIPPING_BILLING_REVIEW');
    if (!needsCharge && !shipment.repackSourceId && links.length === 1 && automatic?.expectedShippingCents !== undefined &&
      links[0].shippingCents !== automatic.expectedShippingCents) throw new FulfillmentHttpError(409,
      'The saved customer shipping charge changed. Refresh the shipment before buying. No UPS label was requested.', 'UPS_CUSTOMER_CHARGE_STALE');
    const packageIds = new Set(packages.map(pkg => pkg.id));
    if (!items.length || items.some(item => !item.packageId || !packageIds.has(item.packageId) || item.quantity <= 0 ||
      !links.some(link => link.id === item.orderId))) throw new FulfillmentHttpError(409,
        'Allocate shipment quantities to saved packages before buying a label.', 'UPS_ALLOCATION_INCOMPLETE');
    if (shipment.repackSourceId) {
      if (credentials.row.mode !== 'live') throw new FulfillmentHttpError(409, 'A replacement for a live shipment requires live UPS labels.', 'REPACK_LIVE_LABEL_REQUIRED');
      await assertRepackAllocations(tx, orgId, shipment.repackSourceId, items, true);
      if (new Set(items.map(item => item.packageId)).size !== packages.length) {
        throw new FulfillmentHttpError(409, 'Allocate units to each replacement box before buying labels.', 'UPS_ALLOCATION_INCOMPLETE');
      }
    }
    const lineItemIds = Array.from(new Set(items.map(item => item.orderLineItemId))).sort();
    await tx.execute(sql`SELECT ${orderLineItems.id} FROM ${orderLineItems}
      WHERE ${inArray(orderLineItems.id, lineItemIds)} ORDER BY ${orderLineItems.id} FOR UPDATE`);
    const dashboard = new FulfillmentDashboardRepo(tx as any);
    const eligibility = await dashboard.listLineEligibility(orgId, { lineItemIds });
    const otherDrafts = await new ShipmentRepo(tx as any).listDraftReservationQuantities(orgId, lineItemIds, shipmentId, tx as any);
    const byLine = new Map(eligibility.map(line => [line.id, line]));
    const totals = new Map<string, number>();
    for (const item of items) {
      const line = byLine.get(item.orderLineItemId);
      if (!line || line.orderId !== item.orderId || !line.projection.requiresFulfillment) throw new FulfillmentHttpError(409,
        'Shipment contains an ineligible Order line.', 'UPS_ALLOCATION_INCOMPLETE');
      totals.set(item.orderLineItemId, (totals.get(item.orderLineItemId) ?? 0) + item.quantity);
    }
    if (Array.from(totals).some(([id, qty]) => {
      const projection = byLine.get(id)?.projection;
      return !projection || qty + (otherDrafts.get(id) ?? 0) > Math.min(projection.remainingQuantity, projection.readyWaitingQuantity) ||
        Boolean(shipment.repackSourceId && qty > projection.productionCompleteQuantity - projection.operationallyFulfilledQuantity);
    })) throw new FulfillmentHttpError(409,
      'Shipment quantities are no longer ready and unreserved. Review the draft before buying labels.', 'UPS_ALLOCATION_INCOMPLETE');
    await beforeClaim?.(tx);
    const estimateCents = cents(rate.total);
    if (estimateCents == null) throw new FulfillmentHttpError(409, 'UPS rate amount is invalid. Get fresh rates.', 'UPS_RATE_STALE');
    if (useSelectedRate || override) {
      if (!actorUserId) throw new FulfillmentHttpError(401, 'Sign in again to save the customer shipping charge.', 'SHIPPING_CHARGE_AUTH_REQUIRED');
      const handlingFeeCents = override ? 0 : await readUpsShippingHandlingFeeCents(tx, orgId);
      const charge = override ? manualCustomerShippingCharge(override.shippingCents)
        : customerShippingChargeFromUpsRate(quote.id, rate, handlingFeeCents);
      if (useSelectedRate) assertExpectedUpsCustomerCharge(automatic.expectedShippingCents, charge.shippingCents, handlingFeeCents);
      try {
        await billShipmentCustomerCharge({ organizationId: orgId, shipmentId, actorUserId, charge,
          expectedOrderUpdatedAt: override?.expectedOrderUpdatedAt }, tx);
        const [savedCharge] = await tx.select({ cents: orders.shippingCents, decision: orders.shippingChargeDecision,
          quoteId: orders.shippingChargeRateQuoteId, optionId: orders.shippingChargeRateOptionId }).from(orders)
          .where(and(eq(orders.organizationId, orgId), eq(orders.id, links[0].id)));
        if (savedCharge?.cents !== charge.shippingCents || savedCharge.decision !== charge.shippingChargeDecision ||
          savedCharge.quoteId !== charge.shippingChargeRateQuoteId || savedCharge.optionId !== charge.shippingChargeRateOptionId)
          throw new FulfillmentHttpError(409, 'Could not verify the saved customer shipping charge. Review Shipping Billing and retry.', 'SHIPPING_CHARGE_NOT_SAVED');
      } catch (error) {
        const failure = error instanceof FulfillmentHttpError ? error : methodChangeAccountingBlock(error);
        if (failure) throw new FulfillmentHttpError(failure.status, `${failure.message} No UPS label was requested.`, failure.code);
        console.error('[ups-label] customer shipping charge could not be saved', { error: error instanceof Error ? error.name : 'unknown' });
        throw new FulfillmentHttpError(500, 'Could not save the customer shipping charge. Review Shipping Billing and retry. No UPS label was requested.', 'SHIPPING_CHARGE_NOT_SAVED');
      }
      if (quote.expiresAt.getTime() <= Date.now()) throw new FulfillmentHttpError(409,
        'The UPS rate expired before the purchase was ready. Get fresh rates. No UPS label was requested.', 'UPS_RATE_STALE');
    }
    const autoConfirmShipment = await upsPurchaseConfirmsShipment(orgId, credentials.row.mode, tx);
    if (input.markShipped !== undefined && input.markShipped !== autoConfirmShipment) throw new FulfillmentHttpError(409,
      'The shipment confirmation setting changed. Reload and review the purchase action. No label was requested.', 'UPS_RATE_STALE');
    if (autoConfirmShipment) await new ShipmentRepo(tx as any).validateDispatchBeforeUpsPurchase(orgId, shipmentId, {
      packageIds: boxesForUps.map(box => box.id), externalPayer: external,
    });
    // Commit the verified charge and the durable purchase attempt before calling UPS.
    const [created] = await tx.insert(upsLabelPurchases).values({ organizationId: orgId, shipmentId, quoteId: quote.id,
      environment: credentials.row.mode,
      serviceCode: rate.serviceCode, serviceName: rate.serviceName, estimateCents, estimateCurrency: rate.currency,
      providerEvidence: { autoConfirmShipment, transportationPayer: upsPayerEvidence(details.payer), packageIds: boxesForUps.map(box => box.id), selectedQuoteOptionId: rate.optionId, selectedEstimatedArrival: rate.estimatedArrival,
        selectedEstimatedDeliveryTime: rate.estimatedDeliveryTime ?? null, selectedQuotedTotal: rate.total,
        selectedQuoteCurrency: rate.currency },
      providerTransactionId: randomUUID().replace(/-/g, ''), requestFingerprint: fingerprint,
      createdByUserId: actorUserId ?? null }).returning();
    await recordClaim?.(tx,created.id);
    return created;
  });
  // No automatic retry after this point. UPS does not document a create-shipment idempotency guarantee for transId.
  let response: Response;
  try {
    response = await fetch(`${credentials.baseUrl}/api/shipments/v2409/ship`, { method: 'POST', signal: AbortSignal.timeout(30_000),
      headers: { Authorization: `Bearer ${credentials.token}`, 'Content-Type': 'application/json', Accept: 'application/json',
        transId: attempt.providerTransactionId, transactionSrc: 'PrintersHero' },
      body: JSON.stringify(buildUpsLabelRequest({ origin: details.origin, sender: details.sender, destination: details.destination,
        accountNumber: credentials.accountNumber, payer: details.payer, serviceCode: attempt.serviceCode,
        packages: details.packages.map(pkg => ({ ...pkg,
          packageReference: details.shipment.packages.find(saved => saved.id === pkg.id)?.packageReference })) })) });
  } catch {
    await markUncertain(orgId, attempt.id, 'UPS_NETWORK_UNCERTAIN').catch(() => undefined);
    throw new FulfillmentHttpError(409, 'UPS purchase outcome is unknown. Do not buy again; inspect UPS account activity and this attempt.', 'UPS_PURCHASE_UNCERTAIN');
  }
  const body = await response.json().catch(() => null);
  if (!response.ok) {
    // These HTTP responses are explicit rejections. Everything else keeps the uncertainty lock.
    if ([400, 401, 403, 422].includes(response.status)) {
      const { code, description, affectedField } = upsProviderRateError(body, details.packages, details.payer, [
        credentials.accountNumber, credentials.token,
        ...[details.origin, details.sender, details.destination].flatMap(party =>
          [party.address1, party.address2, party.phone, party.email].filter((value): value is string => Boolean(value))),
      ]);
      const failedAt = new Date();
      const rejection: UpsPurchaseRejection = {
        httpStatus: response.status, providerCode: code, providerDescription: description,
        affectedField: response.status === 401 || (response.status === 403 && !affectedField) ? 'the UPS connection' : affectedField,
        requestReference: attempt.providerTransactionId, failedAt: failedAt.toISOString(),
      };
      const recorded = await db.transaction(async tx => {
        const [rejected] = await tx.update(upsLabelPurchases).set({
          status: 'REJECTED', errorCode: "UPS_HTTP_" + response.status, updatedAt: failedAt,
          providerEvidence: { ...object(attempt.providerEvidence), purchaseRejection: rejection },
        }).where(and(eq(upsLabelPurchases.organizationId, orgId), eq(upsLabelPurchases.id, attempt.id),
          eq(upsLabelPurchases.status, 'REQUESTING'))).returning({ id: upsLabelPurchases.id });
        if (!rejected) return false;
        await tx.update(upsShipmentRateQuotes).set({ expiresAt: failedAt }).where(and(
          eq(upsShipmentRateQuotes.organizationId, orgId), eq(upsShipmentRateQuotes.shipmentId, shipmentId),
          gt(upsShipmentRateQuotes.expiresAt, failedAt)));
        return true;
      });
      if (!recorded) throw new FulfillmentHttpError(409,
        'The UPS attempt changed before the rejection could be recorded. Review purchase history before trying again.',
        'UPS_PURCHASE_UNCERTAIN');
      throw new UpsPurchaseRejectedError(rejection);
    }
    await markUncertain(orgId, attempt.id, `UPS_HTTP_${response.status}`).catch(() => undefined);
    throw new FulfillmentHttpError(409, 'UPS purchase response is uncertain. Do not buy again; inspect the UPS account.', 'UPS_PURCHASE_UNCERTAIN');
  }
  const normalized = normalizeUpsPurchase(body, details.packages.length, external ? attempt.estimateCurrency : undefined);
  if (!normalized) {
    const results = object(object(body).ShipmentResponse).ShipmentResults;
    await markUncertain(orgId, attempt.id, 'UPS_RESPONSE_INCOMPLETE', { providerShipmentId: str(object(results).ShipmentIdentificationNumber),
      response: recoverablePurchaseResponse(body, external) }).catch(() => undefined);
    throw new FulfillmentHttpError(409, 'UPS accepted the request but tracking, cost, or labels were incomplete. Do not buy again; investigate this attempt.', 'UPS_PURCHASE_UNCERTAIN');
  }
  if (attempt.environment === 'live' && (isUpsPlaceholderTracking(normalized.providerShipmentId) ||
    normalized.labels.some(label => isUpsPlaceholderTracking(label.trackingNumber)))) {
    await markUncertain(orgId, attempt.id, 'UPS_LIVE_PLACEHOLDER_TRACKING', {
      providerShipmentId: normalized.providerShipmentId, trackingNumbers: normalized.labels.map(label => label.trackingNumber),
      response: recoverablePurchaseResponse(body, external) }).catch(() => undefined);
    throw new FulfillmentHttpError(409, 'UPS returned sample tracking from the live endpoint. Do not buy again; investigate this attempt with UPS.', 'UPS_PURCHASE_UNCERTAIN');
  }
  try {
    await persistUpsPurchase(orgId, attempt, normalized, details.packages.map(pkg => pkg.id), actorUserId);
  } catch {
    await markUncertain(orgId, attempt.id, 'LOCAL_PERSISTENCE_UNCERTAIN', { providerShipmentId: normalized.providerShipmentId,
      trackingNumbers: normalized.labels.map(label => label.trackingNumber), response: recoverablePurchaseResponse(body, external) }).catch(() => undefined);
    throw new FulfillmentHttpError(409, `UPS returned a purchased label, but local recording needs recovery. Do not buy again. Review attempt ${attempt.id} in UPS label history and recover its saved response.`, 'UPS_LOCAL_RECOVERY_REQUIRED');
  }
  const shipmentConfirmation: ShipmentConfirmation = object(attempt.providerEvidence).autoConfirmShipment !== true ? 'manual' :
    details.packages.length > 1 ? 'mapping_required' : actor ? await finishPurchasedShipment(actor, shipmentId, attempt.id) : 'needs_confirmation';
  return { attemptId: attempt.id, environment: attempt.environment, providerShipmentId: normalized.providerShipmentId, shipmentConfirmation,
    transportationPayer: upsPayerEvidence(details.payer),
    carrierCostCents: normalized.carrierCostCents, carrierCurrency: normalized.carrierCurrency,
    mappingRequired: details.packages.length > 1,
    labels: normalized.labels.map((label, i) => ({ packageId: details.packages.length === 1 ? details.packages[i].id : null,
      trackingNumber: label.trackingNumber })) };
}

/** Replays a previously captured provider response only; never calls UPS shipment creation again. */
export async function recoverRecordedUpsPurchase(orgId: string, shipmentId: string, purchaseId: string, actorUserId?: string | null,
  runner: Pick<typeof db, 'select' | 'transaction'> = db) {
  const [attempt] = await runner.select().from(upsLabelPurchases).where(and(eq(upsLabelPurchases.organizationId, orgId),
    eq(upsLabelPurchases.shipmentId, shipmentId), eq(upsLabelPurchases.id, purchaseId))).limit(1);
  if (!attempt) throw new FulfillmentHttpError(404, 'UPS attempt not found.', 'NOT_FOUND');
  if (attempt.status !== 'UNCERTAIN') throw new FulfillmentHttpError(409, 'Only an uncertain attempt can be recovered.', 'UPS_RECOVERY_UNAVAILABLE');
  const response = object(attempt.providerEvidence).response;
  const allPackages = await runner.select({ id: shipmentPackages.id }).from(shipmentPackages).where(and(
    eq(shipmentPackages.organizationId, orgId), eq(shipmentPackages.shipmentId, shipmentId))).orderBy(shipmentPackages.ordinal);
  const packages = boxesInPurchase(allPackages, attempt.providerEvidence);
  const normalized = normalizeUpsPurchase(response, packages.length,
    purchasePayerEvidence(attempt.providerEvidence).mode !== 'company' ? attempt.estimateCurrency : undefined);
  if (!normalized) throw new FulfillmentHttpError(409,
    'No complete UPS purchase response is saved. Verify this attempt in the UPS account before any replacement.', 'UPS_MANUAL_RECOVERY_REQUIRED');
  if (attempt.environment === 'live' && (isUpsPlaceholderTracking(normalized.providerShipmentId) ||
    normalized.labels.some(label => isUpsPlaceholderTracking(label.trackingNumber))))
    throw new FulfillmentHttpError(409, 'A live UPS attempt returned sample tracking. Investigate with UPS before recovery.', 'UPS_MANUAL_RECOVERY_REQUIRED');
  try { await persistUpsPurchase(orgId, attempt, normalized, packages.map(pkg => pkg.id), actorUserId, runner); }
  catch (error) {
    if (error instanceof FulfillmentHttpError) throw error;
    throw new FulfillmentHttpError(409, `Local recovery for UPS attempt ${attempt.id} is not confirmed. Refresh its history; do not buy another label. Ask an administrator to review the persistence diagnostics.`, 'UPS_LOCAL_RECOVERY_REQUIRED');
  }
  return { attemptId: attempt.id, status: packages.length > 1 ? 'MAPPING_REQUIRED' as const : 'PURCHASED' as const };
}

export async function readUpsPackageLabel(orgId: string, shipmentId: string, purchaseId: string, packageId: string) {
  const [row] = await db.select({ labelBytes: upsPackageLabels.labelBytes, labelFormat: upsPackageLabels.labelFormat,
    trackingNumber: upsPackageLabels.trackingNumber }).from(upsPackageLabels)
    .innerJoin(upsLabelPurchases, eq(upsPackageLabels.purchaseId, upsLabelPurchases.id))
    .where(and(eq(upsPackageLabels.organizationId, orgId), eq(upsLabelPurchases.organizationId, orgId),
      eq(upsLabelPurchases.id, purchaseId), eq(upsLabelPurchases.shipmentId, shipmentId), eq(upsPackageLabels.packageId, packageId))).limit(1);
  if (!row) throw new FulfillmentHttpError(404, 'UPS label not found.', 'NOT_FOUND');
  return { bytes: Buffer.from(row.labelBytes), mimeType: 'image/gif' as const, trackingNumber: row.trackingNumber };
}

/** Read an unassigned provider label without assuming UPS preserved request order. */
export async function readUpsLabelEvidence(orgId: string, shipmentId: string, purchaseId: string, labelId: string) {
  const [row] = await db.select({ labelBytes: upsPackageLabels.labelBytes,
    trackingNumber: upsPackageLabels.trackingNumber }).from(upsPackageLabels)
    .innerJoin(upsLabelPurchases, eq(upsPackageLabels.purchaseId, upsLabelPurchases.id))
    .where(and(eq(upsPackageLabels.organizationId, orgId), eq(upsLabelPurchases.organizationId, orgId),
      eq(upsLabelPurchases.id, purchaseId), eq(upsLabelPurchases.shipmentId, shipmentId),
      eq(upsPackageLabels.id, labelId))).limit(1);
  if (!row) throw new FulfillmentHttpError(404, 'UPS label not found.', 'NOT_FOUND');
  return { bytes: Buffer.from(row.labelBytes), mimeType: 'image/gif' as const, trackingNumber: row.trackingNumber };
}

export async function readUpsLabelArchive(orgId: string, shipmentId: string, purchaseId: string) {
  const [purchase] = await db.select({ status: upsLabelPurchases.status,
    environment: upsLabelPurchases.environment, providerEvidence: upsLabelPurchases.providerEvidence }).from(upsLabelPurchases).where(and(
    eq(upsLabelPurchases.organizationId, orgId), eq(upsLabelPurchases.shipmentId, shipmentId),
    eq(upsLabelPurchases.id, purchaseId))).limit(1);
  if (!purchase || purchase.status !== 'PURCHASED' || purchase.environment !== 'live')
    throw new FulfillmentHttpError(409, 'Only verified live, active UPS labels can be downloaded as a shipping set.', 'UPS_LABEL_NOT_PRINTABLE');
  const [labels, allPackages] = await Promise.all([
    db.select({ packageId: upsPackageLabels.packageId, trackingNumber: upsPackageLabels.trackingNumber,
      bytes: upsPackageLabels.labelBytes }).from(upsPackageLabels).where(and(
      eq(upsPackageLabels.organizationId, orgId), eq(upsPackageLabels.purchaseId, purchaseId))),
    db.select({ id: shipmentPackages.id, ordinal: shipmentPackages.ordinal,
      reference: shipmentPackages.packageReference }).from(shipmentPackages).where(and(
      eq(shipmentPackages.organizationId, orgId), eq(shipmentPackages.shipmentId, shipmentId))),
  ]);
  const packages = boxesInPurchase(allPackages, purchase.providerEvidence);
  const byId = new Map(packages.map(pkg => [pkg.id, pkg]));
  if (!labels.length || labels.length !== packages.length ||
    labels.some(label => !label.packageId || !byId.has(label.packageId) || isUpsPlaceholderTracking(label.trackingNumber)) ||
    new Set(labels.map(label => label.packageId)).size !== labels.length)
    throw new FulfillmentHttpError(409, 'Box labels are incomplete. Verify the mapping before downloading.', 'UPS_MAPPING_INCOMPLETE');
  return labels.map(label => ({ ...label, package: byId.get(label.packageId!)! }))
    .sort((a, b) => a.package.ordinal - b.package.ordinal);
}

export function hasCompleteUpsBoxMapping(labels: Array<{ id: string; packageId: string | null }>,
  packages: Array<{ id: string }>, assignments: Array<{ labelId: string; packageId: string }>) {
  if (labels.length < 2 || labels.length !== packages.length || assignments.length !== labels.length ||
    labels.some(label => label.packageId)) return false;
  const savedLabelIds = new Set(labels.map(label => label.id));
  const savedPackageIds = new Set(packages.map(pkg => pkg.id));
  return new Set(assignments.map(item => item.labelId)).size === labels.length &&
    new Set(assignments.map(item => item.packageId)).size === packages.length &&
    assignments.every(item => savedLabelIds.has(item.labelId) && savedPackageIds.has(item.packageId));
}

/** A completed provider purchase stays locked until every distinct label is
 * matched to one saved physical box. This operation never calls UPS. */
export async function verifyUpsPackageLabelMapping(orgId: string, shipmentId: string, purchaseId: string,
  actorUserId: string, assignments: Array<{ labelId: string; packageId: string }>, runner: Pick<typeof db,'transaction'> = db) {
  return runner.transaction(async tx => {
    const [shipment] = await tx.select({ status: shipments.status }).from(shipments).where(and(
      eq(shipments.organizationId, orgId), eq(shipments.id, shipmentId))).for('update').limit(1);
    if (shipment?.status !== 'DRAFT') throw new FulfillmentHttpError(409,
      'Only a DRAFT shipment can verify box labels.', 'UPS_MAPPING_UNAVAILABLE');
    const [purchase] = await tx.select({ status: upsLabelPurchases.status,
      providerShipmentId: upsLabelPurchases.providerShipmentId, providerEvidence: upsLabelPurchases.providerEvidence }).from(upsLabelPurchases).where(and(
      eq(upsLabelPurchases.organizationId, orgId), eq(upsLabelPurchases.shipmentId, shipmentId),
      eq(upsLabelPurchases.id, purchaseId))).for('update').limit(1);
    if (purchase?.status !== 'MAPPING_REQUIRED' || !purchase.providerShipmentId)
      throw new FulfillmentHttpError(409, 'This purchase is not awaiting box mapping.', 'UPS_MAPPING_UNAVAILABLE');
    const [labels, allPackages] = await Promise.all([
      tx.select({ id: upsPackageLabels.id, packageId: upsPackageLabels.packageId,
        trackingNumber: upsPackageLabels.trackingNumber }).from(upsPackageLabels).where(and(
        eq(upsPackageLabels.organizationId, orgId), eq(upsPackageLabels.purchaseId, purchaseId))),
      tx.select({ id: shipmentPackages.id, ordinal: shipmentPackages.ordinal }).from(shipmentPackages).where(and(
        eq(shipmentPackages.organizationId, orgId), eq(shipmentPackages.shipmentId, shipmentId))),
    ]);
    const packages = boxesInPurchase(allPackages, purchase.providerEvidence);
    if (!hasCompleteUpsBoxMapping(labels, packages, assignments))
      throw new FulfillmentHttpError(409,
        'Match every saved UPS label to one distinct box, then reload if the package set changed.', 'UPS_MAPPING_INCOMPLETE');
    for (const assignment of assignments) await tx.update(upsPackageLabels)
      .set({ packageId: assignment.packageId }).where(and(eq(upsPackageLabels.organizationId, orgId),
        eq(upsPackageLabels.purchaseId, purchaseId), eq(upsPackageLabels.id, assignment.labelId)));
    const firstPackage = [...packages].sort((a, b) => a.ordinal - b.ordinal)[0];
    const firstLabelId = assignments.find(item => item.packageId === firstPackage.id)!.labelId;
    const trackingNumber = labels.find(label => label.id === firstLabelId)!.trackingNumber;
    await tx.update(upsLabelPurchases).set({ status: 'PURCHASED', updatedAt: new Date() }).where(and(
      eq(upsLabelPurchases.organizationId, orgId), eq(upsLabelPurchases.id, purchaseId)));
    await tx.update(shipments).set({ trackingNumber, updatedAt: new Date() }).where(and(
      eq(shipments.organizationId, orgId), eq(shipments.id, shipmentId), eq(shipments.status, 'DRAFT')));
    await tx.insert(fulfillmentEvents).values({ organizationId: orgId, actorUserId,
      entityType: 'SHIPMENT', entityId: shipmentId, eventType: 'SHIPMENT_UPDATED',
      payloadJson: { action: 'ups_package_labels_mapped', purchaseId, assignments,
        providerShipmentId: purchase.providerShipmentId } });
    return { status: 'PURCHASED' as const, trackingNumber,
      autoConfirmShipment: object(purchase.providerEvidence).autoConfirmShipment === true };
  });
}

export async function voidUpsLabel(orgId: string, purchaseId: string, actorUserId?: string | null, beforeClaim?: (tx: StaffOperationTransaction) => Promise<void>, recordClaim?: (tx: StaffOperationTransaction, attemptId:string) => Promise<void>) {
  const [candidate] = await db.select().from(upsLabelPurchases).where(and(
    eq(upsLabelPurchases.organizationId, orgId), eq(upsLabelPurchases.id, purchaseId))).limit(1);
  if (!candidate) throw new FulfillmentHttpError(404, 'UPS purchase not found.', 'NOT_FOUND');
  // A repeated confirmed request needs neither a second carrier call nor fresh credentials.
  if (candidate.status === 'VOID_ACCEPTED') return { status: 'VOID_ACCEPTED', carrierCreditConfirmed: false };
  if (!['PURCHASED', 'MAPPING_REQUIRED'].includes(candidate.status)) throw new FulfillmentHttpError(409,
    'This void is pending or unresolved. Verify every label with UPS before recording cancellation; do not repeat the void request.', 'UPS_VOID_UNAVAILABLE');
  const credentials = await upsRateCredentials(orgId);
  const attempt = await db.transaction(async tx => {
    // Shipment-first lock order matches dispatch, draft edits and fulfillment reversal.
    const [shipment] = await tx.select({ status: shipments.status }).from(shipments).where(and(
      eq(shipments.organizationId, orgId), eq(shipments.id, candidate.shipmentId))).for('update').limit(1);
    if (!shipment || !['DRAFT', 'SHIPPED'].includes(shipment.status)) throw new FulfillmentHttpError(409,
      'This shipment cannot request a UPS void. Review its fulfillment history.', 'UPS_VOID_UNAVAILABLE');
    const [row] = await tx.select().from(upsLabelPurchases).where(and(eq(upsLabelPurchases.organizationId, orgId),
      eq(upsLabelPurchases.id, purchaseId))).for('update').limit(1);
    if (!row || row.shipmentId !== candidate.shipmentId) throw new FulfillmentHttpError(404, 'UPS purchase not found.', 'NOT_FOUND');
    if (row.status === 'VOID_ACCEPTED') return null;
    if (!isOriginalUpsEnvironment(row.environment, credentials.row.mode)) throw new FulfillmentHttpError(409,
      'Reconnect to the label’s original UPS environment before voiding.', 'UPS_VOID_ENVIRONMENT_MISMATCH');
    if (!['PURCHASED', 'MAPPING_REQUIRED'].includes(row.status) || !row.providerShipmentId) throw new FulfillmentHttpError(409,
      'Only a confirmed label can be voided. Resolve pending or uncertain attempts with UPS first.', 'UPS_VOID_UNAVAILABLE');
    const labels = await tx.select({ trackingNumber: upsPackageLabels.trackingNumber }).from(upsPackageLabels).where(and(
      eq(upsPackageLabels.organizationId, orgId), eq(upsPackageLabels.purchaseId, row.id)));
    if (!labels.length) throw new FulfillmentHttpError(409, 'Stored UPS label identities are missing. Contact UPS before proceeding.', 'UPS_VOID_UNAVAILABLE');
    await beforeClaim?.(tx);
    await tx.update(upsLabelPurchases).set({ status: 'VOID_REQUESTING', voidRequestedAt: new Date(),
      errorCode: null, updatedAt: new Date() }).where(eq(upsLabelPurchases.id, row.id));
    await tx.insert(fulfillmentEvents).values({ organizationId: orgId, actorUserId: actorUserId ?? null,
      entityType: 'SHIPMENT', entityId: row.shipmentId, eventType: 'SHIPMENT_UPDATED',
      payloadJson: { action: 'ups_label_void_requested', purchaseId, providerShipmentId: row.providerShipmentId } });
    await recordClaim?.(tx,row.id);
    return { ...row, trackingNumbers: labels.map(label => label.trackingNumber) };
  });
  if (!attempt) return { status: 'VOID_ACCEPTED', carrierCreditConfirmed: false };
  let httpStatus = 0;
  let body: unknown = null;
  try {
    const response = await fetch(`${credentials.baseUrl}/api/shipments/v2409/void/cancel/${encodeURIComponent(attempt.providerShipmentId!)}`,
      { method: 'DELETE', signal: AbortSignal.timeout(30_000), headers: { Authorization: `Bearer ${credentials.token}`,
        Accept: 'application/json', transId: randomUUID().replace(/-/g, ''), transactionSrc: 'PrintersHero' } });
    httpStatus = response.status;
    const text = await response.text();
    if (text.length <= 1_000_000) body = JSON.parse(text);
  } catch { /* A transport or body failure cannot prove that UPS did not void the labels. */ }
  const outcome = httpStatus && body ? classifyUpsVoidResponse(httpStatus, body, attempt.trackingNumbers) : 'UNCERTAIN';
  const evidence = { ...upsVoidEvidence(httpStatus, body), outcome, recordedAt: new Date().toISOString() };
  const uncertain = outcome === 'UNCERTAIN';
  const status = outcome === 'ACCEPTED' ? 'VOID_ACCEPTED' : uncertain ? 'VOID_UNCERTAIN' : attempt.status;
  try {
    await db.transaction(async tx => {
      const [updated] = await tx.update(upsLabelPurchases).set({ status,
        ...(outcome === 'ACCEPTED' ? { voidAcceptedAt: new Date() } : {}),
        errorCode: outcome === 'ACCEPTED' ? null : uncertain ? 'UPS_VOID_UNCERTAIN' : 'UPS_VOID_REJECTED',
        providerEvidence: { ...object(attempt.providerEvidence), voidResult: evidence,
          voidProviderCode: evidence.errorCodes[0] ?? null }, updatedAt: new Date() })
        .where(and(eq(upsLabelPurchases.organizationId, orgId), eq(upsLabelPurchases.id, purchaseId),
          eq(upsLabelPurchases.status, 'VOID_REQUESTING'))).returning({ id: upsLabelPurchases.id });
      if (!updated) throw new Error('UPS void attempt changed during recording');
      await tx.insert(fulfillmentEvents).values({ organizationId: orgId, actorUserId: actorUserId ?? null,
        entityType: 'SHIPMENT', entityId: attempt.shipmentId, eventType: 'SHIPMENT_UPDATED',
        payloadJson: { action: outcome === 'ACCEPTED' ? 'ups_label_void_accepted' : uncertain ? 'ups_label_void_outcome_uncertain' : 'ups_label_void_rejected',
          purchaseId, providerShipmentId: attempt.providerShipmentId, carrierCreditConfirmed: false, response: evidence } });
    });
  } catch {
    await db.update(upsLabelPurchases).set({ status: 'VOID_UNCERTAIN', errorCode: 'UPS_VOID_LOCAL_RECORDING_FAILED',
      providerEvidence: { ...object(attempt.providerEvidence), voidResult: evidence,
        voidProviderCode: evidence.errorCodes[0] ?? null }, updatedAt: new Date() })
      .where(and(eq(upsLabelPurchases.organizationId, orgId), eq(upsLabelPurchases.id, purchaseId),
        eq(upsLabelPurchases.status, 'VOID_REQUESTING'))).catch(() => undefined);
    throw new FulfillmentHttpError(409, 'UPS result could not be recorded. Verify every label with UPS before replacement.', 'UPS_VOID_UNCERTAIN');
  }
  if (outcome !== 'ACCEPTED') throw new FulfillmentHttpError(409, uncertain
    ? 'UPS cancellation is uncertain or only partially confirmed. Verify every tracking number in the UPS account or with UPS support before recording cancellation. Do not retry or buy a replacement yet.'
    : 'UPS did not void these labels. Review eligibility with UPS before retrying; the original labels remain recorded.',
    uncertain ? 'UPS_VOID_UNCERTAIN' : 'UPS_VOID_REJECTED');
  return { status: 'VOID_ACCEPTED', carrierCreditConfirmed: false };
}

/** Operator evidence only. Does not call UPS, refund carrier cost, or reverse fulfilled quantities. */
export async function reportExternalUpsCancellation(orgId: string, shipmentId: string, purchaseId: string,
  actorUserId: string, input: { reason: string; reference?: string | null; confirmedTrackingNumbers?: string[] }, runner: Pick<typeof db,'transaction'> = db) {
  return runner.transaction(async tx => {
    await tx.select({ id: shipments.id }).from(shipments).where(and(eq(shipments.organizationId, orgId),
      eq(shipments.id, shipmentId))).for('update').limit(1);
    const [row] = await tx.select().from(upsLabelPurchases).where(and(eq(upsLabelPurchases.organizationId, orgId),
      eq(upsLabelPurchases.shipmentId, shipmentId), eq(upsLabelPurchases.id, purchaseId))).for('update').limit(1);
    if (!row) throw new FulfillmentHttpError(404, 'UPS purchase not found.', 'NOT_FOUND');
    if (!['PURCHASED', 'MAPPING_REQUIRED', 'VOID_UNCERTAIN', 'VOID_REQUESTING'].includes(row.status)) throw new FulfillmentHttpError(409,
      'Only an active or unresolved purchased label can be reported canceled externally.', 'UPS_EXTERNAL_CANCEL_UNAVAILABLE');
    if (row.carrierCostCents == null || !row.providerShipmentId) throw new FulfillmentHttpError(409,
      'The original purchase needs carrier investigation before reporting external cancellation.', 'UPS_EXTERNAL_CANCEL_UNAVAILABLE');
    // Recording an uncertain result is an explicit carrier reconciliation, never an automatic retry.
    if (row.status === 'VOID_UNCERTAIN' || row.status === 'VOID_REQUESTING') {
      if (row.status === 'VOID_REQUESTING' && (!row.voidRequestedAt || Date.now() - row.voidRequestedAt.getTime() < 120_000)) {
        throw new FulfillmentHttpError(409, 'The UPS request is still in progress. Wait before reconciling with UPS.', 'UPS_VOID_IN_PROGRESS');
      }
      const labels = await tx.select({ trackingNumber: upsPackageLabels.trackingNumber }).from(upsPackageLabels).where(and(
        eq(upsPackageLabels.organizationId, orgId), eq(upsPackageLabels.purchaseId, purchaseId)));
      const confirmed = new Set(input.confirmedTrackingNumbers ?? []);
      if (!input.reference?.trim() || !labels.length || confirmed.size !== labels.length ||
        labels.some(label => !confirmed.has(label.trackingNumber))) throw new FulfillmentHttpError(409,
        'Verify cancellation of every tracking number with UPS and provide the UPS confirmation reference. Partial or unknown results must stay locked.', 'UPS_VOID_RECONCILIATION_REQUIRED');
    }
    const now = new Date();
    const [updated] = await tx.update(upsLabelPurchases).set({ status: 'EXTERNAL_CANCEL_REPORTED',
      externalCanceledAt: now, externalCanceledByUserId: actorUserId,
      externalCancelReason: input.reason.trim(), externalCancelReference: input.reference?.trim() || null,
      updatedAt: now }).where(and(eq(upsLabelPurchases.organizationId, orgId), eq(upsLabelPurchases.id, purchaseId)))
      .returning({ id: upsLabelPurchases.id, status: upsLabelPurchases.status });
    await tx.insert(fulfillmentEvents).values({ organizationId: orgId, actorUserId,
      entityType: 'SHIPMENT', entityId: shipmentId, eventType: 'SHIPMENT_UPDATED',
      payloadJson: { action: 'ups_external_cancellation_reported', purchaseId,
        reason: input.reason.trim(), reference: input.reference?.trim() || null,
        confirmedTrackingNumbers: input.confirmedTrackingNumbers ?? [], carrierCreditConfirmed: false } });
    return updated;
  });
}
