import { useEffect, useRef, useState } from 'react';
import { normalizeShippingCarrier } from '@shared/shippingCarrier';
import { shipmentShippingContextMismatches, type ShipmentShippingContext, type ShippingParty } from '@shared/shippingDocuments';
import { normalizeUpsAddress } from '@shared/upsAddress';
import { toFulfillmentError, type FulfillmentDetail, type ShipmentDetail, type useUpdateShipmentMutation } from './useFulfillment';

export interface ShipmentFormState {
  carrier: string;
  serviceLevel: string;
  trackingNumber: string;
  shipDate: string;
  boxCount: string;
  weight: string;
  length: string;
  width: string;
  height: string;
  packageNotes: string;
  internalNotes: string;
}

export function parseNumber(value: string | number): number | null {
  if (!String(value).trim()) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

export function invalidPackageNumber(value: string | number): boolean {
  const text = String(value).trim();
  return text !== '' && (!/^(?:\d+|\d*\.\d{1,2})$/.test(text) || !Number.isFinite(Number(text)));
}

export type PackageFields = { weight: string | number; length: string | number; width: string | number; height: string | number; notes: string };
type DraftPatch = Parameters<ReturnType<typeof useUpdateShipmentMutation>['mutateAsync']>[0];

export function toDateInput(value: string | null | undefined): string {
  if (!value) return "";
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return "";
  return parsed.toISOString().slice(0, 10);
}

export const allocationKey = (items: ShipmentDetail['items'] | NonNullable<DraftPatch['shipmentItems']>) =>
  JSON.stringify(items.filter(item => item.quantity > 0)
    .map(item => [item.orderId, item.orderLineItemId, item.packageId || null, item.quantity]).sort());

function draftReadbackMatches(saved: ShipmentDetail, patch: DraftPatch): boolean {
  if (saved.status !== 'DRAFT' || saved.carrier !== patch.carrier || saved.serviceLevel !== patch.serviceLevel ||
    saved.trackingNumber !== patch.trackingNumber || toDateInput(saved.shipDate) !== (patch.shipDate ?? '') ||
    saved.internalNotes !== patch.internalNotes) return false;
  if (patch.shippingContext && shipmentShippingContextMismatches(patch.shippingContext, saved.shippingContext ?? null).length) return false;
  return (patch.packages ?? []).every(expected => {
    const actual = saved.packages.find(pkg => pkg.id === expected.id);
    return actual && parseNumber(actual.weightLbs ?? '') === expected.weightLbs &&
      (actual.upsPackagingType ?? '02') === (expected.upsPackagingType ?? '02') &&
      parseNumber(actual.dimLengthIn ?? '') === expected.dims?.length &&
      parseNumber(actual.dimWidthIn ?? '') === expected.dims?.width &&
      parseNumber(actual.dimHeightIn ?? '') === expected.dims?.height &&
      (actual.notes ?? null) === (expected.notes ?? null);
  });
}

export const addressKey = (party: ShippingParty | null | undefined) => party ? JSON.stringify(normalizeUpsAddress(party)) : '';

type ShipmentDraftSnapshot = {
  draftKey: string;
  form: ShipmentFormState;
  shippingContext: ShipmentShippingContext | null;
  packageFieldsById: Record<string, PackageFields>;
  upsPackageTypes: Record<string, '02' | '21'>;
  draftShipmentItems: NonNullable<DraftPatch['shipmentItems']>;
  shipment: ShipmentDetail | undefined;
  hasUnsavedChanges: boolean;
  hasNonAllocationChanges: boolean;
  hasAllocationChanges: boolean;
  initializeAllocations: boolean;
  loadingOrders: boolean;
  validationErrors: ReadonlySet<string>;
  fulfillmentByOrderId: Record<string, FulfillmentDetail>;
};

// This key tracks editable inputs that invalidate a rate. Payer changes, rate
// expiry, selection and provider responses stay with the UPS actions.
export function getShipmentRateInputKey(
  { shipment, shippingContext, form, packageFieldsById, upsPackageTypes }: Pick<ShipmentDraftSnapshot,
    'shipment' | 'shippingContext' | 'form' | 'packageFieldsById' | 'upsPackageTypes'>,
  carrier: ReturnType<typeof normalizeShippingCarrier>,
  carrierSelectionRequired: boolean,
): string {
  return JSON.stringify({ shipmentId: shipment?.id, carrier, carrierSelectionRequired,
    destination: addressKey(shippingContext?.destination),
    sender: shippingContext?.blindShipping ? addressKey(shippingContext.blindSender) : null,
    packages: shipment?.packages.map((pkg, index) => [pkg.id, pkg.manualTrackingNumber ?? null, upsPackageTypes[pkg.id] ?? pkg.upsPackagingType,
      ...(index === 0 ? [form.weight, form.length, form.width, form.height]
        : [packageFieldsById[pkg.id]?.weight, packageFieldsById[pkg.id]?.length,
          packageFieldsById[pkg.id]?.width, packageFieldsById[pkg.id]?.height])]), shipDate: form.shipDate });
}

type ShipmentDraftPersistenceOptions = {
  shipmentId: string | undefined;
  mounted: { readonly current: boolean };
  upsDraftLocked: boolean;
  addingPackage: boolean;
  save: (patch: DraftPatch) => Promise<ShipmentDetail>;
  refetch: () => Promise<{ data: ShipmentDetail | undefined; isError: boolean }>;
  applySavedAllocations: (items: ShipmentDetail['items']) => void;
  setShippingContext: (context: ShipmentShippingContext | null) => void;
  setLastError: (error: { code?: string; message: string } | null) => void;
  onAcknowledged: (response: ShipmentDetail) => void | Promise<void>;
};

export function useShipmentDraftPersistence(draftState: ShipmentDraftSnapshot, options: ShipmentDraftPersistenceOptions) {
  const { shipmentId, mounted, upsDraftLocked, addingPackage, save, refetch,
    applySavedAllocations, setShippingContext, setLastError, onAcknowledged } = options;
  const { draftKey, hasUnsavedChanges, initializeAllocations, loadingOrders, shipment,
    validationErrors, fulfillmentByOrderId } = draftState;
  const [draftSaveState, setDraftSaveState] = useState<'idle' | 'saving' | 'saved' | 'failed'>('idle');
  const [initializingAllocations, setInitializingAllocations] = useState(false);
  const [draftSaveError, setDraftSaveError] = useState<string | null>(null);
  const saveInFlight = useRef<Promise<void> | null>(null);
  const savedDraftKey = useRef<string | null>(null);
  const savedEditableDraftKey = useRef<string | null>(null);
  const failedDraftKey = useRef<string | null>(null);
  const savedShipmentRevision = useRef<string | null>(null);
  const draftMutation = useRef<{ key: string; id: string } | null>(null);

  const latestDraft = useRef(draftState);
  latestDraft.current = draftState;
  useEffect(() => {
    if (failedDraftKey.current !== draftKey) {
      setDraftSaveError(null);
      setDraftSaveState(state => state === 'failed' ? 'idle' : state);
    }
  }, [draftKey]);

  const flushDraft = async (requireAllocations = false): Promise<boolean> => {
    if (!mounted.current || initializingAllocations) return false;
    if (upsDraftLocked) return !latestDraft.current.hasUnsavedChanges && (!requireAllocations || latestDraft.current.validationErrors.size === 0);
    if (saveInFlight.current) {
      try { await saveInFlight.current; } catch { return false; }
      if (latestDraft.current.draftKey === savedDraftKey.current) return !requireAllocations || latestDraft.current.validationErrors.size === 0;
      return flushDraft(requireAllocations);
    }
    const snapshot = latestDraft.current;
    const currentShipment = snapshot.shipment;
    if (!shipmentId || !currentShipment || currentShipment.status !== 'DRAFT') return false;
    if (normalizeShippingCarrier(snapshot.form.carrier) === "Other" && snapshot.form.carrier !== currentShipment.carrier) return false;
    const allocationsReady = !snapshot.loadingOrders &&
      currentShipment.orders.every(order => Boolean(snapshot.fulfillmentByOrderId[order.orderId])) &&
      snapshot.validationErrors.size === 0;
    if (!snapshot.initializeAllocations) {
      if (snapshot.draftKey === savedDraftKey.current) return !requireAllocations || allocationsReady;
      if (snapshot.draftKey === savedEditableDraftKey.current) return !requireAllocations;
    }
    if (failedDraftKey.current === snapshot.draftKey) return false;
    if (!snapshot.hasUnsavedChanges) {
      if (allocationsReady) savedDraftKey.current = snapshot.draftKey;
      else savedEditableDraftKey.current = snapshot.draftKey;
      return !requireAllocations || allocationsReady;
    }
    const packageValues: PackageFields[] = currentShipment.packages.map((pkg, index) => index === 0
      ? { weight: snapshot.form.weight, length: snapshot.form.length, width: snapshot.form.width, height: snapshot.form.height, notes: snapshot.form.packageNotes }
      : snapshot.packageFieldsById[pkg.id] ?? { weight: pkg.weightLbs ?? '', length: pkg.dimLengthIn ?? '', width: pkg.dimWidthIn ?? '', height: pkg.dimHeightIn ?? '', notes: pkg.notes ?? '' });
    if (packageValues.some(fields => [fields.weight, fields.length, fields.width, fields.height].some(invalidPackageNumber))) {
      setDraftSaveState('idle'); setDraftSaveError('Correct the package measurements before saving.');
      failedDraftKey.current = snapshot.draftKey;
      return false;
    }
    if (!allocationsReady && !snapshot.hasNonAllocationChanges) {
      savedEditableDraftKey.current = snapshot.draftKey;
      setDraftSaveState('saved');
      return !requireAllocations;
    }
    const initialize = allocationsReady && snapshot.initializeAllocations;
    const shipmentItems = allocationsReady && snapshot.hasAllocationChanges
      ? snapshot.draftShipmentItems.filter(item => item.quantity > 0) : undefined;
    const mutationId = draftMutation.current?.key === snapshot.draftKey
      ? draftMutation.current.id : crypto.randomUUID();
    draftMutation.current = { key: snapshot.draftKey, id: mutationId };
    const payload: DraftPatch = {
      expectedUpdatedAt: savedShipmentRevision.current ?? new Date(currentShipment.updatedAt).toISOString(),
      clientRequestId: mutationId,
      carrier: normalizeShippingCarrier(snapshot.form.carrier), serviceLevel: snapshot.form.serviceLevel || null,
      trackingNumber: snapshot.form.trackingNumber || null, shipDate: snapshot.form.shipDate || null,
      internalNotes: snapshot.form.internalNotes || null,
      ...(snapshot.shippingContext ? { shippingContext: snapshot.shippingContext } : {}),
      ...(initialize ? { initializeAllocations: true as const } : {}),
      packages: currentShipment.packages.map((pkg, index) => ({ id: pkg.id, upsPackagingType: snapshot.upsPackageTypes[pkg.id] ?? '02',
        weightLbs: parseNumber(packageValues[index].weight),
        dims: { length: parseNumber(packageValues[index].length), width: parseNumber(packageValues[index].width), height: parseNumber(packageValues[index].height) },
        notes: packageValues[index].notes || null })),
      ...(shipmentItems ? { shipmentItems } : {}),
    };
    const task = (async () => {
      if (initialize) setInitializingAllocations(true);
      setDraftSaveState('saving'); setDraftSaveError(null); setLastError(null);
      const response = await save(payload);
      if (!mounted.current) return;
      const refreshed = await refetch();
      if (!mounted.current) return;
      const expectedItems = initialize ? response.items : shipmentItems ?? currentShipment.items;
      if (!refreshed.data || refreshed.isError || !draftReadbackMatches(refreshed.data, payload) ||
        (initialize && !expectedItems.length) || allocationKey(expectedItems) !== allocationKey(refreshed.data.items))
        throw new Error('Could not verify the saved shipment draft. Your edits remain available for retry.');
      savedShipmentRevision.current = new Date(refreshed.data.updatedAt).toISOString();
      if (initialize || (shipmentItems && latestDraft.current.draftKey === snapshot.draftKey)) {
        applySavedAllocations(refreshed.data.items);
      }
      if (allocationsReady) savedDraftKey.current = snapshot.draftKey;
      else savedEditableDraftKey.current = snapshot.draftKey;
      failedDraftKey.current = null;
      if (latestDraft.current.shippingContext === snapshot.shippingContext && snapshot.shippingContext === null)
        setShippingContext(refreshed.data.shippingContext ?? null);
      setDraftSaveState(latestDraft.current.draftKey === snapshot.draftKey ? 'saved' : 'idle');
      await onAcknowledged(response);
    })();
    saveInFlight.current = task;
    try { await task; }
    catch (error) {
      if (!mounted.current) return false;
      const parsed = toFulfillmentError(error);
      failedDraftKey.current = snapshot.draftKey;
      setDraftSaveError(parsed.message); setDraftSaveState('failed');
      setLastError({ code: parsed.code, message: parsed.message });
      return false;
    } finally {
      if (saveInFlight.current === task) saveInFlight.current = null;
      if (initialize && mounted.current) setInitializingAllocations(false);
    }
    if (!mounted.current) return false;
    // Render the committed allocations before evaluating another autosave.
    if (initialize) return latestDraft.current.draftKey === snapshot.draftKey;
    return latestDraft.current.draftKey === snapshot.draftKey ? (!requireAllocations || allocationsReady) : flushDraft(requireAllocations);
  };

  useEffect(() => {
    if (!shipment || shipment.status !== 'DRAFT' || upsDraftLocked || addingPackage || initializingAllocations) return;
    if (!hasUnsavedChanges) {
      if (!saveInFlight.current && failedDraftKey.current !== draftKey && validationErrors.size === 0) savedDraftKey.current = draftKey;
      return;
    }
    if (failedDraftKey.current === draftKey || (!initializeAllocations && savedEditableDraftKey.current === draftKey) || saveInFlight.current) return;
    const timer = window.setTimeout(() => { void flushDraft(); }, 500);
    return () => window.clearTimeout(timer);
  }, [draftKey, hasUnsavedChanges, initializeAllocations, loadingOrders, shipment?.id, shipment?.status, fulfillmentByOrderId, upsDraftLocked, addingPackage, initializingAllocations]);

  const retryDraftSave = () => { failedDraftKey.current = null; void flushDraft(); };

  function resetDraftPersistence(revision: string) {
    savedDraftKey.current = null;
    savedEditableDraftKey.current = null;
    failedDraftKey.current = null;
    savedShipmentRevision.current = revision;
    draftMutation.current = null;
    setDraftSaveState('idle');
    setDraftSaveError(null);
  }

  return {
    flushDraft, retryDraftSave, draftSaveState, draftSaveError, initializingAllocations, resetDraftPersistence,
    reportDraftSaveError: setDraftSaveError,
    editableFieldsSaved: savedEditableDraftKey.current === draftKey,
    hasPendingDraftSave: () => saveInFlight.current !== null,
    getDraft: () => latestDraft.current,
    getSavedRevision: () => savedShipmentRevision.current,
    rememberSavedRevision: (revision: string) => { savedShipmentRevision.current = revision; },
  };
}
