import { shipmentRateBlockerText, type ShipmentRateBlocker } from "@shared/shipmentRatePageContext";
import type { UpsPurchaseRejection } from '@shared/upsPurchaseRejection';
import { ShippingCarrierField } from '@/components/orders/ShippingCarrierField';
import { allowsUpsShipping, normalizeShippingCarrier } from '@shared/shippingCarrier';
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { UpsPayerFields, upsPayerDraft, upsPayerLabel } from "@/components/orders/UpsPayerFields";
import { upsTransportationPayerInputSchema, type UpsPayerEvidence, type UpsPayerView, type UpsTransportationPayerInput } from "@shared/upsTransportationPayer";
import { UpsPurchaseRecovery } from "@/components/fulfillment/UpsPurchaseRecovery";
import { FulfillmentProductionOverride } from "@/components/fulfillment/FulfillmentProductionOverride";
import { Button } from "@/components/ui/button";
import { boxTitle, shipmentTitle } from "@/lib/shipmentDisplay";
import { useWorkspaceTitle } from "@/features/workspaces/WorkspaceTitle";
import { StockFulfillmentSummary } from "@/components/fulfillment/StockFulfillmentSummary";
import { UpsLabelVoidControl } from '@/components/fulfillment/UpsLabelVoidControl';
import { SaveCustomerShippingAddress } from "@/components/fulfillment/SaveCustomerShippingAddress";
import { PackageTrackingPanel, ReversedShipmentHistory, type HistoricalUpsPurchase, type TrackingEdit } from '@/components/fulfillment/PackageTrackingPanel';
import type { ManualPackageTracking } from '@shared/shipmentTracking';
import { Fragment, useEffect, useId, useMemo, useRef, useState } from "react";
import { useLocation, useParams } from "react-router-dom";
import {
  AlertTriangle,
  ArrowLeft,
  CheckCircle,
  Copy,
  FileText,
  Loader2,
  MapPinned,
  Truck,
  X,
} from "lucide-react";
import { useToast } from "@/hooks/use-toast";
import { apiFetchBlob } from "@/lib/queryClient";
import { FulfillmentDebugPanel } from "@/components/fulfillment/FulfillmentDebugPanel";
import { AuthenticatedArtworkThumbnail } from "@/components/artwork/AuthenticatedArtworkThumbnail";
import { AttachmentViewerDialog, type AttachmentData } from "@/components/AttachmentViewerDialog";
import { ShippingDocumentPrintDialog } from "@/components/production/ShippingDocumentPrintDialog";
import { toAttachmentViewerAttachments } from "@/lib/attachmentViewer";
import { useNavigationGuard } from "@/contexts/NavigationGuardContext";
import { fulfillmentReturnRoute } from "@/lib/fulfillmentWorkspaceMode";
import { shippingPartyAddressLines, shippingPartyValidationErrors, shipmentShippingContextMismatches, shipmentShippingContextSchema, type ShipmentShippingContext, type ShippingParty } from "@shared/shippingDocuments";
import { normalizeUpsAddress, upsAddressFormatIssues, upsCountryCode, US_STATE_OPTIONS } from "@shared/upsAddress";
import { parseCustomerShippingChargeCents, upsCustomerChargeCents } from "@shared/upsCustomerCharge";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import {
  getOrderDetails,
  invalidateFulfillment,
  getCurrentOrderDestination,
  getFulfillmentOrderDetail,
  apiCall,
  FulfillmentDetail,
  toFulfillmentError,
  useMarkShippedMutation,
  useCreateShipmentPackageMutation,
  useShipmentDetailQuery,
  useShippingDocumentSourceQuery,
  useUpdateShipmentMutation,
  useVoidShipmentMutation,
  useShipmentRepackAvailability,
  useReopenShipmentForShipping,
  type ShipmentDetail,
  type FulfillmentReadyQuantityAdjustment,
} from "@/hooks/useFulfillment";
import { formatDistanceToNowStrict } from "date-fns";
import { ROUTES } from "@/config/routes";
import { buildReferrer, toHref } from "@/lib/nav/smartBack";

interface OrderDetailLite {
  id: string;
  orderNumber: string;
  customerId?: string | null;
  customer?: { id?: string | null; companyName?: string | null } | null;
  shipToAddress1?: string | null;
  shipToAddress2?: string | null;
  shipToCity?: string | null;
  shipToState?: string | null;
  shipToPostalCode?: string | null;
  lineItems?: Array<{
    id: string;
    orderId: string;
    description?: string | null;
    quantity: number;
    product?: { name?: string | null; sku?: string | null } | null;
  }>;
}

type UpsCustomerCharge = { orderId: string; orderNumber: string | null; shippingCents: number;
  shippingChargeDecision: string; shippingChargeRateQuoteId: string | null;
  shippingChargeRateServiceCode: string | null; shippingChargeRateOptionId: string | null; updatedAt: string;
  billingStatus: 'pending' | 'invoiced' | 'no_charge' | 'review';
  billedInvoice: { id: string; displayNumber: string | null; invoiceNumber: number } | null };
type UpsLabelHistory = Omit<HistoricalUpsPurchase, 'labels'> & { packageIds?: string[] | null; autoConfirmShipment?: boolean; environment: 'unknown' | 'test' | 'live'; serviceName: string; estimateCents: number;
  estimateCurrency: string; carrierCostCents: number | null; carrierCurrency: string | null; transportationPayer?: UpsPayerEvidence;
  providerShipmentId: string | null; purchasedAt: string | null; errorCode: string | null;
  rejection?: UpsPurchaseRejection | null;
  voidProviderCode: string | null;
  canRecoverRecordedPurchase?: boolean; savedPurchaseResponseAvailable?: boolean;
  voidAcceptedAt: string | null; externalCanceledAt: string | null; externalCancelReason: string | null;
  adjustments: Array<{ id: string; kind: string; amountCents: number; currency: string; providerReference: string }>;
  labels: Array<{ id: string; packageId: string | null; providerResultOrdinal: number | null;
    trackingNumber: string; labelFormat: string }> };
type UpsAddressVerification = { status: 'verified' | 'suggested' | 'ambiguous' | 'no_match' | 'unsupported' | 'unavailable';
  message: string; normalized: ShippingParty; candidates: ShippingParty[] };
type UpsRateView = { optionId: string; serviceCode: string; serviceName: string; currency: string; total: string;
  negotiated: boolean; estimatedArrival: string | null; estimatedDeliveryTime?: string | null;
  deliveryCommitment?: 'estimated' | 'guaranteed' };
type UpsQuoteResponse = { rates: UpsRateView[]; quoteId: string;
  environment: 'test' | 'live'; expiresAt: string;
  customerShippingHandlingFeeCents?: number;
  addressVerification?: { origin: UpsAddressVerification; destination: UpsAddressVerification } };
export function matchRefreshedUpsOption(previous: UpsRateView, rates: UpsRateView[], payerChanged = false): UpsRateView | null {
  const sameService = rates.filter(rate => rate.serviceCode === previous.serviceCode &&
    (payerChanged || (rate.currency === previous.currency && rate.negotiated === previous.negotiated)));
  if (sameService.length === 1) return sameService[0];
  const sameDelivery = sameService.filter(rate => rate.estimatedArrival === previous.estimatedArrival &&
    rate.estimatedDeliveryTime === previous.estimatedDeliveryTime && rate.deliveryCommitment === previous.deliveryCommitment);
  if (sameDelivery.length === 1) return sameDelivery[0];
  if (payerChanged) return null;
  const exact = sameDelivery.filter(rate => rate.total === previous.total);
  return exact.length === 1 ? exact[0] : null;
}
const addressKey = (party: ShippingParty | null | undefined) => party ? JSON.stringify(normalizeUpsAddress(party)) : '';
// PostgreSQL JSONB does not preserve object key order. Compare the canonical,
// trimmed editable values rather than the transport representation.
const shippingContextKey = (value: ShipmentShippingContext | null) => {
  const parsed = shipmentShippingContextSchema.safeParse(value);
  return JSON.stringify(parsed.success ? parsed.data : value);
};

interface ShipmentFormState {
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

const defaultForm: ShipmentFormState = {
  carrier: "",
  serviceLevel: "",
  trackingNumber: "",
  shipDate: "",
  boxCount: "",
  weight: "",
  length: "",
  width: "",
  height: "",
  packageNotes: "",
  internalNotes: "",
};

function statusPill(status: string): string {
  const value = status.toUpperCase();
  if (value === "SHIPPED") return "bg-blue-500/10 text-blue-500 border border-blue-500/20";
  if (value === "VOIDED") return "bg-red-500/10 text-red-500 border border-red-500/20";
  return "bg-primary/20 text-primary border border-primary/30";
}

function toDateInput(value: string | null | undefined): string {
  if (!value) return "";
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return "";
  return parsed.toISOString().slice(0, 10);
}

function formatUpsDeliveryTime(value: string): string {
  if (!/^\d{4}(?:\d{2})?$/.test(value)) return value;
  const hours = Number(value.slice(0, 2)); const minutes = Number(value.slice(2, 4));
  if (hours > 23 || minutes > 59) return value;
  return `${hours % 12 || 12}:${String(minutes).padStart(2, '0')} ${hours >= 12 ? 'PM' : 'AM'}`;
}

function parseNumber(value: string | number): number | null {
  if (!String(value).trim()) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function invalidPackageNumber(value: string | number): boolean {
  const text = String(value).trim();
  return text !== '' && (!/^(?:\d+|\d*\.\d{1,2})$/.test(text) || !Number.isFinite(Number(text)));
}

type PackageFields = { weight: string | number; length: string | number; width: string | number; height: string | number; notes: string };
type DraftPatch = Parameters<ReturnType<typeof useUpdateShipmentMutation>['mutateAsync']>[0];
type UpsPurchaseBlocker = { key: string; text: string; action?: { label: string; run: () => void } };

const upsMeasurements = ['weight', 'length', 'width', 'height'] as const;

function readUpsPackages(
  packages: ShipmentDetail['packages'], form: ShipmentFormState,
  fieldsById: Record<string, PackageFields>, types: Record<string, '02' | '21'>,
) {
  return packages.flatMap((pkg, index) => {
    if (pkg.manualTrackingNumber) return [];
    const fields = index === 0 ? form : fieldsById[pkg.id] ?? {
      weight: pkg.weightLbs ?? '', length: pkg.dimLengthIn ?? '', width: pkg.dimWidthIn ?? '', height: pkg.dimHeightIn ?? '',
    };
    const invalid = upsMeasurements.filter(key => invalidPackageNumber(fields[key]) || Number(fields[key]) <= 0);
    return [{ ordinal: pkg.ordinal, invalid, body: { id: pkg.id, packagingType: types[pkg.id] ?? '02',
      weightLbs: Number(fields.weight), lengthIn: Number(fields.length), widthIn: Number(fields.width), heightIn: Number(fields.height) } }];
  });
}

const allocationKey = (items: ShipmentDetail['items'] | NonNullable<DraftPatch['shipmentItems']>) =>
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

const emptyShippingParty: ShippingParty = { name: null, company: null, address1: null, address2: null, city: null, state: null, postalCode: null, country: null, phone: null, email: null };
const partyFields: Array<[keyof ShippingParty, string]> = [["name", "Contact name"], ["company", "Company"], ["address1", "Street address"], ["address2", "Address line 2"], ["city", "City"], ["state", "State / province"], ["postalCode", "ZIP / postal code"], ["country", "Country"], ["phone", "Phone"], ["email", "Email"]];

function ShippingPartyEditorFields({ party, prefix, onChange }: { party: ShippingParty; prefix: string;
  onChange: (key: keyof ShippingParty, value: string | null) => void }) {
  const us = upsCountryCode(party.country) === 'US';
  const countryListId = `${prefix.replace(/\W/g, '-').toLowerCase()}-country-options`;
  return <><div className="grid grid-cols-1 gap-3 sm:grid-cols-2">{partyFields.map(([key, label]) => <label key={key} className="grid gap-1 text-xs font-medium">{label}
    {key === 'state' && us ? <select aria-label={`${prefix} ${label}`} className="h-9 min-w-0 rounded border border-input bg-background px-2 text-sm"
      value={normalizeUpsAddress(party).state ?? ''} onChange={event => onChange(key, event.target.value || null)}>
      <option value="">Select state or territory</option>{US_STATE_OPTIONS.map(([code, name]) => <option key={code} value={code}>{name} ({code})</option>)}
    </select> : <input aria-label={`${prefix} ${label}`} list={key === 'country' ? countryListId : undefined}
      className="h-9 min-w-0 rounded border border-input bg-background px-2 text-sm" value={party[key] ?? ''}
      onChange={event => onChange(key, event.target.value || null)} />}
  </label>)}</div><datalist id={countryListId}><option value="US">United States</option><option value="CA">Canada</option>
    <option value="GB">United Kingdom</option><option value="MX">Mexico</option><option value="PR">Puerto Rico</option></datalist>
    {upsAddressFormatIssues(party).map(issue => <p key={issue} role="alert" className="text-xs text-destructive">{issue}</p>)}
  </>;
}

type ShipmentEditorProps = {
  shipmentId?: string;
  embedded?: boolean;
  onMutationComplete?: () => void | Promise<void>;
};

export function FulfillmentShipmentEditor(props: ShipmentEditorProps) {
  const { shipmentId: routeShipmentId } = useParams<{ shipmentId: string }>();
  const shipmentId = props.shipmentId ?? routeShipmentId;
  // A different record owns a different form, acknowledgement and in-flight save.
  return <ShipmentEditor key={shipmentId} {...props} shipmentId={shipmentId} />;
}

function ShipmentEditor({
  shipmentId: embeddedShipmentId,
  embedded = false,
  onMutationComplete,
}: ShipmentEditorProps) {
  const { toast } = useToast();
  const { guardedNavigate: navigate, registerGuard, notifyGuardChanged } = useNavigationGuard();
  const shipmentId = embeddedShipmentId;
  const location = useLocation();

  const [form, setForm] = useState<ShipmentFormState>(defaultForm);
  const [splitQuantities, setSplitQuantities] = useState<Record<string, number>>({});
  const [splitQuantityInputs, setSplitQuantityInputs] = useState<Record<string, string>>({});
  const [splitPackagesById, setSplitPackagesById] = useState<Record<string, string>>({});
  const [newSplitRows, setNewSplitRows] = useState<Array<{ id: string; orderLineItemId: string;
    packageId: string; quantity: number }>>([]);
  const [allocatedByLineItemId, setAllocatedByLineItemId] = useState<Record<string, number>>({});
  const [allocationInputByLineItemId, setAllocationInputByLineItemId] = useState<Record<string, string>>({});
  const [readyQuantityInput, setReadyQuantityInput] = useState<Record<string, string>>({});
  const [readyReasonInput, setReadyReasonInput] = useState<Record<string, string>>({});
  const [readyPendingLineId, setReadyPendingLineId] = useState<string | null>(null);
  const [readyErrorByLineId, setReadyErrorByLineId] = useState<Record<string, string>>({});
  const readyReviews = useRef<Record<string, { orderId: string; expected: number; maximum: number }>>({});
  const readyRequests = useRef<Record<string, FulfillmentReadyQuantityAdjustment>>({});
  const [readyRetryByLineId, setReadyRetryByLineId] = useState<Record<string, boolean>>({});
  const [readyReviewRequired, setReadyReviewRequired] = useState<Record<string, boolean>>({});
  const [packageByLineItemId, setPackageByLineItemId] = useState<Record<string, string>>({});
  const [packageFieldsById, setPackageFieldsById] = useState<Record<string, { weight: string | number; length: string | number; width: string | number; height: string | number; notes: string }>>({});
  const [ordersById, setOrdersById] = useState<Record<string, OrderDetailLite>>({});
  const [fulfillmentByOrderId, setFulfillmentByOrderId] = useState<Record<string, FulfillmentDetail>>({});
  const [loadingOrders, setLoadingOrders] = useState(false);
  const [lastResponse, setLastResponse] = useState<unknown>(null);
  const [lastError, setLastError] = useState<{ code?: string; message?: string } | null>(null);
  const [splitMode, setSplitMode] = useState(false);
  const [addingPackage, setAddingPackage] = useState(false);
  const packageAddInFlight = useRef(false);
  const [repackOpen, setRepackOpen] = useState(false);
  const [repackReason, setRepackReason] = useState("");
  const [repackConfirmed, setRepackConfirmed] = useState(false);
  const [repackError, setRepackError] = useState<string | null>(null);
  const [trackingEdits, setTrackingEdits] = useState<Record<string, TrackingEdit>>({});
  const trackingDirty = Object.keys(trackingEdits).length > 0;
  const [trackingBusy, setTrackingBusy] = useState(false);
  const trackingSaveRequest = useRef<{ key: string; body: { expectedUpdatedAt: string; clientRequestId: string; packages: ManualPackageTracking[] } } | null>(null);
  const [predecessor, setPredecessor] = useState<{ shipment?: ShipmentDetail; purchases: UpsLabelHistory[]; loading: boolean; error: boolean }>(
    { purchases: [], loading: false, error: false },
  );
  const repackInFlight = useRef(false);
  const [shippingContext, setShippingContext] = useState<ShipmentShippingContext | null>(null);
  const [upsPackageTypes, setUpsPackageTypes] = useState<Record<string, '02' | '21'>>({});
  const [payerEdit, setPayerEdit] = useState<{ shipmentId: string; draft: UpsTransportationPayerInput | "choose" } | null>(null);
  const payerDraft = payerEdit?.shipmentId === shipmentId ? payerEdit?.draft ?? null : null;
  const setPayerDraft = (draft: UpsTransportationPayerInput | "choose" | null) =>
    setPayerEdit(draft && shipmentId ? { shipmentId, draft } : null);
  const [payerSaving, setPayerSaving] = useState(false);
  const payerSaveInFlight = useRef(false);
  const [payerError, setPayerError] = useState<string | null>(null);
  const [upsRates, setUpsRates] = useState<UpsRateView[] | null>(null);
  const [upsQuoteId, setUpsQuoteId] = useState<string | null>(null);
  const [upsQuoteExpiresAt, setUpsQuoteExpiresAt] = useState<string | null>(null);
  const [quoteClock, setQuoteClock] = useState(Date.now());
  const [originBusinessDate, setOriginBusinessDate] = useState<string | null>(null);
  const [destinationVerification, setDestinationVerification] = useState<{ key: string; result: UpsAddressVerification } | null>(null);
  const [originVerification, setOriginVerification] = useState<UpsAddressVerification | null>(null);
  const [verifyingDestination, setVerifyingDestination] = useState(false);
  const [upsEnvironment, setUpsEnvironment] = useState<'test' | 'live' | null>(null);
  const [upsCustomerCharges, setUpsCustomerCharges] = useState<UpsCustomerCharge[]>([]);
  const [customerShippingHandlingFeeCents, setCustomerShippingHandlingFeeCents] = useState(0);
  const [upsLabelHistory, setUpsLabelHistory] = useState<UpsLabelHistory[]>([]);
  const [upsStateLoaded, setUpsStateLoaded] = useState(false);
  const [upsStateError, setUpsStateError] = useState<string | null>(null);
  const [upsPurchaseError, setUpsPurchaseError] = useState<string | null>(null);
  const upsPurchaseInFlight = useRef(false);
  const upsBlockerId = useId();
  const customerChargeField = useRef<HTMLInputElement>(null);
  const shippingAddressSection = useRef<HTMLElement>(null);
  const shipmentPackagesSection = useRef<HTMLDivElement>(null);
  const packingSection = useRef<HTMLDivElement>(null);
  const upsLabelHistorySection = useRef<HTMLElement>(null);
  const [orderReadRetry, setOrderReadRetry] = useState(0);
  const [upsActionPending, setUpsActionPending] = useState(false);
  const [upsChargePending, setUpsChargePending] = useState(false);
  const [customerChargeInput, setCustomerChargeInput] = useState<string | null>(null);
  const billingInFlight = useRef(false);
  const [upsActionError, setUpsActionError] = useState<string | null>(null);
  const [upsActionMessage, setUpsActionMessage] = useState<string | null>(null);
  const [boxByUpsLabelId, setBoxByUpsLabelId] = useState<Record<string, string>>({});
  const [boxMappingConfirmed, setBoxMappingConfirmed] = useState(false);
  const [externalCancelPurchaseId, setExternalCancelPurchaseId] = useState<string | null>(null);
  const [externalCancelReason, setExternalCancelReason] = useState('');
  const [externalCancelReference, setExternalCancelReference] = useState('');
  const [retireSamplePurchaseId, setRetireSamplePurchaseId] = useState<string | null>(null);
  const [retireSampleReason, setRetireSampleReason] = useState('');
  const [retireSampleEvidence, setRetireSampleEvidence] = useState('');
  const [carrierAdjustmentPurchaseId, setCarrierAdjustmentPurchaseId] = useState<string | null>(null);
  const [carrierAdjustmentKind, setCarrierAdjustmentKind] = useState<'CONFIRMED_CREDIT' | 'CARRIER_ADJUSTMENT'>('CONFIRMED_CREDIT');
  const [carrierAdjustmentAmount, setCarrierAdjustmentAmount] = useState('');
  const [carrierAdjustmentReference, setCarrierAdjustmentReference] = useState('');
  const [upsLabelPreview, setUpsLabelPreview] = useState<{ url: string; trackingNumber: string; printable: boolean } | null>(null);
  const [upsRateError, setUpsRateError] = useState<string | null>(null);
  const [upsRatesLoading, setUpsRatesLoading] = useState(false);
  const [upsRatesStale, setUpsRatesStale] = useState(false);
  const [selectedUpsOptionId, setSelectedUpsOptionId] = useState<string | null>(null);
  const selectedUpsRate = upsRates?.find(rate => rate.optionId === selectedUpsOptionId) ?? null;
  const singleCustomerCharge = upsCustomerCharges.length === 1 ? upsCustomerCharges[0] : null;
  const upsRequestInFlight = useRef(false);
  const upsRatePresented = useRef(false);
  const upsRateEpoch = useRef(0);
  const upsRateKeyRef = useRef('');
  const upsPayerKeyRef = useRef<string | undefined>(undefined);
  const payerRatePreference = useRef<{ shipmentId: string; rate: UpsRateView } | null>(null);
  const [upsRateSelectionNotice, setUpsRateSelectionNotice] = useState<string | null>(null);
  const customSenderDraft = useRef<ShippingParty | null>(null);
  const [editingDestination, setEditingDestination] = useState(false);
  const [editingSender, setEditingSender] = useState(false);
  const [loadingOrderDestination, setLoadingOrderDestination] = useState(false);
  const [artworkViewer, setArtworkViewer] = useState<{ attachments: AttachmentData[]; initialIndex: number } | null>(null);
  const hydratedShipmentId = useRef<string | null>(null);
  const defaultedShipDateId = useRef<string | null>(null);
  const [draftSaveState, setDraftSaveState] = useState<'idle' | 'saving' | 'saved' | 'failed'>('idle');
  const [initializingAllocations, setInitializingAllocations] = useState(false);
  const [draftSaveError, setDraftSaveError] = useState<string | null>(null);
  const saveInFlight = useRef<Promise<void> | null>(null);
  const savedDraftKey = useRef<string | null>(null);
  const savedEditableDraftKey = useRef<string | null>(null);
  const failedDraftKey = useRef<string | null>(null);
  const savedShipmentRevision = useRef<string | null>(null);
  const draftMutation = useRef<{ key: string; id: string } | null>(null);
  const mounted = useRef(true);
  const dispatchInFlight = useRef(false);
  const [dispatchPending, setDispatchPending] = useState(false);
  const previousServerShipment = useRef<ShipmentDetail | null>(null);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  const debugEnabled = useMemo(() => new URLSearchParams(location.search).get("debug") === "1", [location.search]);

  const shipmentQuery = useShipmentDetailQuery(shipmentId);
  const updateShipment = useUpdateShipmentMutation(shipmentId || "");
  const markShipped = useMarkShippedMutation(shipmentId || "");
  const voidShipment = useVoidShipmentMutation(shipmentId || "");
  const reopenForShipping = useReopenShipmentForShipping(shipmentId);
  const createPackage = useCreateShipmentPackageMutation(shipmentId || "");

  const shipment = shipmentQuery.data;
  const selectedCarrier = normalizeShippingCarrier(form.carrier);
  const carrierSelectionRequired = !!shipment?.carrierSelectionRequired && selectedCarrier === null;
  const carrierNameRequired = selectedCarrier === "Other" && form.carrier !== shipment?.carrier;
  const upsCarrierPermitted = !carrierSelectionRequired && allowsUpsShipping(selectedCarrier);
  const queryClient = useQueryClient();
  const upsPayerPath = `/api/fulfillment/shipments/${shipmentId}/ups-payer`;
  const upsPayerQueryKey = ["shipment-ups-payer", shipmentId];
  const upsPayerQuery = useQuery({
    queryKey: upsPayerQueryKey,
    queryFn: ({ signal }) => apiCall<UpsPayerView>(upsPayerPath, { signal }),
    enabled: !!shipmentId && shipment?.status === 'DRAFT' && upsCarrierPermitted,
  });
  const upsPayer = upsPayerQuery.data;
  const pinnedPayer = upsLabelHistory.find(row => row.status === 'PURCHASED')?.transportationPayer;
  const visiblePayer = shipment?.status === 'DRAFT' ? (upsCarrierPermitted ? upsPayer : undefined) : pinnedPayer;
  const externalPayer = visiblePayer?.mode === 'third_party' || visiblePayer?.mode === 'receiver';
  const payerBlocksUps = !upsPayer || upsPayer.mode === 'conflict' || upsPayerQuery.isError || payerDraft !== null || payerSaving;
  useWorkspaceTitle(embedded ? undefined : shipment
    ? shipment.shipmentReference || shipmentTitle(shipment.scope, null, shipment.orders.map(order => order.orderNumber))
    : shipmentQuery.isLoading ? "Loading Shipment" : "Shipment unavailable");
  const copyReference = async (reference: string) => {
    try {
      await navigator.clipboard.writeText(reference);
      toast({ title: 'Reference copied' });
    } catch {
      toast({ title: 'Copy unavailable', description: 'Select the reference and copy it manually.' });
    }
  };
  const isReplacement = Boolean(shipment?.repackSourceId);
  const isReversed = shipment?.reversal?.originalShipmentId === shipment?.id && shipment?.status === 'VOIDED';
  const hasManualTracking = Boolean(shipment?.packages.some(pkg => pkg.manualTrackingNumber));
  const editableCustomerCharge = !isReplacement && singleCustomerCharge &&
    ['pending', 'no_charge'].includes(singleCustomerCharge.billingStatus) ? singleCustomerCharge : null;
  const eligibleRateChargeCents = upsCarrierPermitted && upsPayer?.mode === 'company' && shipment?.status === 'DRAFT' && upsEnvironment === 'live' && !hasManualTracking &&
    editableCustomerCharge && selectedUpsRate && upsQuoteId && !upsRatesStale
    ? upsCustomerChargeCents(selectedUpsRate, customerShippingHandlingFeeCents) : null;
  const selectedRateChargeCents = editableCustomerCharge?.shippingChargeDecision === 'unset' ? eligibleRateChargeCents : null;
  const savedChargeCents = singleCustomerCharge && singleCustomerCharge.shippingChargeDecision !== 'unset'
    ? singleCustomerCharge.shippingCents : null;
  const shownChargeCents = selectedRateChargeCents ?? savedChargeCents ?? (externalPayer ? 0 : null);
  const chargeInput = customerChargeInput ?? (shownChargeCents !== null ? (shownChargeCents / 100).toFixed(2) : '');
  const chargeCents = parseCustomerShippingChargeCents(chargeInput.trim());
  const editedCharge = Boolean(editableCustomerCharge && customerChargeInput !== null &&
    (savedChargeCents === null || chargeCents !== savedChargeCents));
  const useAutomaticCharge = !editedCharge && selectedRateChargeCents !== null;
  const editedChargeReady = editedCharge && chargeCents !== null;
  const applySavedAllocations = (items: ShipmentDetail["items"]) => {
    const quantities: Record<string, number> = {};
    const packages: Record<string, string> = {};
    for (const item of items) {
      quantities[item.orderLineItemId] = (quantities[item.orderLineItemId] ?? 0) + item.quantity;
      if (item.packageId) packages[item.orderLineItemId] = item.packageId;
    }
    setAllocatedByLineItemId(quantities);
    setAllocationInputByLineItemId(Object.fromEntries(Object.entries(quantities).map(([id, quantity]) => [id, String(quantity)])));
    setPackageByLineItemId(packages);
    setNewSplitRows([]);
    setSplitQuantities({});
    setSplitQuantityInputs({});
    setSplitPackagesById({});
  };

  useEffect(() => {
    const originalId = shipment?.repackSourceId;
    if (!originalId || isReversed) return;
    let canceled = false;
    setPredecessor({ purchases: [], loading: true, error: false });
    Promise.all([
      apiCall<ShipmentDetail>(`/api/fulfillment/shipments/${originalId}`),
      apiCall<UpsLabelHistory[]>(`/api/fulfillment/shipments/${originalId}/ups-labels`),
    ]).then(([original, purchases]) => {
      if (!canceled) setPredecessor({ shipment: original, purchases, loading: false, error: false });
    }).catch(() => { if (!canceled) setPredecessor({ purchases: [], loading: false, error: true }); });
    return () => { canceled = true; };
  }, [shipment?.repackSourceId, isReversed]);
  const canReviewRepack = Boolean(shipment && ['SHIPPED', 'VOIDED'].includes(shipment.status) &&
    shipment.orders.some(order => fulfillmentByOrderId[order.orderId]?.permissions?.canReverseTerminalFulfillment));
  const repackAvailability = useShipmentRepackAvailability(shipmentId, canReviewRepack);
  const acceptCarrierReadback = (saved: ShipmentDetail | undefined) => {
    if (!mounted.current || !saved || saved.id !== shipmentId) return;
    savedShipmentRevision.current = new Date(saved.updatedAt).toISOString();
    setForm(previous => ({ ...previous, carrier: saved.carrier ?? '',
      serviceLevel: saved.serviceLevel ?? '', trackingNumber: saved.trackingNumber ?? '' }));
  };
  const upsActivePurchase = upsLabelHistory.find(row => ['REQUESTING', 'UNCERTAIN', 'PURCHASED', 'MAPPING_REQUIRED', 'VOID_REQUESTING', 'VOID_UNCERTAIN'].includes(row.status));
  const upsDraftLocked = upsActionPending || !!upsActivePurchase;
  const refreshUpsState = async (id: string) => {
    const [charges, history] = await Promise.all([
      apiCall<UpsCustomerCharge[]>(`/api/fulfillment/shipments/${id}/ups-customer-charges`),
      apiCall<UpsLabelHistory[]>(`/api/fulfillment/shipments/${id}/ups-labels`),
    ]);
    setUpsCustomerCharges(charges); setUpsLabelHistory(history); setUpsStateError(null); setUpsStateLoaded(true);
  };
  const reloadUpsState = async (id: string) => {
    setUpsStateError(null);
    setUpsStateLoaded(false);
    try { await refreshUpsState(id); }
    catch (error) { setUpsStateError(toFulfillmentError(error).message); }
  };
  useEffect(() => {
    if (!shipment?.id) return;
    let canceled = false;
    setUpsStateLoaded(false);
    setUpsStateError(null);
    Promise.all([
      apiCall<UpsCustomerCharge[]>(`/api/fulfillment/shipments/${shipment.id}/ups-customer-charges`),
      apiCall<UpsLabelHistory[]>(`/api/fulfillment/shipments/${shipment.id}/ups-labels`),
    ]).then(([charges, history]) => { if (!canceled) { setUpsCustomerCharges(charges); setUpsLabelHistory(history); setUpsStateLoaded(true); } })
      .catch(error => { if (!canceled) setUpsStateError(toFulfillmentError(error).message); });
    return () => { canceled = true; };
  }, [shipment?.id]);
  useEffect(() => { let canceled = false;
    apiCall<{ mode: 'test' | 'live'; businessDate?: string }>('/api/fulfillment/ups-environment')
      .then(result => { if (!canceled) { setUpsEnvironment(result.mode); setOriginBusinessDate(result.businessDate ?? null); } }).catch(() => undefined);
    return () => { canceled = true; };
  }, []);
  useEffect(() => { const timer = window.setInterval(() => setQuoteClock(Date.now()), 30_000); return () => window.clearInterval(timer); }, []);
  useEffect(() => () => { if (upsLabelPreview) URL.revokeObjectURL(upsLabelPreview.url); }, [upsLabelPreview]);
  const documentSourceQuery = useShippingDocumentSourceQuery(shipmentId);

  useEffect(() => {
    if (!shipment) return;
    const previous = previousServerShipment.current;
    previousServerShipment.current = shipment;
    if (hydratedShipmentId.current === shipment.id) {
      // A label purchase can populate carrier fields without a draft save. Adopt
      // server changes only where the operator has not edited that same field.
      if (previous) setForm(current => {
        const next = { ...current };
        for (const field of ['carrier', 'serviceLevel', 'trackingNumber'] as const) {
          if (current[field] === (previous[field] ?? '')) next[field] = shipment[field] ?? '';
        }
        return next;
      });
      // A fresh read can carry allocations initialized by another view of this pending draft.
      const existingBoxId = previous?.packages[0]?.id;
      const initializedRemotely = previous?.status === 'DRAFT' && shipment.status === 'DRAFT' &&
        previous.canInitializeAllocations === true && previous.items.length === 0 && previous.packages.length === 1 &&
        shipment.canInitializeAllocations !== true && shipment.packages.length === 1 && shipment.packages[0].id === existingBoxId &&
        shipment.items.length > 0 && shipment.items.every(item => item.quantity > 0 && item.packageId === existingBoxId);
      if (initializedRemotely && !saveInFlight.current && !addingPackage && !updateShipment.isPending &&
        Object.keys(allocationInputByLineItemId).length === 0 && Object.keys(packageByLineItemId).length === 0 &&
        newSplitRows.length === 0 && Object.keys(splitQuantityInputs).length === 0 && Object.keys(splitPackagesById).length === 0) {
        applySavedAllocations(shipment.items);
        // Keep the original revision if other editable fields still differ from this read.
        if (!latestDraft.current.hasNonAllocationChanges) savedShipmentRevision.current = new Date(shipment.updatedAt).toISOString();
      }
      return;
    }
    hydratedShipmentId.current = shipment.id;
    savedDraftKey.current = null;
    savedEditableDraftKey.current = null;
    failedDraftKey.current = null;
    savedShipmentRevision.current = new Date(shipment.updatedAt).toISOString();
    draftMutation.current = null;
    setDraftSaveState('idle');
    setDraftSaveError(null);
    setShippingContext(shipment.shippingContext ?? null);
    customSenderDraft.current = shipment.shippingContext?.blindSenderSource === "ordering_customer" ? null : shipment.shippingContext?.blindSender ?? null;
    setEditingDestination(false);
    setEditingSender(false);
    setArtworkViewer(null);
    const defaultPackage = shipment.packages[0];
    const nextForm: ShipmentFormState = {
      carrier: shipment.carrier ?? "",
      serviceLevel: shipment.serviceLevel ?? "",
      trackingNumber: shipment.trackingNumber ?? "",
      shipDate: toDateInput(shipment.shipDate),
      boxCount: shipment.boxCount == null ? "" : String(shipment.boxCount),
      weight: defaultPackage?.weightLbs ?? shipment.weightLbs ?? "",
      length: defaultPackage?.dimLengthIn ?? shipment.dimLengthIn ?? "",
      width: defaultPackage?.dimWidthIn ?? shipment.dimWidthIn ?? "",
      height: defaultPackage?.dimHeightIn ?? shipment.dimHeightIn ?? "",
      packageNotes: defaultPackage?.notes ?? "",
      internalNotes: shipment.internalNotes ?? "",
    };
    setForm(nextForm);

    applySavedAllocations(shipment.items);
    setPackageFieldsById(Object.fromEntries(shipment.packages.map((pkg) => [pkg.id, {
      weight: pkg.weightLbs ?? "",
      length: pkg.dimLengthIn ?? "",
      width: pkg.dimWidthIn ?? "",
      height: pkg.dimHeightIn ?? "",
      notes: pkg.notes ?? "",
    }])));
    setUpsPackageTypes(Object.fromEntries(shipment.packages.map(pkg => [pkg.id, pkg.upsPackagingType ?? '02'])));
  }, [shipment]);
  useEffect(() => {
    if (!shipment || shipment.status !== 'DRAFT' || !originBusinessDate ||
      hydratedShipmentId.current !== shipment.id || defaultedShipDateId.current === shipment.id) return;
    defaultedShipDateId.current = shipment.id;
    if (!shipment.shipDate) setForm(previous => previous.shipDate ? previous : { ...previous, shipDate: originBusinessDate });
  }, [shipment?.id, shipment?.status, shipment?.shipDate, originBusinessDate]);

  const shipmentOrderIdsKey = JSON.stringify(shipment?.orders.map(order => order.orderId).sort() ?? []);
  useEffect(() => {
    if (!shipment?.orders?.length) return;

    let cancelled = false;
    setLoadingOrders(true);

    Promise.all(shipment.orders.map(async (orderRef) => Promise.all([
      getOrderDetails(orderRef.orderId),
      getFulfillmentOrderDetail(orderRef.orderId),
    ])))
      .then((results) => {
        if (cancelled) return;
        const map: Record<string, OrderDetailLite> = {};
        const fulfillmentMap: Record<string, FulfillmentDetail> = {};
        results.forEach(([order, fulfillment]) => {
          map[String(order.id)] = order as OrderDetailLite;
          fulfillmentMap[String(order.id)] = fulfillment;
        });
        setOrdersById(map);
        setFulfillmentByOrderId(fulfillmentMap);
      })
      .catch((error) => {
        if (cancelled) return;
        const parsed = toFulfillmentError(error);
        setLastError({ code: parsed.code, message: parsed.message });
      })
      .finally(() => {
        if (!cancelled) setLoadingOrders(false);
      });

    return () => {
      cancelled = true;
    };
  }, [shipmentOrderIdsKey, shipment?.status, orderReadRetry]);

  const lineItemsByOrder = useMemo(() => {
    if (!shipment) return [] as Array<{
      orderId: string;
      orderNumber: string;
      customerName: string;
      lineItems: Array<{
        id: string;
        label: string;
        sku: string;
        orderedQty: number;
        remainingQty: number;
        production: FulfillmentDetail["lineItems"][number]["production"];
        size: string | null;
        material: string | null;
        options: string[];
        artwork: FulfillmentDetail["lineItems"][number]["artwork"];
      }>;
    }>;

    return shipment.orders.map((orderRef) => {
      const order = ordersById[orderRef.orderId];
      const fulfillment = fulfillmentByOrderId[orderRef.orderId];
      const lineItems = (fulfillment?.lineItems ?? []).map((li) => ({
        id: li.id,
        label: li.productName || li.description || "Line Item",
        sku: "--",
        orderedQty: li.production.orderedQuantity,
        remainingQty: li.production.remainingQuantity,
        production: li.production,
        size: li.size,
        material: li.materialName,
        options: li.optionSummary ?? [],
        artwork: [...(li.artwork ?? [])].filter(file => file.source === "canonical" && !!file.fileRecordId).sort((a, b) => {
          const roles = ["modified_production", "production", "customer_source"];
          const rank = (role: string | null) => roles.includes(role || "") ? roles.indexOf(role!) : roles.length;
          return rank(a.role) - rank(b.role);
        }),
      }));

      return {
        orderId: orderRef.orderId,
        orderNumber: orderRef.orderNumber,
        customerName: order?.customer?.companyName || orderRef.customerName || "Unknown Customer",
        lineItems,
      };
    });
  }, [fulfillmentByOrderId, ordersById, shipment]);

  const destination = shipment?.status === "DRAFT" ? shippingContext?.destination : shipment?.documentSnapshot?.destination ?? shipment?.shippingContext?.destination;
  const blindShipping = shipment?.status === "DRAFT" ? shippingContext?.blindShipping : shipment?.documentSnapshot?.blindShipping ?? shipment?.shippingContext?.blindShipping;
  const sender = blindShipping
    ? (shipment?.status === "DRAFT" ? shippingContext?.blindSender : shipment?.documentSnapshot?.sender ?? shipment?.shippingContext?.blindSender)
    : shipment?.documentSnapshot?.sender ?? (documentSourceQuery.data?.blindShipping ? undefined : documentSourceQuery.data?.sender);
  const missingDestination = destination ? shippingPartyValidationErrors(destination) : ["shipping destination"];
  const missingBlindSender = blindShipping ? sender ? shippingPartyValidationErrors(sender) : ["alternate sender"] : [];

  const draftShipmentItems = useMemo(() => lineItemsByOrder.flatMap(group =>
    group.lineItems.flatMap(item => {
      const existing = shipment?.items.filter(allocation => allocation.orderLineItemId === item.id) ?? [];
      const added = newSplitRows.filter(row => row.orderLineItemId === item.id);
      if (existing.length <= 1 && added.length === 0) return [{ orderId: group.orderId,
        orderLineItemId: item.id, quantity: Number(allocatedByLineItemId[item.id] || 0),
        packageId: (packageByLineItemId[item.id] ?? (existing.length === 0 ? shipment?.packages[0]?.id : null)) || null }];
      const saved = existing.map(allocation => ({ orderId: group.orderId, orderLineItemId: item.id,
        quantity: splitQuantities[allocation.id] ?? (existing.length === 1
          ? Number(allocatedByLineItemId[item.id] || 0) : allocation.quantity),
        packageId: splitPackagesById[allocation.id] ?? allocation.packageId }));
      return [...saved, ...added.map(row => ({ orderId: group.orderId, orderLineItemId: item.id,
        quantity: row.quantity, packageId: row.packageId }))];
    }),
  ), [lineItemsByOrder, shipment?.items, shipment?.packages, splitQuantities, splitPackagesById,
    newSplitRows, allocatedByLineItemId, packageByLineItemId]);

  const availabilityByLineItemId = useMemo(() => new Map(
    (shipment?.lineAvailability ?? []).map(line => [line.orderLineItemId, line]),
  ), [shipment?.lineAvailability]);

  const captureReadyReview = (orderId: string, lineItemId: string) => {
    const availability = availabilityByLineItemId.get(lineItemId);
    if (!readyReviews.current[lineItemId] && availability) readyReviews.current[lineItemId] = {
      orderId, expected: availability.readyQuantity, maximum: availability.remainingQuantity - availability.readyQuantity,
    };
  };

  const refreshReadyInspection = async (orderId: string, lineItemId: string) => {
    if (readyPendingLineId !== null || !readyReviewRequired[lineItemId]) return;
    setReadyPendingLineId(lineItemId);
    try {
      const [detail, refreshed] = await Promise.all([getFulfillmentOrderDetail(orderId), shipmentQuery.refetch()]);
      if (refreshed.isError) throw new Error('Could not refresh readiness. Keep the existing inspection until refresh succeeds.');
      setFulfillmentByOrderId(previous => ({ ...previous, [orderId]: detail }));
      delete readyReviews.current[lineItemId]; delete readyRequests.current[lineItemId];
      setReadyQuantityInput(previous => ({ ...previous, [lineItemId]: '' }));
      setReadyReasonInput(previous => ({ ...previous, [lineItemId]: '' }));
      setReadyRetryByLineId(previous => ({ ...previous, [lineItemId]: false }));
      setReadyReviewRequired(previous => ({ ...previous, [lineItemId]: false }));
      setReadyErrorByLineId(previous => ({ ...previous, [lineItemId]: '' }));
    } catch (error) {
      setReadyErrorByLineId(previous => ({ ...previous, [lineItemId]: toFulfillmentError(error).message }));
    } finally { setReadyPendingLineId(null); }
  };

  const confirmPhysicalReady = async (orderId: string, lineItemId: string) => {
    if (readyPendingLineId !== null || readyReviewRequired[lineItemId]) return;
    captureReadyReview(orderId, lineItemId);
    const review = readyReviews.current[lineItemId];
    let request = readyRequests.current[lineItemId];
    if (!request) {
      const quantity = Number(readyQuantityInput[lineItemId]);
      const reason = (readyReasonInput[lineItemId] ?? '').trim();
      if (!review || review.orderId !== orderId || !Number.isSafeInteger(review.expected) || review.expected < 0
        || review.expected > 2147483647 || !Number.isSafeInteger(quantity) || quantity <= 0 || quantity > review.maximum
        || quantity > 2147483647 || reason.length < 10 || reason.length > 500) {
        setReadyErrorByLineId(previous => ({ ...previous, [lineItemId]: `Enter a whole quantity from 1 to ${review?.maximum ?? 0} and an inspection reason of 10–500 characters.` }));
        return;
      }
      if (!globalThis.crypto?.randomUUID) {
        setReadyErrorByLineId(previous => ({ ...previous, [lineItemId]: 'Secure retry identity is unavailable. No confirmation was sent.' }));
        return;
      }
      request = { items: [{ orderLineItemId: lineItemId, quantityDelta: quantity }], reason,
        expectedReadyByLine: { [lineItemId]: review.expected }, clientRequestId: crypto.randomUUID() };
      readyRequests.current[lineItemId] = request;
    }
    // Retain the entire original inspection across network/readback failures;
    // a refreshed ready pool must never silently rebase its CAS or retry key.
    setReadyRetryByLineId(previous => ({ ...previous, [lineItemId]: true }));
    setReadyPendingLineId(lineItemId);
    setReadyErrorByLineId(previous => ({ ...previous, [lineItemId]: '' }));
    try {
      await apiCall(`/api/fulfillment/orders/${orderId}/ready-quantities`, { method: 'POST',
        body: JSON.stringify(request) });
      const [detail, refreshed] = await Promise.all([getFulfillmentOrderDetail(orderId), shipmentQuery.refetch()]);
      if (refreshed.isError) throw new Error('Confirmation returned, but refresh failed. Retry the same confirmation; do not enter another quantity.');
      setFulfillmentByOrderId(previous => ({ ...previous, [orderId]: detail }));
      delete readyReviews.current[lineItemId]; delete readyRequests.current[lineItemId];
      setReadyQuantityInput(previous => ({ ...previous, [lineItemId]: '' }));
      setReadyReasonInput(previous => ({ ...previous, [lineItemId]: '' }));
      setReadyRetryByLineId(previous => ({ ...previous, [lineItemId]: false }));
    } catch (error) {
      const failure = toFulfillmentError(error);
      const rejected = ['READINESS_CHANGED', 'READY_REQUEST_CONFLICT', 'QTY_RESERVED', 'QTY_EXCEEDS_ORDER', 'QTY_BELOW_FULFILLED'].includes(failure.code ?? '');
      if (rejected) setReadyReviewRequired(previous => ({ ...previous, [lineItemId]: true }));
      setReadyErrorByLineId(previous => ({ ...previous, [lineItemId]: `${failure.message} ${rejected
        ? 'Refresh and inspect again before entering another confirmation.'
        : 'Retry this same confirmation to verify its outcome; do not enter another quantity.'}` }));
    } finally { setReadyPendingLineId(null); }
  };

  const validationErrors = useMemo(() => {
    const errors = new Set<string>();
    for (const [lineItemId, raw] of Object.entries(allocationInputByLineItemId)) {
      if (!/^(0|[1-9]\d*)$/.test(raw)) errors.add(lineItemId);
    }
    for (const [allocationId, raw] of Object.entries(splitQuantityInputs)) {
      if (!/^(0|[1-9]\d*)$/.test(raw)) {
        const lineId = shipment?.items.find(item => item.id === allocationId)?.orderLineItemId ??
          newSplitRows.find(item => item.id === allocationId)?.orderLineItemId;
        if (lineId) errors.add(lineId);
      }
    }
    for (const allocation of draftShipmentItems) {
      if (!Number.isInteger(allocation.quantity) || allocation.quantity < 0) errors.add(allocation.orderLineItemId);
    }
    for (const group of lineItemsByOrder) {
      for (const item of group.lineItems) {
        const allocated = draftShipmentItems.filter(row => row.orderLineItemId === item.id)
          .reduce((total, row) => total + row.quantity, 0);
        const availability = availabilityByLineItemId.get(item.id);
        const availableForThisDraft = availability
          ? Math.max(0, Math.min(availability.remainingQuantity, availability.readyQuantity) - availability.reservedElsewhere)
          : 0;
        if (!Number.isInteger(allocated) || allocated < 0 || allocated > availableForThisDraft) {
          errors.add(item.id);
        }
      }
    }
    return errors;
  }, [lineItemsByOrder, draftShipmentItems, availabilityByLineItemId, allocationInputByLineItemId, splitQuantityInputs, shipment?.items, newSplitRows]);

  const validDraftShipmentItems = draftShipmentItems.filter(item => !validationErrors.has(item.orderLineItemId));
  const allocatedCount = validDraftShipmentItems.reduce((sum, item) => sum + (item.quantity > 0 ? item.quantity : 0), 0);
  const savedTotalsByLine = new Map<string, number>();
  for (const item of shipment?.items ?? []) savedTotalsByLine.set(item.orderLineItemId,
    (savedTotalsByLine.get(item.orderLineItemId) ?? 0) + item.quantity);
  const savedValidShipmentItems = (shipment?.items ?? []).filter(item => {
    const availability = availabilityByLineItemId.get(item.orderLineItemId);
    return availability ? (savedTotalsByLine.get(item.orderLineItemId) ?? 0) <=
      Math.max(0, Math.min(availability.remainingQuantity, availability.readyQuantity) - availability.reservedElsewhere)
      : shipment?.status !== 'DRAFT';
  });

  const hasNonAllocationChanges = shipment?.status === "DRAFT" && (
    form.carrier !== (shipment.carrier ?? "") || form.serviceLevel !== (shipment.serviceLevel ?? "") ||
    form.trackingNumber !== (shipment.trackingNumber ?? "") || form.shipDate !== toDateInput(shipment.shipDate) ||
    form.internalNotes !== (shipment.internalNotes ?? "") ||
    shippingContextKey(shippingContext) !== shippingContextKey(shipment.shippingContext ?? null) ||
    shipment.packages.some((pkg, index) => {
      const fields = index === 0 ? { weight: form.weight, length: form.length, width: form.width, height: form.height, notes: form.packageNotes } : packageFieldsById[pkg.id];
      return !!fields && ((upsPackageTypes[pkg.id] ?? '02') !== (pkg.upsPackagingType ?? '02') ||
        [fields.weight, fields.length, fields.width, fields.height].some(invalidPackageNumber) ||
        parseNumber(fields.weight) !== parseNumber(pkg.weightLbs ?? "") ||
        parseNumber(fields.length) !== parseNumber(pkg.dimLengthIn ?? "") || parseNumber(fields.width) !== parseNumber(pkg.dimWidthIn ?? "") ||
        parseNumber(fields.height) !== parseNumber(pkg.dimHeightIn ?? "") || fields.notes !== (pkg.notes ?? ""));
    })
  );
  const hasAllocationChanges = !!shipment && (allocationKey(draftShipmentItems) !== allocationKey(shipment.items) ||
    (shipment.canInitializeAllocations === true && Object.values(allocationInputByLineItemId).includes('0')));
  const [fillPackageOne, setFillPackageOne] = useState(false);
  useEffect(() => setFillPackageOne(false), [shipmentId]);
  const canFillPackageOne = shipment?.canInitializeAllocations === true && !hasAllocationChanges &&
    Array.from(availabilityByLineItemId.values()).some(line =>
      Math.min(line.readyQuantity, line.remainingQuantity) > line.reservedElsewhere);
  const initializeAllocations = fillPackageOne && canFillPackageOne;
  const hasUnsavedChanges = shipment?.status === "DRAFT" && (
    Object.values(allocationInputByLineItemId).some(value => value === '') ||
    Object.values(splitQuantityInputs).some(value => value === '') ||
    hasNonAllocationChanges || hasAllocationChanges || initializeAllocations
  );
  const draftKey = JSON.stringify({ shipmentId: shipment?.id, form, shippingContext, packageFieldsById, upsPackageTypes, allocationInputByLineItemId, splitQuantityInputs,
    packageIds: shipment?.packages.map(pkg => pkg.id), items: draftShipmentItems.filter(item => item.quantity > 0) });
  const draftState = { draftKey, form, shippingContext, packageFieldsById, upsPackageTypes, draftShipmentItems,
    shipment, hasUnsavedChanges, hasNonAllocationChanges, hasAllocationChanges, initializeAllocations,
    loadingOrders, validationErrors, fulfillmentByOrderId };
  const latestDraft = useRef(draftState);
  latestDraft.current = draftState;
  useEffect(() => {
    if (failedDraftKey.current !== draftKey) {
      setDraftSaveError(null);
      setDraftSaveState(state => state === 'failed' ? 'idle' : state);
    }
  }, [draftKey]);
  const documentActionsDisabled = trackingDirty || trackingBusy || !!hasUnsavedChanges || validationErrors.size > 0 || draftSaveState === 'saving' || draftSaveState === 'failed' || loadingOrders || updateShipment.isPending;
  const upsPayerKey = JSON.stringify(upsPayer);
  const upsRateKey = JSON.stringify({ shipmentId: shipment?.id, carrier: selectedCarrier, carrierSelectionRequired,
    destination: addressKey(shippingContext?.destination),
    sender: shippingContext?.blindShipping ? addressKey(shippingContext.blindSender) : null,
    packages: shipment?.packages.map((pkg, index) => [pkg.id, pkg.manualTrackingNumber ?? null, upsPackageTypes[pkg.id] ?? pkg.upsPackagingType,
      ...(index === 0 ? [form.weight, form.length, form.width, form.height]
        : [packageFieldsById[pkg.id]?.weight, packageFieldsById[pkg.id]?.length,
          packageFieldsById[pkg.id]?.width, packageFieldsById[pkg.id]?.height])]), shipDate: form.shipDate });
  const quoteExpired = Boolean(upsQuoteExpiresAt && Date.parse(upsQuoteExpiresAt) <= quoteClock);
  useEffect(() => {
    if (upsRateKeyRef.current === upsRateKey && upsPayerKeyRef.current === upsPayerKey) return;
    upsRateEpoch.current += 1;
    upsRateKeyRef.current = upsRateKey;
    upsPayerKeyRef.current = upsPayerKey;
    if (upsRatePresented.current) setUpsRatesStale(true);
    setUpsQuoteId(null); setUpsQuoteExpiresAt(null); setUpsRateError(null); setSelectedUpsOptionId(null);
    setUpsRateSelectionNotice(null);
  }, [upsRateKey, upsPayerKey]);

  const upsPackages = readUpsPackages(shipment?.packages ?? [], form, packageFieldsById, upsPackageTypes);
  const manualEdits = Object.values(trackingEdits);
  const trackingNumberMissing = manualEdits.some(edit => edit.carrier && !edit.trackingNumber?.trim());
  const trackingCarrierMissing = manualEdits.some(edit => !edit.carrier && edit.trackingNumber?.trim());
  function rateBlockers(savedPayer?: UpsPayerView): ShipmentRateBlocker[] {
    if (shipment?.status !== 'DRAFT') return ['not_draft'];
    if (!upsCarrierPermitted) return [carrierSelectionRequired ? 'choose_carrier' : 'other_carrier'];
    const reasons: ShipmentRateBlocker[] = [];
    if (payerBlocksUps && (!savedPayer || savedPayer.mode === 'conflict')) {
      reasons.push(payerSaving ? 'payer_saving' : upsPayerQuery.isError ? 'payer_unavailable' :
        payerDraft !== null ? 'payer_edit' : upsPayer?.mode === 'conflict' ? 'payer_conflict' : 'payer_loading');
    }
    if (upsDraftLocked) reasons.push('shipment_locked');
    if (upsPackages.length === 0) reasons.push(shipment.packages.length ? 'all_boxes_tracked' : 'no_boxes');
    if (upsRatesLoading || upsRequestInFlight.current) reasons.push('getting_rates');
    if (trackingBusy) reasons.push('manual_tracking_saving');
    else if (trackingDirty) {
      if (trackingNumberMissing) reasons.push('manual_tracking_number_missing');
      if (trackingCarrierMissing) reasons.push('manual_tracking_carrier_missing');
      if (!trackingNumberMissing && !trackingCarrierMissing) reasons.push('manual_tracking_pending');
    }
    if (addingPackage || initializingAllocations) reasons.push('packing_saving');
    return reasons;
  }

  const rateBlockerCodes = rateBlockers();
  const ratedPackageIds = new Set(upsPackages.map(pkg => pkg.body.id));
  const displayedRateAction = !embedded && shipment && shipment.id === shipmentId && hydratedShipmentId.current === shipment.id ? {
    shipmentId: shipment.id,
    blockers: rateBlockerCodes,
    savedUnitsInRatedBoxes: shipment.items.reduce((sum, item) => item.packageId && ratedPackageIds.has(item.packageId) ? sum + item.quantity : sum, 0),
    ratedBoxCount: ratedPackageIds.size,
    // Allocation comparison needs the order lines. An unloaded list is not a browser edit.
    unsavedShipmentEdits: Boolean(hasNonAllocationChanges ||
      (shipment.orders.every(order => Object.hasOwn(fulfillmentByOrderId, order.orderId)) && hasUnsavedChanges) ||
      trackingDirty || trackingBusy || payerDraft || payerSaving),
  } : null;

  const requestUpsRates = async (savedPayer?: UpsPayerView): Promise<UpsQuoteResponse | null> => {
    if (!shipment || rateBlockers(savedPayer).length > 0) return null;
    const ratedShipmentId = shipment.id;
    upsRequestInFlight.current = true;
    setUpsRatesLoading(true);
    setUpsRateError(null);
    let requestedEpoch = upsRateEpoch.current;
    try {
      if (!await flushDraft()) {
        setUpsRateError('Could not save the current draft. Correct the issue or retry saving before requesting rates.');
        return null;
      }
      const current = latestDraft.current;
      if (!mounted.current || current.shipment?.id !== ratedShipmentId || !allowsUpsShipping(current.form.carrier)) return null;
      requestedEpoch = upsRateEpoch.current;
      const packages = readUpsPackages(current.shipment.packages, current.form, current.packageFieldsById, current.upsPackageTypes);
      if (!packages.length || packages.some(pkg => pkg.invalid.length > 0)) {
        setUpsRateError('Enter a positive weight and length, width, and height for every package.');
        return null;
      }
      const result = await apiCall<UpsQuoteResponse>(`/api/fulfillment/shipments/${ratedShipmentId}/ups-rates`,
        { method: 'POST', body: JSON.stringify({ packages: packages.map(pkg => pkg.body) }) });
      if (mounted.current && latestDraft.current.shipment?.id === ratedShipmentId && requestedEpoch === upsRateEpoch.current) {
        upsRatePresented.current = true; setUpsRatesStale(false); setUpsRates(result.rates); setUpsQuoteId(result.quoteId);
        setUpsPurchaseError(null);
        setUpsQuoteExpiresAt(result.expiresAt); setQuoteClock(Date.now()); setUpsEnvironment(result.environment);
        setCustomerShippingHandlingFeeCents(result.customerShippingHandlingFeeCents ?? 0);
        setDestinationVerification(result.addressVerification?.destination
          ? { key: addressKey(current.shippingContext?.destination), result: result.addressVerification.destination } : null);
        setOriginVerification(result.addressVerification?.origin ?? null);
        const payerPreference = payerRatePreference.current?.shipmentId === ratedShipmentId ? payerRatePreference.current.rate : null;
        const previousRate = payerPreference ?? selectedUpsRate;
        const nextRate = previousRate && matchRefreshedUpsOption(previousRate, result.rates, Boolean(payerPreference));
        setSelectedUpsOptionId(nextRate?.optionId ?? null);
        setUpsRateSelectionNotice(payerPreference && !nextRate
          ? `Choose a new UPS option. The previous ${payerPreference.serviceName} option could not be matched for this payer.`
          : null);
        payerRatePreference.current = null;
        return result;
      }
    } catch (error) {
      if (mounted.current && latestDraft.current.shipment?.id === ratedShipmentId && requestedEpoch === upsRateEpoch.current) {
        const failure = toFulfillmentError(error);
        const reference = failure.payload && typeof failure.payload === 'object' && 'requestReference' in failure.payload
          ? String(failure.payload.requestReference) : null;
        setUpsRateError(`${failure.message}${reference ? ` Request reference: ${reference}.` : ''}`);
      }
    } finally { setUpsRatesLoading(false); upsRequestInFlight.current = false; }
    return null;
  };

  const saveCustomerShippingCharge = async (payload: { intent: 'use_ups_rate'; quoteId: string; optionId: string; expectedShippingCents: number } |
    { intent: 'bill_manual'; shippingCents: number; expectedOrderUpdatedAt: string }) => {
    if (!shipmentId || billingInFlight.current || upsPurchaseInFlight.current || isReplacement) return;
    billingInFlight.current = true;
    setUpsChargePending(true); setUpsActionError(null); setUpsActionMessage(null);
    try {
      const result = await apiCall<{ applied: boolean; reason: string }>(`/api/fulfillment/shipments/${shipmentId}/ups-customer-charge`,
        { method: 'POST', body: JSON.stringify(payload) });
      await refreshUpsState(shipmentId);
      setUpsPurchaseError(null);
      setCustomerChargeInput(null);
      setUpsActionMessage(result.reason);
      await onMutationComplete?.();
    } catch (error) {
      const failure = toFulfillmentError(error);
      if (failure.code === 'UPS_CUSTOMER_CHARGE_STALE' || failure.code === 'UPS_RATE_STALE') setUpsRatesStale(true);
      setUpsActionError(failure.message);
    }
    finally { billingInFlight.current = false; setUpsChargePending(false); }
  };

  const purchaseBlockers: UpsPurchaseBlocker[] = [];
  if (upsActionPending) purchaseBlockers.push({ key: 'purchase-running', text: 'A carrier action is in progress. Wait for it to finish.' });
  if (dispatchPending || markShipped.isPending) purchaseBlockers.push({ key: 'dispatch-running', text: 'Shipment dispatch is in progress.' });
  if (payerBlocksUps) purchaseBlockers.push({
    key: 'ups-payer',
    text: upsPayerQuery.isError ? upsPayerQuery.error.message : payerDraft && payerDraft !== 'choose' ? 'Save or cancel the UPS payer change.'
      : upsPayer?.mode === 'conflict' ? 'Choose a UPS payer for the linked Orders before getting rates.' : 'Checking the saved UPS payer.',
  });
  if (upsChargePending) purchaseBlockers.push({ key: 'charge-saving', text: 'The customer shipping charge is saving.' });
  if (!upsStateLoaded) purchaseBlockers.push({
    key: 'ups-state',
    text: upsStateError ? `Could not verify UPS purchase history and customer shipping charges. ${upsStateError}`
      : 'Checking UPS purchase history and customer shipping charges.',
    ...(upsStateError && shipmentId ? { action: { label: 'Reload UPS purchase details', run: () => void reloadUpsState(shipmentId) } } : {}),
  });
  if (upsActivePurchase) {
    const purchaseStatus = upsActivePurchase.status;
    const text = purchaseStatus === 'PURCHASED' ? 'A UPS label already exists for this shipment. Print it or review the label in history.'
      : purchaseStatus === 'MAPPING_REQUIRED' ? 'UPS already created labels. Match them to the saved boxes in label history.'
      : purchaseStatus.startsWith('VOID_') ? 'The UPS void is in progress or unresolved. Reconcile it in label history before buying again.'
      : 'A UPS purchase is in progress or its outcome is unknown. Check label history before buying again.';
    purchaseBlockers.push({ key: 'existing-label', text, action: {
      label: 'View UPS label history', run: () => upsLabelHistorySection.current?.scrollIntoView?.({ block: 'start' }),
    } });
  } else {
    const reviewPackages = { label: 'Review packages', run: () => shipmentPackagesSection.current?.scrollIntoView?.({ block: 'start' }) };
    if (!upsPackages.length) purchaseBlockers.push({ key: 'no-boxes',
      text: shipment?.packages.length ? 'Every box already has external tracking. No boxes need UPS labels.' : 'Add a box before buying a UPS label.',
      action: reviewPackages });
    for (const pkg of upsPackages) if (pkg.invalid.length) purchaseBlockers.push({ key: pkg.body.id,
      text: `Box ${pkg.ordinal} needs valid positive measurements for ${pkg.invalid.join(', ')}.`, action: reviewPackages });
    const destinationFormat = destination ? upsAddressFormatIssues(normalizeUpsAddress(destination)) : [];
    const reviewShippingAddress = (target: 'destination' | 'sender') => {
      editContext(target);
      shippingAddressSection.current?.scrollIntoView?.({ block: 'start' });
    };
    if (missingDestination.length || destinationFormat.length) purchaseBlockers.push({ key: 'destination',
      text: `Ship To: ${missingDestination.length ? `Enter ${missingDestination.join(', ')}.` : destinationFormat.join(' ')}`,
      action: { label: 'Review Ship To', run: () => reviewShippingAddress('destination') } });
    const senderFormat = blindShipping && sender ? upsAddressFormatIssues(normalizeUpsAddress(sender)) : [];
    if (missingBlindSender.length || senderFormat.length) purchaseBlockers.push({ key: 'sender',
      text: `Blind Shipping sender: ${missingBlindSender.length ? `Enter ${missingBlindSender.join(', ')}.` : senderFormat.join(' ')}`,
      action: { label: 'Review alternate sender', run: () => reviewShippingAddress('sender') } });
    if (trackingDirty || trackingBusy) purchaseBlockers.push({ key: 'tracking',
      text: trackingBusy ? 'Package tracking is saving.' : 'Save or clear the pending package tracking edits.' });
    if (loadingOrders) purchaseBlockers.push({ key: 'order-loading', text: 'Checking the linked Orders and ready quantities.' });
    else if (shipment?.orders.some(order => !fulfillmentByOrderId[order.orderId])) purchaseBlockers.push({
      key: 'order-read', text: 'Could not load readiness for a linked Order.',
      action: { label: 'Reload Order readiness', run: () => setOrderReadRetry(value => value + 1) },
    });
    else {
      const reviewAllocations = { label: 'Review packing', run: () => packingSection.current?.scrollIntoView?.({ block: 'start' }) };
      if (validationErrors.size) purchaseBlockers.push({ key: 'invalid-qty',
        text: 'Correct the highlighted shipment quantities. Pack only ready, unreserved units.', action: reviewAllocations });
      if (allocatedCount <= 0) purchaseBlockers.push({ key: 'no-qty',
        text: 'Allocate at least one ready, unreserved unit to this shipment before buying a label.', action: reviewAllocations });
      const boxIds = new Set(shipment?.packages.map(box => box.id));
      if (validDraftShipmentItems.some(item => item.quantity > 0 && (!item.packageId || !boxIds.has(item.packageId)))) purchaseBlockers.push({
        key: 'unpacked', text: 'Assign each allocated unit to a saved box.', action: reviewAllocations,
      });
      const packedBoxes = new Set(validDraftShipmentItems.filter(item => item.quantity > 0).map(item => item.packageId));
      if (isReplacement && Array.from(boxIds).some(id => !packedBoxes.has(id))) purchaseBlockers.push({
        key: 'empty-replacement-box', text: 'Allocate units to every replacement box.', action: reviewAllocations,
      });
    }
    if (draftSaveState === 'failed') purchaseBlockers.push({ key: 'draft-save',
      text: draftSaveError || 'The draft could not be saved.',
      action: lastError?.code === 'DRAFT_STALE' || lastError?.code === 'DRAFT_REQUEST_ID_REUSED'
        ? { label: 'Reload shipment', run: () => window.location.reload() }
        : { label: 'Retry draft save', run: () => retryDraftSave() },
    });
    if (initializingAllocations || addingPackage) purchaseBlockers.push({ key: 'packing-saving', text: 'Wait for the box and quantity changes to save.' });
    if (editedCharge && !editedChargeReady) purchaseBlockers.push({
      key: 'charge-entry',
      text: 'Enter a valid USD customer shipping charge.',
      action: { label: 'Review customer shipping charge', run: () => customerChargeField.current?.focus() },
    });
    if (upsPayer?.mode === "company" && !isReplacement && !useAutomaticCharge && !editedCharge) for (const order of upsCustomerCharges) if (order.shippingChargeDecision === 'unset') {
      if (editableCustomerCharge && (!selectedUpsRate || upsRatesStale || !upsQuoteId)) continue;
      purchaseBlockers.push({ key: `charge-${order.orderId}`,
        text: `Customer shipping charge has not been set for Order #${order.orderNumber ?? shipment?.orders.find(link => link.orderId === order.orderId)?.orderNumber ?? order.orderId}. Select an eligible live USD rate, enter the customer amount, or confirm free shipping.`,
        action: editableCustomerCharge ? { label: 'Set customer shipping charge', run: () => customerChargeField.current?.focus() }
          : { label: 'Review Order shipping charge', run: () => navigate(ROUTES.orders.detail(order.orderId)) },
      });
    }
    if (isReplacement && upsEnvironment === 'test') purchaseBlockers.push({
      key: 'repack-mode', text: 'Replacement labels for a live shipment require a live UPS connection.',
    });
    if (upsRatesLoading) purchaseBlockers.push({ key: 'rates-loading', text: 'Waiting for UPS rates.' });
    else if (upsRatesStale || !upsQuoteId) purchaseBlockers.push({ key: 'rate-needed',
      text: upsRateError || (upsRatesStale ? 'Previous UPS rates are for different shipping details. Get fresh rates before buying.' : 'Get UPS rates before buying a label.') });
    else if (!selectedUpsRate) purchaseBlockers.push({ key: 'rate-selection', text: upsRateSelectionNotice ?? 'Select a UPS service from the available rates.' });
  }

  const saveUpsPayer = async () => {
    if (!shipmentId || !payerDraft || payerDraft === "choose" || upsDraftLocked || payerSaveInFlight.current ||
      upsPurchaseInFlight.current || upsRequestInFlight.current || billingInFlight.current) return;
    const parsed = upsTransportationPayerInputSchema.safeParse(payerDraft);
    if (!parsed.success || (payerDraft.mode !== 'company' && !payerDraft.accountNumber && !externalPayer)) {
      setPayerError('Enter the six-character account number and its registered postal code and country.');
      return;
    }
    payerSaveInFlight.current = true;
    setPayerSaving(true);
    setPayerError(null);
    try {
      if (!await flushDraft()) throw new Error('Save the current shipment draft before changing the UPS payer.');
      if (!mounted.current || latestDraft.current.shipment?.id !== shipmentId) return;
      const next = await apiCall<UpsPayerView>(upsPayerPath, { method: 'PATCH', body: JSON.stringify(parsed.data) });
      await queryClient.cancelQueries({ queryKey: upsPayerQueryKey, exact: true });
      const isCurrentDraft = () => mounted.current && latestDraft.current.shipment?.id === shipmentId;
      if (isCurrentDraft()) upsPayerKeyRef.current = JSON.stringify(next);
      queryClient.setQueryData(upsPayerQueryKey, next);
      if (!isCurrentDraft()) return;

      // Saving can invalidate the quote even when the masked account looks unchanged.
      const refreshRates = Boolean(upsQuoteId) || payerRatePreference.current?.shipmentId === shipmentId;
      if (upsQuoteId) payerRatePreference.current = selectedUpsRate ? { shipmentId, rate: selectedUpsRate } : null;
      upsRateEpoch.current += 1;
      upsRatePresented.current = false;
      setUpsRates(null); setUpsQuoteId(null); setUpsQuoteExpiresAt(null); setSelectedUpsOptionId(null);
      setUpsRatesStale(false); setUpsRateError(null); setUpsRateSelectionNotice(null);
      setUpsPurchaseError(null); setCustomerChargeInput(null);
      setPayerDraft(null);

      const refreshed = await shipmentQuery.refetch();
      if (!isCurrentDraft()) return;
      if (refreshed.data && !refreshed.isError) {
        savedShipmentRevision.current = new Date(refreshed.data.updatedAt).toISOString();
        if (refreshRates) await requestUpsRates(next);
      } else if (refreshRates) {
        setUpsRateError('UPS payer saved. Reload the shipment before getting rates.');
      }
    } catch (error) {
      setPayerError(toFulfillmentError(error).message);
    } finally {
      payerSaveInFlight.current = false;
      setPayerSaving(false);
    }
  };

  const isDraft = shipment?.status === 'DRAFT';
  const autoConfirmLabel = shipment?.autoConfirmLabelPurchases === true && upsEnvironment === 'live';
  const needsShipmentConfirmation = isDraft && (shipment.labelState === 'needs_confirmation' ||
    upsActivePurchase?.autoConfirmShipment === true && upsActivePurchase.status === 'PURCHASED');
  const emptyBoxes = shipment?.packages.filter(pkg => !draftShipmentItems.some(item => item.packageId === pkg.id && item.quantity > 0)) ?? [];
  if (autoConfirmLabel && emptyBoxes.length > 0) purchaseBlockers.push({
    key: 'empty-boxes', text: "Pack quantities in every box before buying labels, or remove unused boxes.",
  });

  const buySelectedUpsLabel = async () => {
    if (!upsCarrierPermitted || !shipmentId || !upsQuoteId || !selectedUpsOptionId || purchaseBlockers.length || upsPurchaseInFlight.current || billingInFlight.current) return;
    let customerCharge = editedChargeReady && chargeCents !== null && editableCustomerCharge
      ? { source: 'manual' as const, shippingCents: chargeCents, expectedOrderUpdatedAt: new Date(editableCustomerCharge.updatedAt).toISOString() }
      : useAutomaticCharge && selectedRateChargeCents !== null
        ? { source: 'selected_rate' as const, expectedShippingCents: selectedRateChargeCents } : undefined;
    upsPurchaseInFlight.current = true;
    setUpsPurchaseError(null);
    try {
      const saved = await flushDraft(true);
      if (!saved) {
        setUpsPurchaseError(latestDraft.current.validationErrors.size
          ? 'Shipment quantities exceed the ready, unreserved amount. Correct the allocations before buying a UPS label; no purchase request was sent.'
          : draftSaveError ?? 'The latest draft details could not be verified as saved. Review the save status and retry; no purchase request was sent.');
        return;
      }
      if (!mounted.current || latestDraft.current.shipment?.id !== shipmentId || !allowsUpsShipping(latestDraft.current.form.carrier)) return;
      let purchaseQuoteId = upsQuoteId;
      let purchaseOptionId = selectedUpsOptionId;
      if (!upsQuoteExpiresAt || Date.parse(upsQuoteExpiresAt) <= Date.now() + 5_000) {
        const previous = selectedUpsRate;
        const refreshed = await requestUpsRates();
        if (!refreshed) {
          setUpsPurchaseError('Could not refresh the expired UPS quote. No label was purchased. Review the rate error and retry.');
          return;
        }
        const next = previous ? matchRefreshedUpsOption(previous, refreshed.rates) : null;
        if (!next) {
          setUpsPurchaseError('The selected UPS option could not be matched uniquely after refresh. Choose the intended rate again; no label was purchased.');
          return;
        }
        let refreshedChargeChanged = false;
        if (customerCharge?.source === 'selected_rate') {
          const refreshedCharge = refreshed.environment === 'live'
            ? upsCustomerChargeCents(next, refreshed.customerShippingHandlingFeeCents ?? 0) : null;
          if (refreshedCharge === null) {
            setUpsPurchaseError('The refreshed UPS rate cannot set an automatic USD customer charge. Review the new rate or enter a customer charge before buying.');
            return;
          }
          refreshedChargeChanged = customerCharge.expectedShippingCents !== refreshedCharge;
          customerCharge = { ...customerCharge, expectedShippingCents: refreshedCharge };
        }
        const changed = refreshedChargeChanged || !previous || ['total', 'currency', 'estimatedArrival', 'estimatedDeliveryTime', 'deliveryCommitment']
          .some(key => previous[key as keyof typeof previous] !== next[key as keyof typeof next]);
        if (changed && !window.confirm(`UPS refreshed ${next.serviceName}. Previous: ${previous?.currency ?? '—'} ${previous?.total ?? '—'}, arrival ${previous?.estimatedArrival ?? 'unavailable'}. New: ${next.currency} ${next.total}, arrival ${next.estimatedArrival ?? 'unavailable'}${next.estimatedDeliveryTime ? ` at ${formatUpsDeliveryTime(next.estimatedDeliveryTime)}` : ''}.${refreshedChargeChanged && customerCharge?.source === 'selected_rate' ? ` New automatic customer charge: USD ${(customerCharge.expectedShippingCents / 100).toFixed(2)}.` : ''} Buy the label at the new estimate?`)) {
          setUpsActionMessage('The refreshed quote is available for review. No label was purchased.');
          return;
        }
        purchaseQuoteId = refreshed.quoteId;
        purchaseOptionId = next.optionId;
      }
      if (!mounted.current || latestDraft.current.shipment?.id !== shipmentId) return;
      setUpsActionPending(true); setUpsActionError(null); setUpsActionMessage(null);
      try {
        const purchased = await apiCall<{ environment: 'test' | 'live'; carrierCostCents: number; transportationPayer?: UpsPayerEvidence;
          carrierCurrency: string; shipmentConfirmation?: "manual" | "mapping_required" | "needs_confirmation" | "shipped"; mappingRequired: boolean; labels: Array<{ trackingNumber: string }> }>(
          `/api/fulfillment/shipments/${shipmentId}/ups-labels/purchase`,
          { method: 'POST', body: JSON.stringify({ quoteId: purchaseQuoteId, optionId: purchaseOptionId, customerCharge, markShipped: shipment?.autoConfirmLabelPurchases === undefined ? undefined : autoConfirmLabel }) });
        const refreshed = await shipmentQuery.refetch();
        acceptCarrierReadback(refreshed.data);
        await reloadUpsState(shipmentId);
        invalidateFulfillment?.(queryClient);
        await onMutationComplete?.();
        setCustomerChargeInput(null);
        const paidByCustomer = purchased.transportationPayer && purchased.transportationPayer.mode !== 'company';
        const billing = paidByCustomer ? 'UPS transportation billed to the customer account'
          : `${purchased.carrierCurrency} ${(purchased.carrierCostCents / 100).toFixed(2)} carrier cost`;
        setUpsActionMessage(purchased.mappingRequired
          ? `UPS recorded ${purchased.labels.length} package labels. ${billing}. Match each label to its physical box before printing or dispatch. Do not buy again.`
          : purchased.environment === 'test'
          ? `Test label created. This sample label and tracking cannot be used for shipping. ${paidByCustomer ? "Customer account billing was simulated." : `UPS sandbox amount: ${purchased.carrierCurrency} ${(purchased.carrierCostCents / 100).toFixed(2)}.`}`
          : purchased.shipmentConfirmation === 'shipped' ? "UPS label purchased and shipment marked shipped."
          : purchased.shipmentConfirmation === 'needs_confirmation' ? "UPS label saved. Use Finish shipment to confirm the packed quantities."
          : `UPS live label purchased. ${billing}. Shipment remains DRAFT until marked shipped.`);
      } catch (error) {
        const failure = toFulfillmentError(error);
        if (failure.code === 'UPS_RATE_STALE' || failure.code === 'UPS_PURCHASE_REJECTED' || failure.code === 'UPS_CUSTOMER_CHARGE_STALE') {
          setUpsRatesStale(true);
          setUpsRateError(failure.message);
        } else {
          setUpsPurchaseError(failure.code && failure.code !== 'UPS_OPERATION_FAILED'
            ? failure.message : `${failure.message} Review purchase history before retrying; UPS may have accepted the first request.`);
        }
        await reloadUpsState(shipmentId);
      } finally { setUpsActionPending(false); }
    } finally {
      upsPurchaseInFlight.current = false;
    }
  };

  const recordExternalCancellation = async () => {
    if (!shipmentId || !externalCancelPurchaseId || externalCancelReason.trim().length < 3 || upsActionPending) return;
    setUpsActionPending(true); setUpsActionError(null);
    try { await apiCall(`/api/fulfillment/shipments/${shipmentId}/ups-labels/${externalCancelPurchaseId}/external-cancellation`,
        { method: 'POST', body: JSON.stringify({ reason: externalCancelReason.trim(), reference: externalCancelReference.trim() || undefined }) });
      acceptCarrierReadback((await shipmentQuery.refetch()).data);
      await refreshUpsState(shipmentId); setExternalCancelPurchaseId(null); setExternalCancelReason(''); setExternalCancelReference('');
      setUpsActionMessage('External cancellation reported. UPS void and carrier credit are not confirmed by this record.'); }
    catch (error) { setUpsActionError(toFulfillmentError(error).message); }
    finally { setUpsActionPending(false); }
  };

  const retireSampleLabel = async () => {
    if (!shipmentId || !retireSamplePurchaseId || retireSampleReason.trim().length < 10 || upsActionPending) return;
    setUpsActionPending(true); setUpsActionError(null); setUpsActionMessage(null);
    try {
      await apiCall(`/api/fulfillment/shipments/${shipmentId}/ups-labels/${retireSamplePurchaseId}/retire-sample`,
        { method: 'POST', body: JSON.stringify({ reason: retireSampleReason.trim(),
          evidenceReference: retireSampleEvidence.trim() || undefined }) });
      const refreshed = await shipmentQuery.refetch();
      acceptCarrierReadback(refreshed.data);
      await refreshUpsState(shipmentId);
      setRetireSamplePurchaseId(null); setRetireSampleReason(''); setRetireSampleEvidence('');
      setUpsActionMessage('Sample label retired locally. UPS void and carrier credit were not confirmed. Get fresh rates before buying a live label.');
    } catch (error) { setUpsActionError(toFulfillmentError(error).message); await refreshUpsState(shipmentId).catch(() => undefined); }
    finally { setUpsActionPending(false); }
  };

  const recordCarrierAdjustment = async (purchase: UpsLabelHistory) => {
    if (!shipmentId || !purchase.carrierCurrency || upsActionPending) return;
    const amount = Number(carrierAdjustmentAmount);
    if (!/^-?\d+(?:\.\d{1,2})?$/.test(carrierAdjustmentAmount.trim()) || !Number.isSafeInteger(Math.round(amount * 100)) ||
      Math.round(amount * 100) === 0 || (carrierAdjustmentKind === 'CONFIRMED_CREDIT' && amount < 0) || !carrierAdjustmentReference.trim()) {
      setUpsActionError('Enter a nonzero amount with no more than two decimals and a carrier confirmation/reference. Confirmed credits must be positive.'); return;
    }
    setUpsActionPending(true); setUpsActionError(null);
    try { await apiCall(`/api/fulfillment/shipments/${shipmentId}/ups-labels/${purchase.id}/carrier-adjustments`,
      { method: 'POST', body: JSON.stringify({ kind: carrierAdjustmentKind, amountCents: Math.round(amount * 100),
        currency: purchase.carrierCurrency, providerReference: carrierAdjustmentReference.trim() }) });
      await refreshUpsState(shipmentId); setCarrierAdjustmentPurchaseId(null); setCarrierAdjustmentAmount(''); setCarrierAdjustmentReference('');
      setUpsActionMessage('Carrier billing evidence recorded. The original purchase cost remains in history.'); }
    catch (error) { setUpsActionError(toFulfillmentError(error).message); }
    finally { setUpsActionPending(false); }
  };

  const labelImagePath = (purchaseId: string, label: { id: string; packageId: string | null }) =>
    `/api/fulfillment/shipments/${encodeURIComponent(shipmentId || '')}/ups-labels/${encodeURIComponent(purchaseId)}` +
    (label.packageId ? `/packages/${encodeURIComponent(label.packageId)}/image` : `/labels/${encodeURIComponent(label.id)}/image`);
  const openUpsLabel = async (purchaseId: string, label: UpsLabelHistory['labels'][number], printable: boolean) => {
    try { const blob = await apiFetchBlob(labelImagePath(purchaseId, label) + (printable ? "?view=print" : ""));
      setUpsLabelPreview({ url: URL.createObjectURL(blob), trackingNumber: label.trackingNumber, printable }); }
    catch (error) { setUpsActionError(toFulfillmentError(error).message); }
  };
  const downloadUpsLabel = async (purchaseId: string, label: UpsLabelHistory['labels'][number], environment: UpsLabelHistory['environment'], pdf = false) => {
    try { const blob = await apiFetchBlob(labelImagePath(purchaseId, label) + '?download=1' + (pdf ? '&format=pdf' : ''));
      const url = URL.createObjectURL(blob); const link = document.createElement('a'); link.href = url;
      link.download = `${environment === 'live' && label.packageId ? 'UPS' : 'NOT-FOR-SHIPPING-UPS'}-${label.trackingNumber}.${pdf ? 'pdf' : 'gif'}`;
      link.click(); window.setTimeout(() => URL.revokeObjectURL(url), 60_000); }
    catch (error) { setUpsActionError(toFulfillmentError(error).message); }
  };

  const downloadAllUpsLabels = async (purchaseId: string) => {
    if (!shipmentId) return;
    try {
      const blob = await apiFetchBlob(`/api/fulfillment/shipments/${shipmentId}/ups-labels/${purchaseId}/all-labels.zip`);
      const url = URL.createObjectURL(blob); const link = document.createElement('a');
      link.href = url; link.download = `UPS-${purchaseId}-all-labels.zip`; link.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
    } catch (error) { setUpsActionError(toFulfillmentError(error).message); }
  };

  const verifyBoxMapping = async (purchase: UpsLabelHistory) => {
    if (!shipmentId || upsActionPending || !boxMappingConfirmed || purchase.status !== 'MAPPING_REQUIRED') return;
    const assignments = purchase.labels.map(label => ({ labelId: label.id, packageId: boxByUpsLabelId[label.id] }));
    if (assignments.some(item => !item.packageId) || new Set(assignments.map(item => item.packageId)).size !== assignments.length) return;
    setUpsActionPending(true); setUpsActionError(null); setUpsActionMessage(null);
    try {
      await apiCall(`/api/fulfillment/shipments/${shipmentId}/ups-labels/${purchase.id}/map-packages`,
        { method: 'POST', body: JSON.stringify({ assignments, operatorConfirmed: true }) });
      const refreshed = await shipmentQuery.refetch();
      const history = await apiCall<UpsLabelHistory[]>(`/api/fulfillment/shipments/${shipmentId}/ups-labels`);
      if (!refreshed.data || history.find(row => row.id === purchase.id)?.status !== 'PURCHASED' ||
        history.find(row => row.id === purchase.id)?.labels.some(label => !label.packageId))
        throw new Error('Could not verify the saved box mapping. Reload before printing.');
      setUpsLabelHistory(history);
      acceptCarrierReadback(refreshed.data);
      setBoxByUpsLabelId({}); setBoxMappingConfirmed(false);
      invalidateFulfillment?.(queryClient);
      await onMutationComplete?.();
      setUpsActionMessage(refreshed.data.status === 'SHIPPED' ? 'Labels matched and shipment marked shipped.'
        : purchase.autoConfirmShipment ? 'Labels matched. Use Finish shipment to confirm the packed quantities.'
        : 'Every UPS label is saved against its verified box. The shipment remains DRAFT until marked shipped.');
    } catch (error) { setUpsActionError(toFulfillmentError(error).message); }
    finally { setUpsActionPending(false); }
  };

  const printPreviewedUpsLabel = () => {
    if (!upsLabelPreview?.printable) return;
    const popup = window.open('', '_blank');
    if (!popup) { setUpsActionError('Allow a print window, or download the UPS label and print it from your device.'); return; }
    popup.document.write(`<!doctype html><html><head><title>UPS label</title><style>@page{size:4in 6in;margin:0}html,body{margin:0;background:white}img{display:block;width:4in;height:6in;object-fit:contain}</style></head><body><img src="${upsLabelPreview.url}" onload="window.print()" /></body></html>`);
    popup.document.close();
  };

  const allBoxesHaveManualTracking = hasManualTracking && shipment?.packages.every(box => box.manualTrackingNumber);
  const markShippedDisabled =
    loadingOrders || shipment?.orders.some(order => !fulfillmentByOrderId[order.orderId]) || !shipment ||
    shipment.status !== "DRAFT" || carrierSelectionRequired || carrierNameRequired ||
    trackingDirty || trackingBusy ||
    ((isReplacement || hasManualTracking) && shipment.packages.some(box => !box.manualTrackingNumber &&
      !shipment.trackingPackages?.some(track => track.packageId === box.id && track.source === 'purchased'))) ||
    upsActionPending || upsLabelHistory.some(row => ['REQUESTING', 'UNCERTAIN', 'MAPPING_REQUIRED', 'VOID_REQUESTING', 'VOID_UNCERTAIN'].includes(row.status)) ||
    (!allBoxesHaveManualTracking && (
      (form.carrier.trim().toUpperCase() === 'UPS' && form.trackingNumber.trim().toUpperCase() === '1ZXXXXXXXXXXXXXXXX') ||
      (Boolean(shipment.carrierShipmentId) && upsLabelHistory.some(row => row.providerShipmentId === shipment.carrierShipmentId &&
        (row.status !== 'PURCHASED' || row.environment !== 'live' || row.labels.some(label => label.trackingNumber.toUpperCase() === '1ZXXXXXXXXXXXXXXXX')))))) ||
    validationErrors.size > 0 ||
    draftSaveState === 'failed' ||
    allocatedCount <= 0 ||
    missingDestination.length > 0 || missingBlindSender.length > 0 ||
    markShipped.isPending || dispatchPending || addingPackage;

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
      const response = await updateShipment.mutateAsync(payload);
      if (!mounted.current) return;
      const refreshed = await shipmentQuery.refetch();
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
      setLastResponse(response);
      await onMutationComplete?.();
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

  const savePackageTracking = async (edits: TrackingEdit[]) => {
    if (!shipmentId) return;
    setTrackingBusy(true);
    const packages = edits.map(({ packageId, carrier, trackingNumber }) => ({ packageId, carrier, trackingNumber }));
    const key = JSON.stringify(packages);
    try {
      if (trackingSaveRequest.current?.key !== key) {
        if (!upsDraftLocked && !await flushDraft()) throw new Error('Save the packing changes before saving tracking.');
        const current = (await shipmentQuery.refetch()).data;
        if (!current || current.status !== 'DRAFT') throw new Error('Reload this shipment before saving package tracking.');
        if (edits.some(edit => {
          const box = current.packages.find(pkg => pkg.id === edit.packageId);
          return !box || (box.manualTrackingCarrier ?? null) !== edit.before.carrier ||
            (box.manualTrackingNumber ?? null) !== edit.before.trackingNumber;
        })) throw new Error('Saved tracking changed in another session. Reload the page and review the current box assignments.');
        trackingSaveRequest.current = { key, body: { packages, clientRequestId: crypto.randomUUID(), expectedUpdatedAt: new Date(current.updatedAt).toISOString() } };
      }
      await apiCall<ShipmentDetail>(`/api/fulfillment/shipments/${shipmentId}/package-tracking`, {
        method: 'PATCH', body: JSON.stringify(trackingSaveRequest.current.body),
      });
      const readback = await shipmentQuery.refetch();
      const current = readback.data;
      if (readback.isError || !current || packages.some(entry => {
        const box = current.packages.find(pkg => pkg.id === entry.packageId);
        return !box || (box.manualTrackingCarrier ?? null) !== entry.carrier || (box.manualTrackingNumber ?? null) !== entry.trackingNumber;
      })) throw new Error('Saved tracking could not be verified. Retry the same save.');
      savedShipmentRevision.current = new Date(current.updatedAt).toISOString();
      trackingSaveRequest.current = null;
    } catch (error) {
      const parsed = toFulfillmentError(error);
      if (parsed.code === 'DRAFT_STALE') trackingSaveRequest.current = null;
      throw new Error(parsed.message);
    } finally { setTrackingBusy(false); }
  };

  const handleAddPackage = async (duplicateFromId?: string) => {
    if (!shipmentId || !shipment || !isDraft || upsDraftLocked || packageAddInFlight.current) return;
    packageAddInFlight.current = true;
    setAddingPackage(true);
    try {
      if (!await flushDraft(true)) {
        setDraftSaveError('Save the current draft quantities before adding a box. Your inputs are preserved.');
        return;
      }
      const source = duplicateFromId ? latestDraft.current.shipment?.packages.find(pkg => pkg.id === duplicateFromId) : null;
      if (duplicateFromId && !source) throw new Error('Source box changed. Reload and try again.');
      const expectedUpdatedAt = savedShipmentRevision.current ?? new Date(shipment.updatedAt).toISOString();
      const created = await createPackage.mutateAsync({
        expectedUpdatedAt, allocateReady: !duplicateFromId,
        ...(source ? {
          weightLbs: parseNumber(source.weightLbs ?? ''),
          dims: { length: parseNumber(source.dimLengthIn ?? ''), width: parseNumber(source.dimWidthIn ?? ''),
            height: parseNumber(source.dimHeightIn ?? '') },
          upsPackagingType: source.upsPackagingType, notes: source.notes,
        } : {}),
      });
      const refreshed = await shipmentQuery.refetch();
      if (refreshed.isError || !refreshed.data?.packages.some(pkg => pkg.id === created.id) ||
          new Date(refreshed.data.updatedAt).toISOString() !== created.shipmentUpdatedAt) {
        throw new Error('The saved box could not be verified. Reload the shipment before continuing.');
      }
      setPackageFieldsById(previous => ({ ...previous, [created.id]: {
        weight: created.weightLbs ?? '', length: created.dimLengthIn ?? '', width: created.dimWidthIn ?? '',
        height: created.dimHeightIn ?? '', notes: created.notes ?? '',
      } }));
      setUpsPackageTypes(previous => ({ ...previous, [created.id]: created.upsPackagingType ?? '02' }));
      savedShipmentRevision.current = created.shipmentUpdatedAt;
      applySavedAllocations(refreshed.data.items);
      await onMutationComplete?.();
      toast({ title: duplicateFromId ? 'Box duplicated' : 'Box added', description: created.packageReference });
    } catch (error) {
      const parsed = toFulfillmentError(error);
      toast({ title: "Box could not be added", description: parsed.message, variant: "destructive" });
    } finally {
      packageAddInFlight.current = false;
      setAddingPackage(false);
    }
  };

  const handleRemovePackage = async (packageId: string) => {
    if (!shipmentId || !shipment || !isDraft || upsDraftLocked) return;
    if (latestDraft.current.draftShipmentItems.some(item => item.packageId === packageId && item.quantity > 0)) {
      setDraftSaveError('Move or remove this box’s quantities before removing the box.'); return;
    }
    if (!await flushDraft()) return;
    try {
      await apiCall(`/api/fulfillment/shipments/${shipmentId}/packages/${packageId}`, { method: 'DELETE' });
      const refreshed = await shipmentQuery.refetch();
      if (!refreshed.data || refreshed.data.packages.some(pkg => pkg.id === packageId))
        throw new Error('Could not verify that the box was removed. Reload before continuing.');
      savedShipmentRevision.current = new Date(refreshed.data.updatedAt).toISOString();
      setPackageFieldsById(previous => { const next = { ...previous }; delete next[packageId]; return next; });
      setUpsPackageTypes(previous => { const next = { ...previous }; delete next[packageId]; return next; });
      if (shipment.packages[0]?.id === packageId) {
        const first = refreshed.data.packages[0];
        setForm(previous => ({ ...previous, weight: first?.weightLbs ?? '', length: first?.dimLengthIn ?? '',
          width: first?.dimWidthIn ?? '', height: first?.dimHeightIn ?? '', packageNotes: first?.notes ?? '' }));
      }
      await onMutationComplete?.();
      toast({ title: 'Box removed' });
    } catch (error) { setDraftSaveError(toFulfillmentError(error).message); }
  };

  const handleAddSplit = async (orderLineItemId: string) => {
    if (!shipmentId || !shipment || shipment.packages.length < 2 || upsDraftLocked || packageAddInFlight.current) return;
    if (!await flushDraft(true)) return;
    const refreshed = await shipmentQuery.refetch();
    const allocations = refreshed.data?.items.filter(item => item.orderLineItemId === orderLineItemId) ?? [];
    if (!allocations.length) {
      setDraftSaveError('Enter a quantity for this line and let it save before splitting it between boxes.'); return;
    }
    const used = new Set([...allocations.map(item => item.packageId),
      ...newSplitRows.filter(row => row.orderLineItemId === orderLineItemId).map(row => row.packageId)]);
    const nextPackage = refreshed.data?.packages.find(pkg => !used.has(pkg.id));
    if (!nextPackage) return;
    const availability = refreshed.data?.lineAvailability?.find(line => line.orderLineItemId === orderLineItemId);
    const unallocated = availability
      ? Math.max(0, Math.min(availability.readyQuantity, availability.remainingQuantity) - availability.reservedHere - availability.reservedElsewhere)
      : 0;
    if (allocations.length === 1) setSplitQuantities(previous => ({ ...previous,
      [allocations[0].id]: Number(allocatedByLineItemId[orderLineItemId] ?? allocations[0].quantity) }));
    setNewSplitRows(previous => [...previous, { id: crypto.randomUUID(), orderLineItemId,
      packageId: nextPackage.id, quantity: unallocated }]);
  };

  const handleMarkShipped = async (forDeparture = false) => {
    if (!shipmentId || !shipment || markShippedDisabled || dispatchInFlight.current || (needsShipmentConfirmation && !upsStateLoaded)) {
      if (forDeparture) throw new Error("Review the shipment's packing and tracking before confirming it.");
      return;
    }
    dispatchInFlight.current = true;
    setDispatchPending(true);
    try {
      if (!await flushDraft(true) || !mounted.current) {
        if (forDeparture) throw new Error("Save the draft before confirming the shipment.");
        return;
      }
      setLastError(null);
      const response = await markShipped.mutateAsync();
      setLastResponse(response);
      toast({ title: "Shipment marked shipped", description: `${shipment.shipmentReference || "Shipment"} is now SHIPPED` });
      const refreshed = await shipmentQuery.refetch();
      if (forDeparture && refreshed.data?.status !== "SHIPPED") throw new Error("Reload to verify the saved shipment before leaving.");
      if (refreshed.data?.status === "SHIPPED") departureAction.current.active = false;
      await onMutationComplete?.();
    } catch (error) {
      const parsed = toFulfillmentError(error);
      setLastError({ code: parsed.code, message: parsed.message });
      toast({ title: "Mark shipped failed", description: parsed.message, variant: "destructive" });
      if (forDeparture) throw new Error(parsed.message);
    } finally {
      dispatchInFlight.current = false;
      if (mounted.current) setDispatchPending(false);
    }
  };

  const hasPurchasedLiveLabel = upsActivePurchase?.status === 'PURCHASED' && upsActivePurchase.environment === 'live'
    && Boolean(upsActivePurchase.labels.length) && upsActivePurchase.labels.every(label =>
      Boolean(label.packageId) && label.trackingNumber.toUpperCase() !== '1ZXXXXXXXXXXXXXXXX');
  const departureWarning = needsShipmentConfirmation || (isDraft && hasPurchasedLiveLabel &&
    !shipment.autoConfirmLabelPurchases && !markShippedDisabled && emptyBoxes.length === 0);
  const departureAction = useRef({ active: false, finish: async () => {} });
  departureAction.current = { active: departureWarning, finish: () => handleMarkShipped(true) };
  useEffect(() => registerGuard?.(() => departureAction.current.active, () => departureAction.current.active,
    "shipment confirmation", {
      save: () => departureAction.current.finish(),
      departure: {
        message: "The label is purchased and this shipment is still a draft. Mark it as shipped before leaving?",
        saveLabel: "Mark as shipped", leaveLabel: "Leave as draft", stayLabel: "Keep working",
      },
    }), [registerGuard]);
  useEffect(() => {
    notifyGuardChanged?.();
    if (!departureWarning) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ""; };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [departureWarning, notifyGuardChanged]);

  const handleVoid = async () => {
    if (!shipmentId || !shipment) return;
    try {
      setLastError(null);
      const response = await voidShipment.mutateAsync();
      setLastResponse(response);
      toast({ title: "Shipment voided", description: `${shipment.shipmentReference || "Shipment"} moved to VOIDED` });
      await shipmentQuery.refetch();
      await onMutationComplete?.();
    } catch (error) {
      const parsed = toFulfillmentError(error);
      setLastError({ code: parsed.code, message: parsed.message });
      toast({ title: "Void failed", description: parsed.message, variant: "destructive" });
    }
  };

  const openRelatedShipment = (id: string) => navigate(ROUTES.fulfillment.shipmentDetail(id), {
    state: { referrer: buildReferrer(location), referrerState: location.state },
  });

  const handleReopenForShipping = async () => {
    if (!shipmentId || !repackConfirmed || repackReason.trim().length < 10 || repackInFlight.current) return;
    repackInFlight.current = true;
    setRepackError(null);
    try {
      const response = await reopenForShipping.mutateAsync(repackReason.trim());
      toast({ title: 'Previous shipment reversed', description: 'The replacement draft is ready for packing. See the previous shipment for label status.' });
      setRepackOpen(false);
      openRelatedShipment(response.replacementShipmentId);
    } catch (error) {
      setRepackError(toFulfillmentError(error).message);
    } finally { repackInFlight.current = false; }
  };

  if (shipmentQuery.isLoading) {
    return (
      <div className="flex min-h-[420px] items-center justify-center">
        <div className="inline-flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" />
          Loading shipment...
        </div>
      </div>
    );
  }

  if (!shipment) {
    return (
      <div className="rounded-xl border border-border bg-card p-6">
        {shipmentQuery.isError ? <><h2 className="font-semibold">Could not load shipment</h2><p role="alert" className="mt-2 text-sm text-muted-foreground">{toFulfillmentError(shipmentQuery.error).message}</p><button type="button" className="mt-3 rounded border px-3 py-2 text-sm font-semibold hover:bg-muted" onClick={() => void shipmentQuery.refetch()}>Retry</button></> : <p className="text-sm text-muted-foreground">Shipment not found.</p>}
      </div>
    );
  }

  const isSingleOrderShipment = shipment.orders.length === 1;
  const advancedPacking = shipment.packingMode === "advanced_separate_packing" || splitMode;
  const packedItems = isDraft ? savedValidShipmentItems.filter(item => shipment.packages.some(pkg => pkg.id === item.packageId)) : shipment.items;
  const packedCount = packedItems.reduce((sum, item) => sum + Number(item.quantity || 0), 0);
  const draftPackageByLineItemId = new Map(draftShipmentItems.filter(item => item.quantity > 0)
    .map(item => [item.orderLineItemId, item.packageId]));
  const displayedCustomerCharge = editedCharge ? chargeCents : shownChargeCents;
  const savedChargeDecision = singleCustomerCharge?.shippingChargeDecision;
  const customerChargeMode = useAutomaticCharge ? 'Automatic'
    : editedChargeReady ? (chargeCents === 0 ? 'Free shipping' : 'Manual')
      : savedChargeDecision === 'ups_rate' ? 'Saved UPS rate'
        : savedChargeDecision === 'free' ? 'Free shipping'
          : savedChargeDecision === 'manual' ? 'Manual' : null;
  const customerChargeControls = editableCustomerCharge && <div className="flex flex-wrap items-end gap-2">
    <label className="space-y-1 text-xs font-medium">
      {externalPayer ? "Separate handling charge (USD)" : "Customer charge (USD)"}
      <input ref={customerChargeField} aria-label={externalPayer ? "Separate handling charge (USD)" : "Customer charge (USD)"} type="text" inputMode="decimal"
        className="block h-9 w-32 rounded-md border border-input bg-background px-2 text-sm"
        value={chargeInput} disabled={upsChargePending || upsActionPending} onChange={event => setCustomerChargeInput(event.target.value)} />
    </label>
    {!useAutomaticCharge && <Button type="button" variant="outline" size="sm"
      disabled={upsChargePending || upsActionPending || chargeCents === null || (externalPayer && !editedCharge)}
      onClick={() => chargeCents !== null && void saveCustomerShippingCharge({
        intent: 'bill_manual', shippingCents: chargeCents, expectedOrderUpdatedAt: new Date(editableCustomerCharge.updatedAt).toISOString(),
      })}>{upsChargePending ? 'Saving…' : externalPayer ? 'Save Handling Charge' : chargeCents === 0 ? 'Confirm Free Shipping' : 'Bill Customer Shipping'}</Button>}
    {editedCharge && selectedRateChargeCents !== null && <Button type="button" variant="outline" size="sm"
      disabled={upsChargePending || upsActionPending} onClick={() => setCustomerChargeInput(null)}>Use selected rate</Button>}
    {selectedRateChargeCents === null && eligibleRateChargeCents !== null && selectedUpsRate && upsQuoteId && <Button type="button" variant="outline" size="sm"
      disabled={upsChargePending || upsActionPending}
      onClick={() => void saveCustomerShippingCharge({
        intent: 'use_ups_rate', quoteId: upsQuoteId, optionId: selectedUpsRate.optionId, expectedShippingCents: eligibleRateChargeCents,
      })}>
      Bill at UPS Rate (${(eligibleRateChargeCents / 100).toFixed(2)})
    </Button>}
  </div>;
  const updatedAgo = formatDistanceToNowStrict(new Date(shipment.updatedAt), { addSuffix: true });
  const returnRoute = fulfillmentReturnRoute(location.state?.referrer, [ROUTES.fulfillment.list, ...shipment.orders.map(order => ROUTES.fulfillment.order(order.orderId))]);
  const editContext = (target: "destination" | "sender") => {
    if (upsDraftLocked) { setUpsActionError('Void or resolve the UPS label before editing this shipment draft.'); return; }
    setShippingContext(context => ({ ...(context ?? { version: 1, sourceOrderId: shipment.primaryOrderId ?? shipment.orders[0]?.orderId ?? null, destination: { ...emptyShippingParty }, blindShipping: false, blindSender: null }), source: "staff" }));
    if (target === "destination") setEditingDestination(true);
    else setEditingSender(true);
  };

  const useSavedOrderAddress = async () => {
    if (!shipmentId || !isDraft || upsDraftLocked || !isSingleOrderShipment || loadingOrderDestination) return;
    setLoadingOrderDestination(true);
    try {
      const latest = await getCurrentOrderDestination(shipmentId);
      const oldAddress = shippingContext?.destination ?? emptyShippingParty;
      if (JSON.stringify(oldAddress) !== JSON.stringify(latest.destination) &&
        !window.confirm('Replace this DRAFT shipment destination with the currently saved Order address?\n\nCurrent: ' + shippingPartyAddressLines(oldAddress).join(', ') + '\nSaved Order: ' + shippingPartyAddressLines(latest.destination).join(', '))) return;
      setShippingContext(context => context && ({ ...context, source: "staff", sourceOrderId: latest.orderId, destination: latest.destination }));
      setEditingDestination(true);
      toast({ title: "Order address updated", description: "The shipment draft will save this destination automatically." });
    } catch (error) {
      toast({ title: "Could not load Order address", description: toFulfillmentError(error).message, variant: "destructive" });
    } finally {
      setLoadingOrderDestination(false);
    }
  };

  const verifyDestination = async () => {
    if (!shipmentId || !shippingContext || verifyingDestination || !isDraft || upsDraftLocked) return;
    setVerifyingDestination(true);
    const key = addressKey(shippingContext.destination);
    try {
      if (!await flushDraft()) throw new Error('Save the destination draft before verifying it. Your entries are preserved.');
      const result = await apiCall<UpsAddressVerification>(`/api/fulfillment/shipments/${shipmentId}/ups-verify-address`, { method: 'POST' });
      if (addressKey(latestDraft.current.shippingContext?.destination) === key) setDestinationVerification({ key, result });
    } catch (error) {
      if (addressKey(latestDraft.current.shippingContext?.destination) === key)
        setDestinationVerification({ key, result: { status: 'unavailable', message: toFulfillmentError(error).message,
          normalized: normalizeUpsAddress(shippingContext.destination), candidates: [] } });
    } finally { setVerifyingDestination(false); }
  };

  const acceptDestinationSuggestion = (candidate: ShippingParty) => {
    setShippingContext(context => context && ({ ...context, source: 'staff', destination: candidate }));
    setDestinationVerification(null);
    setEditingDestination(true);
  };

  const enableBlindShipping = (enabled: boolean) => {
    setShippingContext(context => {
      if (!context) return context;
      if (!enabled) return { ...context, source: "staff", blindShipping: false };
      if (context.blindSender) return { ...context, source: "staff", blindShipping: true };
      const customerSender = shipment.orderingCustomer?.sender;
      return customerSender && !shipment.orderingCustomer?.issue
        ? { ...context, source: "staff", blindShipping: true, blindSender: { ...customerSender }, blindSenderSource: "ordering_customer" }
        : { ...context, source: "staff", blindShipping: true, blindSender: { ...emptyShippingParty }, blindSenderSource: "custom" };
    });
  };

  const chooseSender = (choice: "ordering_customer" | "custom") => {
    setShippingContext(context => {
      if (!context) return context;
      if (choice === "ordering_customer") {
        if (context.blindSenderSource !== "ordering_customer") customSenderDraft.current = context.blindSender;
        return { ...context, source: "staff", blindSenderSource: choice, blindSender: shipment.orderingCustomer?.sender ? { ...shipment.orderingCustomer.sender } : null };
      }
      return { ...context, source: "staff", blindSenderSource: choice, blindSender: { ...(customSenderDraft.current ?? emptyShippingParty) } };
    });
  };

  const resolveCustomerId = (orderId: string): string | null => {
    const order = ordersById[orderId];
    return String(order?.customerId || order?.customer?.id || "") || null;
  };

  return (
    <div className={embedded ? "bg-background font-display text-foreground" : "min-h-full bg-background font-display text-foreground"}
      data-assistant-shipment-rates={displayedRateAction ? JSON.stringify(displayedRateAction) : undefined}
      onBlurCapture={event => { if (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement || event.target instanceof HTMLSelectElement) void flushDraft(); }}>
      <header className={`${embedded ? "hidden" : "sticky top-0 z-50"} border-b border-border bg-background px-6 py-3`}>
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-4">
            <button
              className="rounded-lg p-2 transition-colors hover:bg-accent"
              type="button"
              aria-label="Back to fulfillment workspace"
              onClick={() => navigate(returnRoute ? toHref(returnRoute) : ROUTES.fulfillment.list, { state: returnRoute ? location.state?.referrerState : undefined })}
            >
              <ArrowLeft className="h-4 w-4 text-muted-foreground" />
            </button>
            <div className="flex min-w-0 flex-col">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <h1 className="text-xl font-bold tracking-tight">{shipmentTitle(shipment.scope, shipment.shipmentReference, shipment.orders.map(order => order.orderNumber))}</h1>
                <span className={`rounded-full px-2.5 py-0.5 text-xs font-bold uppercase tracking-wider ${statusPill(shipment.status)}`}>
                  {shipment.status}
                </span>
              </div>
              {shipment.orders.length > 0 && <p className="text-sm">{shipment.orders.map(order => `Order #${order.orderNumber}`).join(" · ")}</p>}
              <div className="flex flex-wrap items-center gap-2">
                <code className="select-text break-all text-xs text-muted-foreground">{shipment.shipmentReference || shipment.id}</code>
                <Button type="button" variant="secondary" size="sm" aria-label="Copy shipment reference"
                  onClick={() => void copyReference(shipment.shipmentReference || shipment.id)}><Copy />Copy</Button>
              </div>
            </div>
          </div>
          <div className="flex items-center gap-6">
            <div className="flex flex-col items-end">
              <span className="text-[10px] font-bold uppercase tracking-widest text-muted-foreground">Last Updated</span>
              <span className="text-sm font-medium">{updatedAgo}</span>
            </div>
          </div>
        </div>
      </header>

      <main className={embedded ? "p-0" : "p-4 md:p-6"}>
        <section className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-lg border bg-card p-3" aria-label="Shipment actions">
          <div className="min-w-0">
            <p className="font-semibold">{shipment.shipmentReference || "Shipment"} · {needsShipmentConfirmation
              ? "Label purchased · Shipment needs confirmation" : shipment.status === "SHIPPED" ? "Shipped"
              : hasPurchasedLiveLabel ? "UPS label purchased · Awaiting shipment confirmation" : shipment.status === "DRAFT" ? "Draft" : shipment.status}</p>
            <p className="text-sm text-muted-foreground">{isDraft ? packedCount : shipment.items.reduce((sum, item) => sum + item.quantity, 0)} packed · {shipment.packages.length} {shipment.packages.length === 1 ? "package" : "packages"}
              {(shipment.carrier || shipment.serviceLevel) && <> · {[shipment.carrier, shipment.serviceLevel].filter(Boolean).join(" · ")}</>}</p>
            {shipment.trackingPackages?.map(track => <p key={track.trackingNumber} className="break-all text-sm">{track.source === "manual" ? "Manual tracking" : "Tracking"} {track.trackingNumber}</p>)}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {hasPurchasedLiveLabel && upsActivePurchase && upsActivePurchase.labels.every(label => !!label.packageId) &&
              <ShippingDocumentPrintDialog shipmentId={shipment.id} documentType="ups_label" purchaseId={upsActivePurchase.id}
                packageIds={upsActivePurchase.labels.map(label => label.packageId!)} label="Print / reprint label" />}
            {isDraft && (needsShipmentConfirmation || hasPurchasedLiveLabel || !autoConfirmLabel || !upsCarrierPermitted || hasManualTracking) &&
              <Button type="button" disabled={markShippedDisabled || (needsShipmentConfirmation && !upsStateLoaded)} onClick={() => void handleMarkShipped()}>{needsShipmentConfirmation ? "Finish shipment" : "MARK AS SHIPPED"}</Button>}
            {isDraft && (!hasPurchasedLiveLabel || markShippedDisabled) &&
              <Button type="button" variant="outline" onClick={() => shipmentPackagesSection.current?.scrollIntoView?.({ block: "start" })}>Review packages</Button>}
          </div>
          {isDraft && needsShipmentConfirmation && !upsStateLoaded && <p role="status" className="w-full text-sm">
            Load the saved label before finishing. <button type="button" className="underline" onClick={() => void reloadUpsState(shipment.id)}>Reload label</button>
          </p>}
          {lastError && needsShipmentConfirmation && <p role="alert" className="w-full text-sm text-destructive">{lastError.message}</p>}
        </section>
        <div className={`grid grid-cols-1 items-start gap-6 ${embedded ? "xl:grid-cols-[minmax(0,1fr)_300px]" : "xl:grid-cols-[320px_minmax(0,1fr)_300px]"}`}>
          <aside className={embedded ? "hidden" : "order-3 flex min-w-0 flex-col gap-4 xl:order-none"}>
            <div className="mb-2 flex items-center justify-between px-1">
              <h3 className="text-sm font-bold uppercase tracking-widest text-muted-foreground">Orders Included</h3>
              <span className="rounded bg-muted px-2 py-0.5 text-xs font-mono text-foreground">{shipment.orders.length.toString().padStart(2, "0")}</span>
            </div>

            {shipment.orders.map((orderRef) => {
              const order = ordersById[orderRef.orderId];
              const lineCount = order?.lineItems?.length ?? 0;
              const allocatedForOrder = (isDraft ? savedValidShipmentItems : shipment.items).filter(item => item.orderId === orderRef.orderId)
                .reduce((acc, item) => acc + Number(item.quantity || 0), 0);

              const addressPreview = destination ? shippingPartyAddressLines(destination).join(", ") : "Destination not recorded";

              return (
                <div key={orderRef.orderId} className="group relative mb-4 cursor-default rounded-lg border border-border bg-card p-4 transition-colors hover:border-primary/50">
                  <div className="mb-2 flex items-start justify-between">
                    <div>
                      <button
                        type="button"
                        className="text-sm font-bold text-primary underline-offset-2 hover:underline"
                        onClick={() => navigate(ROUTES.orders.detail(orderRef.orderId), { state: { referrer: buildReferrer(location) } })}
                      >
                        #{orderRef.orderNumber}
                      </button>
                      {resolveCustomerId(orderRef.orderId) ? (
                        <button
                          type="button"
                          className="block text-[10px] font-bold uppercase tracking-wider text-primary/90 underline-offset-2 hover:underline"
                          onClick={() => navigate(ROUTES.customers.detail(resolveCustomerId(orderRef.orderId) as string), { state: { referrer: buildReferrer(location) } })}
                        >
                          {order?.customer?.companyName || orderRef.customerName || "Customer"}
                        </button>
                      ) : (
                        <p className="text-[10px] font-bold uppercase tracking-wider text-muted-foreground">{order?.customer?.companyName || orderRef.customerName || "Customer"}</p>
                      )}
                    </div>
                    <span className="rounded border border-blue-500/20 bg-blue-500/10 px-2 py-0.5 text-[10px] font-bold uppercase text-blue-500">
                      {isDraft ? "Draft" : shipment.status}
                    </span>
                  </div>
                  <div className="mb-3">
                    <p className="text-xs font-medium text-muted-foreground">{allocatedForOrder} allocated across {lineCount} items</p>
                    <div className="mt-1.5 h-1 w-full overflow-hidden rounded-full bg-muted">
                      <div className="h-full bg-primary" style={{ width: lineCount > 0 ? `${Math.min(100, (allocatedForOrder / (lineCount || 1)) * 100)}%` : "0%" }} />
                    </div>
                  </div>
                  <div className="space-y-1.5 border-t border-border pt-2">
                    <div className="flex items-start gap-2">
                      <MapPinned className="mt-0.5 h-3.5 w-3.5 text-muted-foreground" />
                      <p className="text-[10px] leading-tight text-muted-foreground">{addressPreview}</p>
                    </div>
                  </div>
                </div>
              );
            })}
          </aside>

          <section className="order-1 flex min-w-0 flex-col gap-6 xl:order-none">
            <section ref={shippingAddressSection} className="rounded-xl border border-primary/30 bg-card p-4 md:p-5" aria-labelledby="shipment-destination-heading">
              <div className="flex flex-wrap items-center justify-between gap-2"><h2 id="shipment-destination-heading" className="flex items-center gap-2 text-lg font-bold"><MapPinned className="h-5 w-5 text-primary" />Ship To</h2><div className="flex items-center gap-2">{blindShipping && <span className="rounded border border-primary/30 bg-primary/10 px-2 py-1 text-xs font-semibold">Blind shipment</span>}{isDraft && <button type="button" className="rounded border px-3 py-1.5 text-xs font-semibold hover:bg-muted" onClick={() => editContext("destination")}>Edit Shipping Address</button>}{isDraft && <button type="button" className="rounded border px-3 py-1.5 text-xs font-semibold hover:bg-muted" onClick={() => editContext("sender")}>Edit Sender</button>}</div></div>
              <div className="mt-3 grid gap-4 sm:grid-cols-2"><div>{destination ? <address className="not-italic text-sm leading-relaxed">{shippingPartyAddressLines(destination).map((line, index) => <p key={index} className={index === 0 ? "font-semibold" : ""}>{line}</p>)}{destination.phone && <p className="mt-1">{destination.phone}</p>}{destination.email && <p className="break-all">{destination.email}</p>}</address> : <p className="text-sm text-muted-foreground">Destination not recorded for this shipment.</p>}</div><div><h3 className="mb-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground">{blindShipping ? "Alternate sender" : "Sender"}</h3>{sender ? <address className="not-italic text-sm leading-relaxed">{shippingPartyAddressLines(sender).map((line, index) => <p key={index}>{line}</p>)}{sender.phone && <p>{sender.phone}</p>}{sender.email && <p className="break-all">{sender.email}</p>}</address> : <p className="text-sm text-muted-foreground">{blindShipping ? "Alternate sender not recorded. No sender will be guessed." : documentSourceQuery.isLoading ? "Loading saved document sender..." : "Sender unavailable from the saved document source."}</p>}</div></div>
              {(missingDestination.length > 0 || missingBlindSender.length > 0) && <div role="alert" className="mt-3 space-y-2 rounded border border-destructive/30 bg-destructive/10 p-3 text-sm text-destructive">{missingDestination.length > 0 && <p>Shipping destination incomplete: {missingDestination.join(", ")} required. {isDraft && <button type="button" className="font-semibold underline" onClick={() => editContext("destination")}>Edit Shipping Address</button>}</p>}{missingBlindSender.length > 0 && <p>Blind Shipping sender incomplete: {missingBlindSender.join(", ")} required. {isDraft && <button type="button" className="font-semibold underline" onClick={() => editContext("sender")}>Edit Sender</button>}</p>}{!isDraft && <p>Historical shipping details are not reconstructed from live customer fields.</p>}</div>}
              {isDraft && !upsDraftLocked && (editingDestination || editingSender) && shippingContext && <div className="mt-4 space-y-4 border-t pt-4">
                {editingDestination && <fieldset><legend className="mb-2 text-sm font-semibold">Shipment destination</legend>
                  <ShippingPartyEditorFields party={shippingContext.destination} prefix="Ship To" onChange={(key, value) =>
                    setShippingContext(context => context && ({ ...context, source: 'staff', destination: { ...context.destination, [key]: value } }))} />
                  <SaveCustomerShippingAddress key={shipment.id} shipmentId={shipment.id} blindShipping={shippingContext.blindShipping} destination={shippingContext.destination}
                    prepareShipment={async()=>{
                      const destination = latestDraft.current.shippingContext?.destination;
                      const reviewed = JSON.stringify(destination);
                      if (!destination || !await flushDraft() || reviewed !== JSON.stringify(latestDraft.current.shippingContext?.destination)) {
                        throw new Error('The shipment address was not confirmed saved, or changed during saving. Review your retained entries and retry.');
                      }
                      const updatedAt = savedShipmentRevision.current ?? latestDraft.current.shipment?.updatedAt;
                      if (!updatedAt) throw new Error('Saved shipment revision is unavailable. Reload before updating the customer profile.');
                      return {updatedAt:new Date(updatedAt).toISOString(),destination};
                    }} />
                  <button type="button" className="mt-3 rounded border px-3 py-1.5 text-xs font-semibold disabled:opacity-50"
                    disabled={verifyingDestination || draftSaveState === 'saving'} onClick={() => void verifyDestination()}>
                    {verifyingDestination ? 'Verifying address…' : 'Verify Address'}</button>
                </fieldset>}
                {destinationVerification?.key === addressKey(shippingContext.destination) && <div className="rounded border p-3 text-xs" role="status">
                  <p><strong>{destinationVerification.result.status === 'verified' ? 'UPS matched address'
                    : destinationVerification.result.status === 'ambiguous' ? 'Multiple UPS candidates'
                    : destinationVerification.result.status === 'suggested' ? 'UPS suggested correction'
                    : destinationVerification.result.status === 'unsupported' ? 'Verification coverage unavailable'
                    : destinationVerification.result.status === 'no_match' ? 'No UPS match' : 'Verification unavailable'}</strong>: {destinationVerification.result.message}</p>
                  <p className="mt-1">Entered: {shippingPartyAddressLines(shippingContext.destination).join(', ')}</p>
                  {destinationVerification.result.candidates.map((candidate, index) => <div key={`${index}:${addressKey(candidate)}`} className="mt-2 border-t pt-2">
                    <p>UPS candidate {index + 1}: {shippingPartyAddressLines(candidate).join(', ')}</p>
                    {isDraft && !upsDraftLocked && <button type="button" className="mt-1 underline" onClick={() => acceptDestinationSuggestion(candidate)}>Accept this address</button>}
                  </div>)}
                  {destinationVerification.result.candidates.length > 0 && <p className="mt-2">The entered address remains in use unless you accept a candidate. Accepting saves through the shipment draft.</p>}
                </div>}
                {editingDestination && isSingleOrderShipment && <button type="button" className="w-fit rounded border px-3 py-1.5 text-xs font-semibold hover:bg-muted disabled:opacity-50" disabled={loadingOrderDestination} onClick={() => void useSavedOrderAddress()}>{loadingOrderDestination ? "Loading Order address..." : "Use saved Order address"}</button>}
                {editingSender && <label className="flex items-center gap-2 text-sm font-medium"><input type="checkbox" checked={shippingContext.blindShipping} onChange={event => enableBlindShipping(event.target.checked)} />Blind shipping: use an alternate sender</label>}
                {editingSender && shippingContext.blindShipping && <fieldset className="space-y-3"><legend className="text-sm font-semibold">Sender</legend>
                  <div className="flex flex-wrap gap-x-6 gap-y-2 text-sm">
                    <label className="flex items-center gap-2"><input type="radio" name="blind-sender-source" checked={shippingContext.blindSenderSource === "ordering_customer"} onChange={() => chooseSender("ordering_customer")} />Ordering Customer</label>
                    <label className="flex items-center gap-2"><input type="radio" name="blind-sender-source" checked={shippingContext.blindSenderSource !== "ordering_customer"} onChange={() => chooseSender("custom")} />Custom Sender</label>
                  </div>
                  {shippingContext.blindSenderSource !== "ordering_customer" && !shippingContext.blindSender?.address1 && shipment.orderingCustomer?.issue && <p className="text-xs text-muted-foreground">{shipment.orderingCustomer.issue} Enter a Custom Sender to ship.</p>}
                  {shippingContext.blindSenderSource === "ordering_customer"
                    ? <div className="min-w-0 rounded border bg-muted/30 p-3 text-sm">
                        {shippingContext.blindSender && <address className="not-italic leading-relaxed">{shippingPartyAddressLines(shippingContext.blindSender).map((line, index) => <p key={index} className="break-words">{line}</p>)}{shippingContext.blindSender.phone && <p>{shippingContext.blindSender.phone}</p>}{shippingContext.blindSender.email && <p className="break-all">{shippingContext.blindSender.email}</p>}</address>}
                        {shippingContext.blindSender && shippingPartyValidationErrors(shippingContext.blindSender).length > 0 && <p role="alert" className="mt-2 text-destructive">Ordering Customer sender is incomplete: {shippingPartyValidationErrors(shippingContext.blindSender).join(", ")}. Select Custom Sender to enter a complete sender.</p>}
                        {!shippingContext.blindSender && <p role="alert">Ordering Customer sender is unavailable. Select Custom Sender.</p>}
                        <p className="mt-2 text-xs text-muted-foreground">This sender is copied into the shipment draft; later Customer changes will not update it.</p>
                      </div>
                    : <ShippingPartyEditorFields party={shippingContext.blindSender ?? emptyShippingParty} prefix="Alternate sender" onChange={(key, value) =>
                      setShippingContext(context => { if (!context) return context; const blindSender = { ...emptyShippingParty, ...context.blindSender, [key]: value };
                        customSenderDraft.current = blindSender; return { ...context, source: 'staff', blindSenderSource: 'custom', blindSender }; })} />}
                </fieldset>}
                <p className="text-xs text-muted-foreground">Address edits autosave to this DRAFT shipment. Orders remain unchanged; updating the customer profile requires the explicit option above.</p>
              </div>}
            </section>

            <div ref={shipmentPackagesSection} className="scroll-mt-24 overflow-hidden rounded-xl border border-border bg-card">
              <div className="flex items-center justify-between border-b border-border bg-muted/30 px-6 py-3">
                <div><h3 className="text-sm font-bold uppercase tracking-wider">Packages</h3><p className="text-xs text-muted-foreground">{advancedPacking ? "Assign split quantities to physical packages." : "Package count is derived from package records."}</p></div>
                <Button type="button" variant="secondary" size="sm" aria-busy={addingPackage}
                  disabled={!isDraft || upsDraftLocked || addingPackage || initializingAllocations} onClick={() => void handleAddPackage()}>
                  {addingPackage ? 'ADDING...' : 'ADD BOX'}
                </Button>
              </div>
              <div className="divide-y divide-border">
                {shipment.packages.length === 0 ? <p className="p-5 text-sm text-muted-foreground">No packages yet. Create one to group physical contents and print a package ticket.</p> : shipment.packages.map((pkg, index) => {
                  const fields = index === 0 ? { weight: form.weight, length: form.length, width: form.width, height: form.height, notes: form.packageNotes } : packageFieldsById[pkg.id] ?? { weight: pkg.weightLbs ?? "", length: pkg.dimLengthIn ?? "", width: pkg.dimWidthIn ?? "", height: pkg.dimHeightIn ?? "", notes: pkg.notes ?? "" };
                  const updateFields = (key: keyof typeof fields, value: string) => index === 0 ? setForm(previous => ({ ...previous, [key === "notes" ? "packageNotes" : key]: value })) : setPackageFieldsById((previous) => ({ ...previous, [pkg.id]: { ...fields, [key]: value } }));
                  return <div key={pkg.id} className="px-6 py-4">
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <div>
                        <p className="font-semibold">{boxTitle(pkg.ordinal, shipment.packages)}</p>
                        <div className="flex flex-wrap items-center gap-2">
                          <code className="select-text break-all text-xs text-muted-foreground">{pkg.packageReference}</code>
                          <Button type="button" variant="secondary" size="sm" aria-label={`Copy Box ${pkg.ordinal} reference`}
                            onClick={() => void copyReference(pkg.packageReference)}><Copy />Copy</Button>
                        </div>
                      </div>
                      <div className="flex flex-wrap items-center gap-2"><span className="text-xs text-muted-foreground">{packedItems.filter(item => item.packageId === pkg.id).reduce((sum, item) => sum + item.quantity, 0)} saved eligible unit(s)</span>
                        {isDraft && !upsDraftLocked && <><Button type="button" variant="secondary" size="sm" disabled={addingPackage}
                          onClick={() => void handleAddPackage(pkg.id)}>Duplicate Box</Button>
                          <Button type="button" variant="outline" size="sm" disabled={addingPackage ||
                            draftShipmentItems.some(item => item.packageId === pkg.id && item.quantity > 0)}
                            title={draftShipmentItems.some(item => item.packageId === pkg.id && item.quantity > 0) ? 'Move or remove assigned quantities first' : undefined}
                            onClick={() => void handleRemovePackage(pkg.id)}>Remove Box</Button></>}</div></div>
                    <div className="mt-2"><h4 className="text-xs font-medium text-muted-foreground">Dimensions, weight & package notes</h4><div className="mt-3 grid grid-cols-2 gap-3 md:grid-cols-4">
                      {([['weight', 'Weight (lbs)'], ['length', 'Length (in)'], ['width', 'Width (in)'], ['height', 'Height (in)']] as const).map(([key, label]) => <label key={key} className="flex flex-col gap-1 text-[10px] font-bold uppercase tracking-widest text-muted-foreground">{label}<input type="text" inputMode="decimal" className="h-9 rounded border border-input bg-background px-2 text-sm normal-case" value={fields[key]} onChange={(event) => updateFields(key, event.target.value)} disabled={!isDraft || upsDraftLocked} /></label>)}
                      <label className="col-span-2 flex flex-col gap-1 text-xs font-medium text-muted-foreground md:col-span-4">UPS package type
                        <select aria-label={`UPS package type: ${pkg.packageReference}`} className="h-9 rounded border border-input bg-background px-2 text-sm normal-case" value={upsPackageTypes[pkg.id] ?? '02'} disabled={!isDraft || upsDraftLocked}
                          onChange={event => setUpsPackageTypes(previous => ({ ...previous, [pkg.id]: event.target.value as '02' | '21' }))}>
                          <option value="02">Customer supplied package</option><option value="21">UPS Express Box</option>
                        </select>
                      </label>
                      <label className="col-span-2 flex flex-col gap-1 text-xs font-medium text-muted-foreground md:col-span-4">Package Notes<textarea aria-label={`Package notes: ${pkg.packageReference}`} rows={2} className="resize-none rounded border border-input bg-background p-2 text-sm normal-case" value={fields.notes} onChange={(event) => updateFields('notes', event.target.value)} disabled={!isDraft || upsDraftLocked} /></label>
                    </div></div>
                  </div>;
                })}
              </div>
            </div>
            {isDraft && <section aria-label="Shipment carrier" className="rounded-xl border border-border bg-card p-4 space-y-2">
              <ShippingCarrierField label="Shipment Carrier" value={form.carrier}
                disabled={upsDraftLocked || !upsStateLoaded || upsPurchaseInFlight.current || payerSaving || payerDraft !== null}
                onChange={carrier => setForm(previous => ({ ...previous, carrier }))} />
              <p className="text-xs text-muted-foreground">This carrier controls rating and shipping for the shipment. Use Manual package tracking below for labels you already have.</p>
              {carrierSelectionRequired && <p role="alert" className="text-sm text-destructive">The linked Orders specify different carriers. Choose a carrier for this shipment.</p>}
              {carrierNameRequired && <p role="alert" className="text-sm text-destructive">Enter the carrier name.</p>}
              {!upsCarrierPermitted && !carrierSelectionRequired && <p className="text-xs text-muted-foreground">Enter tracking for labels obtained outside PrintersHero.</p>}
            </section>}
            {isDraft && upsCarrierPermitted && <section className="rounded-xl border border-border bg-card p-4 space-y-3" aria-label="UPS rates">
              <div><h3 className="text-sm font-bold">UPS carrier rate estimates</h3><p className="text-xs text-muted-foreground">Rates use the saved DRAFT destination and Company Settings origin. Selecting a service does not buy a label. Customer shipping charge is saved separately from UPS carrier cost.</p>
                <label className="mt-3 grid max-w-xs gap-1 text-xs font-medium">Planned Ship Date
                  <input aria-label="Planned Ship Date" type="date" value={form.shipDate} disabled={!isDraft || upsDraftLocked}
                    className="h-9 rounded border border-input bg-background px-2 text-sm" onChange={event => setForm(previous => ({ ...previous, shipDate: event.target.value }))} />
                </label>
                {!form.shipDate && <p className="mt-1 text-xs text-muted-foreground">Set a planned Ship Date to ask UPS for delivery estimates.</p>}
              </div>
              <div className="space-y-2 rounded-md border border-border p-3 text-sm">
                {upsPayer && <p><strong>UPS Billing</strong> · {upsPayerLabel(upsPayer)}</p>}
                {upsPayerQuery.isPending && <p className="text-muted-foreground">Loading UPS payer…</p>}
                {upsPayerQuery.isError && <div className="flex flex-wrap items-center gap-2">
                  <p role="alert">{upsPayerQuery.error.message}</p>
                  <Button type="button" size="sm" variant="outline" onClick={() => void upsPayerQuery.refetch()}>Retry</Button>
                </div>}
                {externalPayer && <p className="text-xs text-muted-foreground">UPS bills transportation to this account. PrintersHero can bill a separate handling charge.</p>}
                {payerDraft ? <>
                  <UpsPayerFields value={payerDraft === "choose" ? null : payerDraft} saved={upsPayer} onChange={setPayerDraft} disabled={payerSaving || upsDraftLocked} />
                  <div className="flex flex-wrap gap-2">
                    <Button type="button" size="sm" onClick={() => void saveUpsPayer()} disabled={payerDraft === "choose" || payerSaving || upsDraftLocked}>Save UPS payer</Button>
                    <Button type="button" size="sm" variant="outline" disabled={payerSaving}
                      onClick={() => { setPayerDraft(null); setPayerError(null); }}>Cancel</Button>
                  </div>
                </> : upsPayer && !upsDraftLocked && upsStateLoaded && !upsPayerQuery.isError && (
                  <Button type="button" size="sm" variant="outline" disabled={upsRatesLoading || upsChargePending || dispatchPending || upsPurchaseInFlight.current}
                    onClick={() => { setPayerError(null); setPayerDraft(upsPayer.mode === "conflict" ? "choose" : upsPayerDraft(upsPayer)); }}>
                    {upsPayer.mode === 'conflict' ? "Choose UPS payer" : externalPayer ? "Edit UPS payer" : "Change UPS payer"}
                  </Button>
                )}
                {payerError && <p role="alert" className="text-destructive">{payerError}</p>}
              </div>
              <Button type="button" size="sm" variant={selectedUpsRate && upsQuoteId && !upsRatesStale ? 'secondary' : 'default'}
                aria-busy={upsRatesLoading} disabled={rateBlockerCodes.length > 0}
                aria-describedby={rateBlockerCodes.length ? upsBlockerId + "-rates" : undefined}
                onClick={() => void requestUpsRates()}>{upsRatesLoading ? 'Getting UPS rates…' : 'Get UPS Rates'}</Button>
              {rateBlockerCodes.length > 0 && <div id={upsBlockerId + "-rates"} className="space-y-2 text-sm" aria-live="polite">
                <ul className="list-disc space-y-1 pl-5">{rateBlockerCodes.map(reason => <li key={reason}>{shipmentRateBlockerText[reason]}</li>)}</ul>
                {trackingDirty && !trackingBusy && <Button type="button" size="sm" variant="outline"
                  onClick={() => setTrackingEdits({})}>Discard manual tracking edits</Button>}
              </div>}
              {externalPayer && upsQuoteId && !upsRatesStale && upsRates?.some(rate => !rate.negotiated) && <p className="text-xs text-muted-foreground">
                For options marked published, UPS did not return the customer's negotiated rates. The final UPS charge may differ.
              </p>}
              {upsRateError && upsQuoteId && !upsRatesStale && <p role="alert" className="text-sm text-destructive">{upsRateError}</p>}
              {!upsDraftLocked && !upsRatesStale && upsQuoteId && <p role="status" className="text-xs text-muted-foreground">{quoteExpired
                ? 'UPS quote expired; displayed rates are for reference. Buy will refresh the selected service first.'
                : `UPS quote available until ${upsQuoteExpiresAt ? new Date(upsQuoteExpiresAt).toLocaleTimeString() : 'the server expiry time'}.`}</p>}
              {originVerification && <p className="text-xs text-muted-foreground">Shop origin verification: {originVerification.message}</p>}
              {destinationVerification?.key === addressKey(shippingContext?.destination) &&
                <p className="text-xs text-muted-foreground">Ship To verification: {destinationVerification.result.message}</p>}
              {upsRates && <div className="space-y-2" role="status">{upsRates.map(rate => <label key={rate.optionId} className="flex items-start gap-2 rounded border p-2 text-sm">
                <input type="radio" name="ups-rate" checked={selectedUpsOptionId === rate.optionId} disabled={upsDraftLocked || upsChargePending || upsRatesStale || !upsQuoteId} onChange={() => setSelectedUpsOptionId(rate.optionId)} aria-label={`Select ${rate.serviceName} ${rate.currency} ${rate.total} estimate${rate.estimatedArrival ? ` arriving ${rate.estimatedArrival}` : ''}`} />
                <span><strong>{rate.serviceName}</strong> · {rate.currency} {rate.total} {externalPayer ? (rate.negotiated ? 'customer UPS account estimate' : 'published UPS estimate') : rate.negotiated ? 'negotiated account rate' : 'UPS returned rate'}
                  <span className="block text-xs text-muted-foreground">{rate.estimatedArrival && /^\d{4}-\d{2}-\d{2}$/.test(rate.estimatedArrival)
                    ? `${rate.deliveryCommitment === 'guaranteed' ? 'UPS committed arrival' : 'Estimated arrival'}: ${new Intl.DateTimeFormat('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' }).format(new Date(`${rate.estimatedArrival}T12:00:00Z`))}${rate.estimatedDeliveryTime ? ` by ${formatUpsDeliveryTime(rate.estimatedDeliveryTime)}` : ''}`
                    : `Delivery estimate unavailable${!form.shipDate ? ' — set a planned Ship Date and request rates again' : ' — UPS did not return an arrival date for this service'}`}</span></span>
              </label>)}</div>}
              {isReplacement && <p className="text-xs text-muted-foreground">Replacement labels use the existing customer shipping charge.</p>}
              {hasManualTracking && <p className="text-xs text-muted-foreground">UPS rates cover boxes without external tracking.</p>}
              {selectedUpsRate && upsQuoteId && upsCustomerCharges.length > 1 && <p className="text-xs text-amber-700">Combined shipment: review the customer charge on each linked Order.</p>}
              {upsEnvironment === 'test' && <p role="status" className="flex items-start gap-2 rounded-md border border-amber-500 bg-secondary p-3 text-sm text-secondary-foreground">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                <span><strong>UPS TEST MODE.</strong> Label purchases here are simulated. Test labels and tracking cannot be used for real shipping.</span>
              </p>}
              <div className="space-y-2 rounded border p-3 text-sm">
                {selectedUpsRate && upsQuoteId && <p>Selected service: <strong>{selectedUpsRate.serviceName}</strong> · {externalPayer ? (selectedUpsRate.negotiated ? 'Customer UPS account estimate' : 'Published UPS estimate') : 'Estimated UPS carrier cost'}: <strong>{selectedUpsRate.currency} {selectedUpsRate.total}</strong>{selectedUpsRate.estimatedArrival && <> · Arrival {selectedUpsRate.estimatedArrival}</>}</p>}
                {singleCustomerCharge && selectedUpsRate && upsQuoteId && displayedCustomerCharge !== null && <p>
                  Customer charge: <strong>${(displayedCustomerCharge / 100).toFixed(2)}</strong>{customerChargeMode && <> ({customerChargeMode})</>}
                  {useAutomaticCharge && customerShippingHandlingFeeCents > 0 &&
                    <span className="block text-xs text-muted-foreground">Includes ${(customerShippingHandlingFeeCents / 100).toFixed(2)} company handling.</span>}
                </p>}
                {customerChargeControls}
                {autoConfirmLabel && <p className="text-xs text-muted-foreground">
                  {shipment.shipmentReference || "This shipment"} · Labels for {shipment.packages.filter(pkg => !pkg.manualTrackingNumber).map(pkg => "Package " + pkg.ordinal).join(", ") || "no remaining packages"}.
                  {shipment.packages.filter(pkg => !pkg.manualTrackingNumber).length > 1 && " Shipment confirmation follows matching the labels to their boxes."}
                </p>}
                <Button type="button" size="sm" aria-busy={upsActionPending}
                  disabled={purchaseBlockers.length > 0} aria-describedby={purchaseBlockers.length ? upsBlockerId : undefined}
                  onClick={() => void buySelectedUpsLabel()}>{upsActionPending ? 'Purchasing…' : upsEnvironment === 'test' ? 'Create Test UPS Label' : autoConfirmLabel ? 'Buy label & mark shipped' : 'Buy UPS Label'}</Button>
                {purchaseBlockers.length > 0 && <div id={upsBlockerId} role="status" className="space-y-1 text-sm text-foreground">
                  <p className="font-semibold">Cannot purchase label</p>
                  <ul className="list-disc space-y-2 pl-5">
                    {purchaseBlockers.map(blocker => <li key={blocker.key}>
                      {blocker.text}
                      {blocker.action && <Button type="button" variant="outline" size="sm" className="ml-2"
                        onClick={blocker.action.run}>{blocker.action.label}</Button>}
                    </li>)}
                  </ul>
                </div>}
                {upsPurchaseError && <p role="alert" className="text-sm text-destructive">{upsPurchaseError}</p>}
              </div>
            </section>}
            {upsCustomerCharges.length > 0 && <section aria-label="Shipping billing" className="space-y-3 rounded-xl border border-border bg-card p-4">
              <h3 className="text-sm font-bold">Shipping billing</h3>
              {upsCustomerCharges.map(row => {
                const automaticPreview = useAutomaticCharge && row === editableCustomerCharge;
                const editedPreview = editedChargeReady && row === editableCustomerCharge;
                const displayCents = automaticPreview ? selectedRateChargeCents : editedPreview ? chargeCents
                  : row.shippingChargeDecision === 'unset' ? (externalPayer ? 0 : null) : row.shippingCents;
                return (
                  <div key={row.orderId} className="space-y-1 text-sm">
                    {automaticPreview && selectedUpsRate && <p>{selectedUpsRate.serviceName} · Estimated carrier cost: {selectedUpsRate.currency} {selectedUpsRate.total}</p>}
                    <p>Customer shipping charge · Order {row.orderNumber}: <strong>{displayCents === null ? 'Unset' : `USD ${(displayCents / 100).toFixed(2)}`}</strong></p>
                    {automaticPreview && <p className="text-xs text-muted-foreground">Automatically based on the selected UPS rate. Editable. Buying the label saves this amount.</p>}
                    {editedPreview && <p className="text-xs text-muted-foreground">{isDraft && upsCarrierPermitted ? 'Manual amount. Buying the label saves this amount.' : 'Manual amount. Save it to update the customer shipping charge.'}</p>}
                    {!automaticPreview && !editedPreview && row.shippingChargeDecision === 'ups_rate' &&
                      <p className="text-xs text-muted-foreground">Saved from a UPS rate.</p>}
                    <p>Billing status: {row.billingStatus === 'invoiced' ? 'Invoiced' : row.billingStatus === 'review'
                      ? 'Review in Invoices' : externalPayer && displayCents === 0 ? 'Transportation billed by UPS'
                        : row.billingStatus === 'no_charge' ? 'Free shipping' : 'Not yet invoiced'}</p>
                    {row.billedInvoice && <Button type="button" variant="outline" size="sm"
                      onClick={() => navigate(ROUTES.invoices.detail(row.billedInvoice!.id))}>
                      Open Invoice {row.billedInvoice.displayNumber ?? row.billedInvoice.invoiceNumber}
                    </Button>}
                    {row.billingStatus === 'review' && !row.billedInvoice && <Button type="button" variant="outline" size="sm"
                      onClick={() => navigate(ROUTES.orders.detail(row.orderId))}>Review Order invoices</Button>}
                  </div>
                );
              })}
              {(shipment.status === 'SHIPPED' || (isDraft && !upsCarrierPermitted)) && customerChargeControls}
            </section>}
            {(upsLabelHistory.length > 0 || upsActionError || upsActionMessage) && <section ref={upsLabelHistorySection} aria-label="UPS label history" className="rounded-xl border border-border bg-card p-4 space-y-3">
              <h3 className="text-sm font-bold">UPS labels and carrier cost</h3>
              {upsActionError && <p role="alert" className="text-sm text-destructive">{upsActionError}</p>}
              {upsActionMessage && <p role="status" className="text-sm">{upsActionMessage}</p>}
              {upsLabelHistory.map(purchase => purchase.status === 'REJECTED'
                ? <details key={purchase.id} className="rounded border border-border px-3 py-2 text-sm"
                    open={purchase.id === upsLabelHistory.at(-1)?.id}>
                    <summary className="cursor-pointer rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                      <strong>UPS rejected this label request</strong>
                      {' · '}{purchase.serviceName}
                      {purchase.rejection && <> · <time dateTime={purchase.rejection.failedAt}>
                        {new Date(purchase.rejection.failedAt).toLocaleString()}
                      </time></>}
                    </summary>
                    <div className="mt-2 space-y-1 text-xs">
                      <p className="break-words text-destructive">{purchase.rejection?.providerDescription ?? 'No provider explanation is available for this attempt.'}</p>
                      {purchase.rejection?.affectedField && <p>Review {purchase.rejection.affectedField}.</p>}
                      <p className="break-words text-muted-foreground">
                        {purchase.rejection?.httpStatus ? "HTTP " + purchase.rejection.httpStatus : purchase.errorCode}
                        {purchase.rejection?.providerCode && <> · UPS code {purchase.rejection.providerCode}</>}
                        {purchase.rejection?.requestReference && <> · Request reference <span className="break-all">{purchase.rejection.requestReference}</span></>}
                      </p>
                      {purchase.transportationPayer?.mode && purchase.transportationPayer.mode !== 'company' && <p>
                        UPS transportation payer · {upsPayerLabel(purchase.transportationPayer)}
                      </p>}
                      <p>Original UPS estimate: {purchase.estimateCurrency} {(purchase.estimateCents / 100).toFixed(2)} · Carrier cost not confirmed</p>
                    </div>
                  </details>
                : <div key={purchase.id} className="rounded border p-3 text-sm space-y-2">
                <p><strong>{purchase.serviceName}</strong> · {purchase.environment === 'test' && purchase.status === 'PURCHASED' ? 'TEST LABEL CREATED' : purchase.status.replaceAll('_', ' ')}
                  {purchase.environment === 'test' && purchase.status !== 'PURCHASED' && ' · Sandbox / Test'}
                  {purchase.environment === 'unknown' && ' · Environment unverified'}
                  {purchase.providerShipmentId && <> · UPS {purchase.providerShipmentId}</>}
                </p>
                {(purchase.environment !== 'live' || purchase.labels.some(label => label.trackingNumber.toUpperCase() === '1ZXXXXXXXXXXXXXXXX')) &&
                  <p role="alert" className="text-xs font-semibold text-amber-700">This label is not verified for real shipping. Do not dispatch or print it as a shipping label. Historical environment is unverified unless explicitly recorded.</p>}
                <p>Original UPS estimate: {purchase.estimateCurrency} {(purchase.estimateCents / 100).toFixed(2)} · Recorded UPS carrier cost: {purchase.carrierCostCents == null ? 'Not confirmed' : `${purchase.carrierCurrency} ${(purchase.carrierCostCents / 100).toFixed(2)}`}</p>
                                {purchase.transportationPayer && purchase.transportationPayer.mode !== 'company' && <p>
                  UPS transportation payer · {upsPayerLabel(purchase.transportationPayer)}
                </p>}
                {purchase.carrierCostCents != null && (!purchase.transportationPayer || purchase.transportationPayer.mode === 'company') && <p className="text-xs text-muted-foreground">
                  {purchase.carrierCurrency === purchase.estimateCurrency
                    ? `Difference from estimate: ${purchase.carrierCurrency} ${((purchase.carrierCostCents - purchase.estimateCents) / 100).toFixed(2)}.`
                    : 'Estimate and purchased cost use different currencies; conversion is needed to compare them.'}
                  {' '}Buying this label did not change the customer shipping charge.</p>}
                {purchase.status === 'VOID_ACCEPTED' && <p className="text-xs text-amber-700">UPS accepted the void request. Carrier credit is not confirmed; original cost remains recorded.</p>}
                {purchase.status === 'EXTERNAL_CANCEL_REPORTED' && <p className="text-xs text-amber-700">Operator reported external cancellation: {purchase.externalCancelReason}. UPS void and carrier credit are not confirmed here.</p>}
                {purchase.status === 'SAMPLE_RETIRED' && <p className="text-xs text-amber-700">Sample label retired locally. Original label, cost, and audit history remain. No UPS void or carrier credit was confirmed.</p>}
                {purchase.adjustments?.map(adjustment => <p key={adjustment.id} className="text-xs">{adjustment.kind === 'CONFIRMED_CREDIT' ? 'Confirmed carrier credit' : 'Carrier cost adjustment'}: {adjustment.currency} {(adjustment.amountCents / 100).toFixed(2)} · {adjustment.providerReference}</p>)}
                {purchase.errorCode && <p className="text-xs text-destructive">Carrier action needs review: {purchase.errorCode}</p>}
                {purchase.status === 'UNCERTAIN' && <UpsPurchaseRecovery shipmentId={shipment.id} purchaseId={purchase.id} canRecover={purchase.canRecoverRecordedPurchase === true} savedResponseAvailable={purchase.savedPurchaseResponseAvailable === true} onChanged={async () => { acceptCarrierReadback((await shipmentQuery.refetch()).data); await refreshUpsState(shipment.id); }} />}
                {purchase.voidProviderCode && <p className="text-xs text-destructive">UPS void response code: {purchase.voidProviderCode}</p>}
                {purchase.status === 'MAPPING_REQUIRED' && <div className="rounded border border-amber-500 p-3 space-y-2">
                  <p role="alert" className="text-xs font-semibold">UPS completed this purchase, but its response did not identify which saved box owns each label. Preview each label and match the printed box reference. Printing and dispatch remain blocked until all labels are matched. Do not buy again.</p>
                  {purchase.labels.map(label => <label key={label.id} className="flex flex-wrap items-center gap-2 text-xs">
                    <span>UPS label {label.providerResultOrdinal ?? '?'} · {label.trackingNumber}</span>
                    <Button type="button" variant="secondary" size="sm" onClick={() => void openUpsLabel(purchase.id, label, false)}>Preview label</Button>
                    <select aria-label={`Box for UPS label ${label.trackingNumber}`} className="rounded border bg-background p-1"
                      value={boxByUpsLabelId[label.id] ?? ''} onChange={event => { setBoxByUpsLabelId(previous => ({ ...previous, [label.id]: event.target.value })); setBoxMappingConfirmed(false); }}>
                      <option value="">Select physical box</option>
                      {shipment.packages.filter(pkg => !purchase.packageIds || purchase.packageIds.includes(pkg.id))
                        .map(pkg => <option key={pkg.id} value={pkg.id}>Box {pkg.ordinal} · {pkg.packageReference}</option>)}
                    </select>
                  </label>)}
                  <label className="flex items-start gap-2 text-xs"><input type="checkbox" checked={boxMappingConfirmed}
                    onChange={event => setBoxMappingConfirmed(event.target.checked)} />I checked each label’s printed box reference against the selected physical box.</label>
                  <Button type="button" variant="outline" size="sm" disabled={upsActionPending || !boxMappingConfirmed ||
                    purchase.labels.some(label => !boxByUpsLabelId[label.id]) ||
                    new Set(purchase.labels.map(label => boxByUpsLabelId[label.id])).size !== purchase.labels.length}
                    onClick={() => void verifyBoxMapping(purchase)}>Save verified box mapping</Button>
                </div>}
                {purchase.status === 'PURCHASED' && purchase.environment === 'live' && purchase.labels.length > 1 &&
                  purchase.labels.every(label => label.packageId && label.trackingNumber.toUpperCase() !== '1ZXXXXXXXXXXXXXXXX') &&
                  <div className="flex flex-wrap items-center gap-2">
                    <ShippingDocumentPrintDialog shipmentId={shipment.id} documentType="ups_label" purchaseId={purchase.id}
                      packageIds={shipment.packages.map(pkg => pkg.id)} label="Print All Labels" />
                    <Button type="button" variant="secondary" size="sm" onClick={() => void downloadAllUpsLabels(purchase.id)}>Download All Labels</Button>
                  </div>}
                {purchase.labels.map(label => {
                  const box = shipment.packages.find(pkg => pkg.id === label.packageId);
                  const printable = purchase.environment === 'live' && label.trackingNumber.toUpperCase() !== '1ZXXXXXXXXXXXXXXXX';
                  return <div key={label.id} className="space-y-2 rounded border border-border p-2">
                    <p className="break-words">{box ? boxTitle(box.ordinal, shipment.packages) : label.packageId ? 'Box' : 'Unmatched label'} · {label.trackingNumber}</p>
                    {purchase.status === 'PURCHASED' && label.packageId && <div className="flex flex-wrap items-center gap-2">
                      {printable && <ShippingDocumentPrintDialog shipmentId={shipment.id} documentType="ups_label" purchaseId={purchase.id} packageId={label.packageId} label="Direct Print" />}
                      <Button type="button" variant="secondary" size="sm" onClick={() => void openUpsLabel(purchase.id, label, printable)}>
                        {printable ? 'Preview / Browser Print' : 'Preview evidence'}
                      </Button>
                      {printable && <Button type="button" variant="secondary" size="sm" onClick={() => void downloadUpsLabel(purchase.id, label, purchase.environment, true)}>Download 4 × 6 PDF</Button>}
                      <Button type="button" variant="secondary" size="sm" onClick={() => void downloadUpsLabel(purchase.id, label, purchase.environment)}>Download evidence</Button>
                    </div>}
                  </div>;
                })}
                {['PURCHASED', 'MAPPING_REQUIRED', 'VOID_UNCERTAIN', 'VOID_REQUESTING', 'VOID_ACCEPTED', 'EXTERNAL_CANCEL_REPORTED'].includes(purchase.status) && <UpsLabelVoidControl shipmentId={shipment.id} shipmentReference={shipment.shipmentReference || shipment.id} shipmentStatus={shipment.status} purchaseId={purchase.id} onChanged={async () => {
                  acceptCarrierReadback((await shipmentQuery.refetch()).data);
                  await Promise.all([refreshUpsState(shipment.id), ...(canReviewRepack ? [repackAvailability.refetch()] : [])]);
                }} />}
                {['PURCHASED', 'MAPPING_REQUIRED'].includes(purchase.status) && <Button type="button" variant="outline" size="sm" disabled={upsActionPending} onClick={() => setExternalCancelPurchaseId(purchase.id)}>Report external cancellation</Button>}
                {isDraft && purchase.status === 'PURCHASED' && purchase.environment !== 'live' &&
                  purchase.providerShipmentId?.toUpperCase() === '1ZXXXXXXXXXXXXXXXX' && purchase.labels.length > 0 &&
                  purchase.labels.every(label => label.trackingNumber.toUpperCase() === '1ZXXXXXXXXXXXXXXXX') &&
                  <Button type="button" variant="outline" size="sm" disabled={upsActionPending}
                    onClick={() => setRetireSamplePurchaseId(purchase.id)}>Retire sample label for replacement</Button>}
                {retireSamplePurchaseId === purchase.id && <div className="space-y-2 rounded border border-amber-500 p-2">
                  <p className="text-xs">Owner/Admin review: this retires only the saved placeholder label. It does not contact UPS, confirm a void or refund, change the customer charge, or mark the shipment shipped. The original evidence remains in history.</p>
                  {purchase.environment === 'unknown' && <p className="text-xs font-semibold">This historical label’s environment is unverified. Confirm test-mode provenance and record its evidence before proceeding.</p>}
                  <textarea aria-label="Sample retirement reason" className="w-full rounded border p-2" value={retireSampleReason}
                    onChange={event => setRetireSampleReason(event.target.value)} placeholder="Why is this sample label being replaced?" />
                  <input aria-label="Test environment evidence reference" className="w-full rounded border p-2" value={retireSampleEvidence}
                    onChange={event => setRetireSampleEvidence(event.target.value)} placeholder="Deployment, UPS account, or support evidence reference" />
                  <Button type="button" variant="outline" size="sm" disabled={upsActionPending || retireSampleReason.trim().length < 10 ||
                    (purchase.environment === 'unknown' && retireSampleEvidence.trim().length < 8)} onClick={() => void retireSampleLabel()}>Retire saved sample</Button>
                  <Button type="button" variant="secondary" size="sm" className="ml-2" onClick={() => setRetireSamplePurchaseId(null)}>Cancel</Button>
                </div>}
                {purchase.status === 'PURCHASED' && upsEnvironment !== null && purchase.environment !== upsEnvironment &&
                  <p className="text-xs text-amber-700">Provider void requires a connection to this label’s original {purchase.environment === 'unknown' ? 'verified' : purchase.environment} environment. Use carrier support for historical unverified labels.</p>}
                {externalCancelPurchaseId === purchase.id && <div className="space-y-2 rounded border p-2"><p className="text-xs">This records an operator report only. It does not call UPS, refund a carrier cost, or reverse fulfillment.</p><textarea aria-label="External cancellation reason" className="w-full rounded border p-2" value={externalCancelReason} onChange={event => setExternalCancelReason(event.target.value)} placeholder="Reason" /><input aria-label="External cancellation reference" className="w-full rounded border p-2" value={externalCancelReference} onChange={event => setExternalCancelReference(event.target.value)} placeholder="UPS or support reference, if available" /><button type="button" className="rounded border px-2 py-1 text-xs" disabled={upsActionPending || externalCancelReason.trim().length < 3} onClick={() => void recordExternalCancellation()}>Record external cancellation</button><button type="button" className="ml-2 rounded border px-2 py-1 text-xs" onClick={() => setExternalCancelPurchaseId(null)}>Cancel</button></div>}
                {purchase.carrierCostCents != null && <Button type="button" variant="outline" size="sm" onClick={() => setCarrierAdjustmentPurchaseId(purchase.id)}>Record carrier credit / adjustment</Button>}
                {carrierAdjustmentPurchaseId === purchase.id && <div className="space-y-2 rounded border p-2"><p className="text-xs">Use carrier billing evidence. A void request alone does not prove a credit.</p><select aria-label="Carrier adjustment type" className="w-full rounded border p-2" value={carrierAdjustmentKind} onChange={event => setCarrierAdjustmentKind(event.target.value as 'CONFIRMED_CREDIT' | 'CARRIER_ADJUSTMENT')}><option value="CONFIRMED_CREDIT">Confirmed carrier credit</option><option value="CARRIER_ADJUSTMENT">Later carrier cost adjustment (+ or −)</option></select><input aria-label="Carrier adjustment amount" type="number" step="0.01" className="w-full rounded border p-2" value={carrierAdjustmentAmount} onChange={event => setCarrierAdjustmentAmount(event.target.value)} placeholder="Amount in carrier currency" /><input aria-label="Carrier adjustment reference" className="w-full rounded border p-2" value={carrierAdjustmentReference} onChange={event => setCarrierAdjustmentReference(event.target.value)} placeholder="UPS statement or credit reference" /><button type="button" className="rounded border px-2 py-1 text-xs" disabled={upsActionPending || !carrierAdjustmentAmount || !carrierAdjustmentReference.trim()} onClick={() => void recordCarrierAdjustment(purchase)}>Record evidence</button><button type="button" className="ml-2 rounded border px-2 py-1 text-xs" onClick={() => setCarrierAdjustmentPurchaseId(null)}>Cancel</button></div>}
              </div>)}
            </section>}
            {!isReversed && <PackageTrackingPanel shipment={shipment} busy={trackingBusy} edits={trackingEdits} setEdits={setTrackingEdits}
              editable={isDraft && !upsActionPending && upsStateLoaded && (!upsActivePurchase || upsActivePurchase.status === 'PURCHASED')}
              onSave={savePackageTracking} />}
            {shipment.reversal && (isReversed
              ? <ReversedShipmentHistory reversal={shipment.reversal} shipment={shipment} purchases={upsLabelHistory} loading={!upsStateLoaded && !upsActionError} error={!upsStateLoaded && Boolean(upsActionError)} />
              : <ReversedShipmentHistory reversal={shipment.reversal} {...predecessor} onOpen={() => openRelatedShipment(shipment.reversal!.originalShipmentId)} />)}
            {!isReversed && !isReplacement && !hasManualTracking && (isDraft || shipment.trackingPackages?.some(track => track.source === 'legacy')) &&
              <section className="overflow-hidden rounded-xl border border-border bg-card">
                <div className="border-b border-border bg-muted/30 px-4 py-3"><h3 className="text-sm font-bold">Carrier &amp; Tracking</h3></div>
                <div className="grid grid-cols-1 gap-3 p-4 sm:grid-cols-2">
                  {([["carrier", "Carrier"], ["serviceLevel", "Service Level"], ["trackingNumber", "Tracking Number"]] as const)
                    .filter(([key]) => !(isDraft && key === 'carrier') &&
                      (key !== 'trackingNumber' || shipment.packages.length <= 1 || shipment.trackingPackages?.some(track => track.source === 'legacy')))
                    .map(([key, label]) => <label key={key} className="grid min-w-0 gap-1 text-xs font-medium text-muted-foreground">{label}<div className="flex gap-1">
                      <input aria-label={label} type="text" className="h-9 min-w-0 flex-1 rounded border border-input bg-background px-2 text-sm text-foreground"
                        value={form[key]} disabled={!isDraft || upsDraftLocked} onChange={event => setForm(previous => ({ ...previous, [key]: event.target.value }))} />
                      {key === 'trackingNumber' && form.trackingNumber && <button type="button" aria-label="Copy tracking number" className="rounded border px-2 hover:bg-muted"
                        onClick={() => navigator.clipboard?.writeText(form.trackingNumber)}><Copy className="h-4 w-4" /></button>}
                    </div></label>)}
                </div>
              </section>}
            <div ref={packingSection} className="overflow-hidden rounded-xl border border-border bg-card">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-muted/30 px-4 py-3">
                <h3 className="text-sm font-bold uppercase tracking-wider">Items in Shipment</h3>
                {canFillPackageOne && isDraft && !upsDraftLocked && <Button type="button" variant="outline" size="sm"
                  disabled={fillPackageOne} onClick={() => setFillPackageOne(true)}>Fill Package 1 with available quantities</Button>}
                <span className="text-xs text-muted-foreground">{lineItemsByOrder.reduce((acc, group) => acc + group.lineItems.length, 0)} items total across {lineItemsByOrder.length} orders</span>
              </div>
              {!advancedPacking && <div className="flex flex-wrap items-center justify-between gap-3 p-6 text-sm"><div><p className="font-semibold">Items packed: {packedCount}</p><p className="mt-1 text-muted-foreground">Choose how many units are leaving now. Reduce Qty in this shipment for a partial shipment; set zero to leave a line out.</p></div>{isDraft && !upsDraftLocked && <Button type="button" variant="secondary" size="sm" onClick={() => setSplitMode(true)}>Split Shipment / Packages</Button>}</div>}
              <div>
                <table className="block w-full text-left">
                  <thead className="sr-only">
                    <tr className="border-b border-border bg-muted/30">
                      {lineItemsByOrder.length > 1 && <th className="px-6 py-3 text-[10px] font-bold uppercase tracking-widest text-muted-foreground">Order Ref</th>}
                      <th className="px-4 py-3 text-[10px] font-bold uppercase tracking-widest text-muted-foreground">Artwork / Item</th>
                      <th className="px-6 py-3 text-center text-[10px] font-bold uppercase tracking-widest text-muted-foreground">Ordered</th>
                      <th className="px-6 py-3 text-center text-[10px] font-bold uppercase tracking-widest text-muted-foreground">Remaining</th>
                      <th className="px-6 py-3 text-center text-[10px] font-bold uppercase tracking-widest text-muted-foreground">Qty in this shipment</th>
                      <th className="px-6 py-3 text-center text-[10px] font-bold uppercase tracking-widest text-muted-foreground">Package</th>
                    </tr>
                  </thead>
                  <tbody className="block divide-y divide-border">
                    {loadingOrders && (
                      <tr className="block">
                        <td colSpan={lineItemsByOrder.length > 1 ? 6 : 5} className="block px-4 py-6 text-center text-sm text-muted-foreground">
                          <span className="inline-flex items-center gap-2">
                            <Loader2 className="h-4 w-4 animate-spin" />
                            Loading order line items...
                          </span>
                        </td>
                      </tr>
                    )}

                    {!loadingOrders && lineItemsByOrder.map((group) => (
                      <Fragment key={group.orderId}>
                        <tr key={`${group.orderId}-header`} className="block bg-muted/20">
                          <td className="block px-4 py-2" colSpan={lineItemsByOrder.length > 1 ? 6 : 5}>
                            <div className="flex items-center gap-2">
                              <span className="text-[10px] font-bold uppercase text-primary">Order #{group.orderNumber}</span>
                              {isDraft && !embedded && group.lineItems.some(item => item.production.productionRequired) && <FulfillmentProductionOverride orderId={group.orderId} orderNumber={group.orderNumber} canOverride={fulfillmentByOrderId[group.orderId]?.permissions?.canConfirmPhysicalReadiness === true} />}
                              <span className="h-px flex-1 bg-border" />
                            </div>
                          </td>
                        </tr>

                        {group.lineItems.map((item) => {
                          const value = allocationInputByLineItemId[item.id] ?? String(allocatedByLineItemId[item.id] ?? 0);
                          const hasError = validationErrors.has(item.id);
                          const splits = shipment.items.filter(allocation => allocation.orderLineItemId === item.id);
                          const addedSplits = newSplitRows.filter(row => row.orderLineItemId === item.id);
                          const isSplit = splits.length > 1 || addedSplits.length > 0;
                          const splitRows = [...splits.map(row => ({ ...row, newlyAdded: false })),
                            ...addedSplits.map(row => ({ ...row, newlyAdded: true }))];
                          const availability = availabilityByLineItemId.get(item.id);
                          const productionOutstanding = item.production.productionRequired &&
                            item.production.productionCompleteQuantity < item.production.orderedQuantity;
                          const availableForThisDraft = availability
                            ? Math.max(0, Math.min(availability.remainingQuantity, availability.readyQuantity) - availability.reservedElsewhere)
                            : 0;
                          return (
                            <tr key={item.id} className="grid grid-cols-2 gap-3 p-4 sm:grid-cols-4">
                              {lineItemsByOrder.length > 1 && <td className="col-span-2 block text-xs font-mono text-muted-foreground sm:col-span-4">#{group.orderNumber}</td>}
                              <td className="col-span-2 block min-w-0 sm:col-span-4">
                                <div className="flex min-w-0 items-start gap-3"><div className="max-w-[140px] shrink-0">{item.artwork.length ? <div className="flex flex-wrap gap-1">{item.artwork.map((file, index) => <button key={`${file.id}-${file.fileRecordId}`} type="button" aria-label={`View artwork ${file.fileName} for ${item.label}, Order ${group.orderNumber}`} title={`${file.fileName} (${file.role || "artwork"})`} className="flex h-16 w-16 items-center justify-center overflow-hidden rounded border border-border bg-muted/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" onClick={() => setArtworkViewer({ attachments: toAttachmentViewerAttachments(item.artwork).map(file => ({ ...file, orderNumber: group.orderNumber })), initialIndex: index })}><AuthenticatedArtworkThumbnail fileRecordId={file.fileRecordId} fileName={file.fileName} mimeType={file.mimeType} previewStatus={file.previewStatus} previewError={file.previewError} alt={file.fileName} className="h-full w-full object-contain text-[10px]" fallback={<span className="p-1 text-[10px] text-muted-foreground">No artwork available</span>} /></button>)}</div> : <span className="block w-16 text-xs text-muted-foreground">No artwork available</span>}</div><div className="min-w-0 break-words"><p className="text-sm font-bold">{item.label}</p>{(item.size || item.material) && <p className="mt-1 text-xs text-muted-foreground">{[item.size, item.material].filter(Boolean).join(" · ")}</p>}{item.options.length > 0 && <p className="mt-1 text-xs text-muted-foreground">{item.options.join(" · ")}</p>}{item.artwork[0] && <p className="mt-1 text-[10px] text-muted-foreground">{item.artwork[0].role === "modified_production" || item.artwork[0].role === "production" ? "Production artwork first" : "Source artwork"}</p>}</div></div>
                              </td>
                              <td className="block text-sm"><span className="mb-1 block text-xs text-muted-foreground">Ordered</span>{availability?.orderedQuantity ?? item.orderedQty}{availability && <p className="mt-1 text-xs text-muted-foreground">Shipped {availability.shippedQuantity}</p>}</td>
                              <td className={`block text-sm font-medium ${item.remainingQty === 0 ? "text-muted-foreground" : "text-foreground"}`}><span className="mb-1 block text-xs font-normal text-muted-foreground">Remaining</span>{availability?.remainingQuantity ?? item.remainingQty}
                                {availability?.stock ? <StockFulfillmentSummary stock={availability.stock} orderId={group.orderId}
                                  lineItemId={item.id} itemName={item.label} remainingQuantity={availability.remainingQuantity}
                                  readyQuantity={availability.readyQuantity} eligibleQuantity={availableForThisDraft} reservedHere={availability.reservedHere}
                                  canConfirm={isDraft && !upsDraftLocked && fulfillmentByOrderId[group.orderId]?.permissions?.canConfirmPhysicalReadiness === true}
                                  onConfirmed={async () => { await shipmentQuery.refetch(); await onMutationComplete?.(); }} />
                                  : availability && <p className="mt-1 text-xs font-normal text-muted-foreground">Ready {availability.readyQuantity} · Available unreserved {availableForThisDraft} · Reserved here {availability.reservedHere} · Other drafts {availability.reservedElsewhere}</p>}
                                {availability && !availability.stock && item.production.productionRequired && (availability.readyQuantity < availability.remainingQuantity || readyRetryByLineId[item.id]) && <div className="mt-2 space-y-2 rounded border border-amber-500/40 bg-amber-500/5 p-2 text-xs font-normal">
                                  <p className="font-semibold">{readyRetryByLineId[item.id] ? 'Inspection confirmation needs verification: ' : 'Remaining readiness: '}{!productionOutstanding
                                    ? 'Use Production Completion Override to confirm the remaining physical units.'
                                    : item.production.activeOwnerJobId ? `${item.production.stationLabel ?? 'Production'} work remains outstanding.`
                                      : item.production.jobId ? 'A prior production job exists, but it is not the active owner. Review its routing before creating another job.'
                                        : 'No active production job is assigned for this line.'}</p>
                                  <p>Production complete {item.production.productionCompleteQuantity} of {item.production.orderedQuantity} · {item.production.label}</p>
                                  {item.production.jobId && <a className="block font-semibold underline" href={`/production/jobs/${item.production.jobId}`}
                                    onClick={event => { event.preventDefault(); navigate(`/production/jobs/${item.production.jobId}`); }}>Open {item.production.activeOwnerJobId ? 'current' : 'prior'} production job{item.production.stationLabel ? ` · ${item.production.stationLabel}` : ''}</a>}
                                  {productionOutstanding && !item.production.activeOwnerJobId && <a className="block font-semibold underline" href={`/orders/${group.orderId}`}
                                    onClick={event => { event.preventDefault(); navigate(`/orders/${group.orderId}`); }}>Open Order to review routing, then Save &amp; Route Jobs or Send Selected to Production</a>}
                                  {isDraft && (productionOutstanding || readyRetryByLineId[item.id]) && fulfillmentByOrderId[group.orderId]?.permissions?.canConfirmPhysicalReadiness && <div className="space-y-1 border-t pt-2">
                                    <p>Physically ready despite outstanding tracking? Confirm only the units you inspected. Production jobs stay open.</p>
                                    {readyReviews.current[item.id] && <p>Reviewed ready quantity: {readyReviews.current[item.id].expected}. A changed quantity requires a fresh inspection.</p>}
                                    <input type="text" inputMode="numeric" aria-label={`Ready quantity for ${item.label}`} placeholder={`1–${Math.max(0, availability.remainingQuantity - availability.readyQuantity)}`}
                                      disabled={!!readyRetryByLineId[item.id]} value={readyQuantityInput[item.id] ?? ''} onChange={event => {
                                        captureReadyReview(group.orderId, item.id); setReadyQuantityInput(previous => ({ ...previous, [item.id]: event.target.value })); }}
                                      className="h-8 w-24 rounded border bg-background px-2" />
                                    <input type="text" aria-label={`Physical readiness reason for ${item.label}`} placeholder="Why are these units physically ready?"
                                      disabled={!!readyRetryByLineId[item.id]} value={readyReasonInput[item.id] ?? ''} onChange={event => {
                                        captureReadyReview(group.orderId, item.id); setReadyReasonInput(previous => ({ ...previous, [item.id]: event.target.value })); }}
                                      className="h-8 w-full rounded border bg-background px-2" />
                                    <button type="button" className="rounded border px-2 py-1 font-semibold hover:bg-muted disabled:opacity-50" disabled={readyPendingLineId !== null || readyReviewRequired[item.id]}
                                      onClick={() => void confirmPhysicalReady(group.orderId, item.id)}>{readyPendingLineId === item.id ? 'Confirming…' : readyRetryByLineId[item.id] ? 'Retry same confirmation' : 'Confirm items ready'}</button>
                                    {readyReviewRequired[item.id] && <button type="button" className="rounded border px-2 py-1 font-semibold" disabled={readyPendingLineId !== null}
                                      onClick={() => void refreshReadyInspection(group.orderId, item.id)}>Refresh readiness and inspect again</button>}
                                    {readyErrorByLineId[item.id] && <p role="alert" className="text-destructive">{readyErrorByLineId[item.id]}</p>}
                                  </div>}
                                </div>}
                              </td>
                              <td className="block min-w-0">
                                <span className="mb-1 block text-xs font-medium text-muted-foreground">Qty in this shipment</span>
                                <div className="inline-flex items-center gap-2">
                                  {!isSplit ? <input
                                    type="text"
                                    inputMode="numeric"
                                    aria-label={`Qty in this shipment: ${item.label}`}
                                    min={0}
                                    max={availableForThisDraft}
                                    step={1}
                                    value={value}
                                    onFocus={(event) => event.currentTarget.select()}
                                    disabled={!isDraft || upsDraftLocked || addingPackage || initializingAllocations}
                                    className={`h-8 w-16 rounded border-2 bg-background text-center text-sm font-bold focus:border-primary focus:ring-0 ${hasError ? "border-red-500" : "border-primary/20"}`}
                                    onChange={(event) => {
                                      const raw = event.target.value.replace(/^0+(?=\d)/, '');
                                      setAllocationInputByLineItemId(previous => ({ ...previous, [item.id]: raw }));
                                      if (/^(0|[1-9]\d*)$/.test(raw))
                                        setAllocatedByLineItemId((prev) => ({ ...prev, [item.id]: Number(raw) }));
                                    }}
                                    onBlur={() => {
                                      if (value === '') {
                                        setAllocationInputByLineItemId(previous => ({ ...previous, [item.id]: '0' }));
                                        setAllocatedByLineItemId(previous => ({ ...previous, [item.id]: 0 }));
                                      }
                                    }}
                                  /> : <div className="space-y-2">{splitRows.map(allocation => <div key={allocation.id} className="flex flex-wrap items-center gap-1 text-xs">
                                    <select aria-label={`Box for ${item.label} allocation ${allocation.id}`} className="max-w-36 rounded border bg-background p-1"
                                      value={(allocation.newlyAdded ? allocation.packageId : splitPackagesById[allocation.id] ?? allocation.packageId) ?? ''}
                                      disabled={!isDraft || upsDraftLocked || addingPackage}
                                      onChange={event => allocation.newlyAdded
                                        ? setNewSplitRows(rows => rows.map(row => row.id === allocation.id ? { ...row, packageId: event.target.value } : row))
                                        : setSplitPackagesById(previous => ({ ...previous, [allocation.id]: event.target.value }))}>
                                      <option value="">Choose box</option>{shipment.packages.map(pkg => <option key={pkg.id} value={pkg.id}>{boxTitle(pkg.ordinal, shipment.packages)}</option>)}
                                    </select>
                                    <input type="text" inputMode="numeric" aria-label={`Quantity in box for ${item.label} allocation ${allocation.id}`}
                                      disabled={!isDraft || upsDraftLocked || addingPackage}
                                      className="h-8 w-16 rounded border bg-background text-center"
                                      value={splitQuantityInputs[allocation.id] ?? String(allocation.newlyAdded ? allocation.quantity : splitQuantities[allocation.id] ?? allocation.quantity)}
                                      onFocus={event => event.currentTarget.select()}
                                      onChange={event => { const raw = event.target.value.replace(/^0+(?=\d)/, '');
                                        setSplitQuantityInputs(previous => ({ ...previous, [allocation.id]: raw }));
                                        if (!/^(0|[1-9]\d*)$/.test(raw)) return;
                                        const next = Number(raw);
                                        if (allocation.newlyAdded) setNewSplitRows(rows => rows.map(row => row.id === allocation.id ? { ...row, quantity: next } : row));
                                        else setSplitQuantities(previous => ({ ...previous, [allocation.id]: next }));
                                      }} onBlur={() => {
                                        if (splitQuantityInputs[allocation.id] === '') {
                                          setSplitQuantityInputs(previous => ({ ...previous, [allocation.id]: '0' }));
                                          if (allocation.newlyAdded) setNewSplitRows(rows => rows.map(row => row.id === allocation.id ? { ...row, quantity: 0 } : row));
                                          else setSplitQuantities(previous => ({ ...previous, [allocation.id]: 0 }));
                                        }
                                      }} />
                                    {isDraft && !upsDraftLocked && <button type="button" disabled={addingPackage} className="rounded border px-1.5 py-1 text-xs"
                                      onClick={() => allocation.newlyAdded
                                        ? setNewSplitRows(rows => rows.filter(row => row.id !== allocation.id))
                                        : setSplitQuantities(previous => ({ ...previous, [allocation.id]: 0 }))}>Remove allocation</button>}
                                  </div>)}</div>}
                                </div>
                                {isDraft && !upsDraftLocked && shipment.packages.length > 1 && <button type="button" disabled={addingPackage} className="mt-2 rounded border px-2 py-1 text-xs"
                                  onClick={() => void handleAddSplit(item.id)}>Add box allocation</button>}
                                {hasError && <p className="mt-1 text-[10px] font-bold text-red-500">{!availability
                                  ? 'Shipment readiness is unavailable. Reload before allocating this line.'
                                  : availability.remainingQuantity === 0
                                  ? 'No units remain available to ship on this line.'
                                  : availability?.readyQuantity === 0 && availableForThisDraft === 0
                                  ? availability.stock ? 'No stock is eligible for this shipment.' : 'No units are production-ready. Complete the required production work before allocating this line.'
                                  : availability && availability.reservedElsewhere >= Math.min(availability.remainingQuantity, availability.readyQuantity) && availableForThisDraft === 0
                                  ? 'Ready units are reserved by another shipment draft.'
                                  : `Enter a whole quantity from 0 to ${availableForThisDraft} ready and unreserved.`}</p>}
                              </td>
                              <td className="block min-w-0">
                                <span className="mb-1 block text-xs font-medium text-muted-foreground">Package</span>
                                <select
                                  aria-label={`Package assignment: ${item.label}, Order ${group.orderNumber}`}
                                  className="h-8 w-full min-w-0 max-w-[180px] rounded border border-input bg-background px-2 text-xs"
                                  disabled={!isDraft || upsDraftLocked || addingPackage || initializingAllocations || shipment.packages.length === 0 || isSplit}
                                  value={packageByLineItemId[item.id] ?? (isSplit ? "" : draftPackageByLineItemId.get(item.id) ?? "")}
                                  onChange={(event) => setPackageByLineItemId((prev) => ({ ...prev, [item.id]: event.target.value }))}
                                >
                                  <option value="">Unpacked</option>
                                  {shipment.packages.map((pkg) => <option key={pkg.id} value={pkg.id}>{boxTitle(pkg.ordinal, shipment.packages)}</option>)}
                                </select>
                              </td>
                            </tr>
                          );
                        })}
                      </Fragment>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>

            <details className="rounded-xl border border-border bg-card p-4" open={!!form.internalNotes || undefined}><summary className="cursor-pointer text-sm font-semibold">Shipment Internal Notes</summary><textarea aria-label="Shipment internal notes" className="mt-3 w-full resize-none rounded border border-input bg-background p-3 text-sm" rows={2} placeholder="Internal shipping instructions..." value={form.internalNotes} disabled={!isDraft || upsDraftLocked} onChange={event => setForm(previous => ({ ...previous, internalNotes: event.target.value }))} /></details>
          </section>

          <aside className="order-2 flex min-w-0 flex-col gap-4 xl:order-none xl:sticky xl:top-24">
            <div className="rounded-xl border border-border bg-card p-5 shadow-sm">
              <label className="mb-3 block text-[10px] font-bold uppercase tracking-widest text-muted-foreground">Shipment Status</label>
              <div className="mb-4 flex items-center gap-4">
                <div className="rounded-lg bg-primary/10 p-3 text-primary">
                  <Truck className="h-7 w-7" />
                </div>
                <div>
                  <p className="text-2xl font-black tracking-tight">{shipment.status}</p>
                  <p className="text-xs text-muted-foreground">Created {toDateInput(shipment.createdAt) || "--"}</p>
                </div>
              </div>
              {isDraft && (
                <div className="flex items-center gap-3 rounded-lg border border-red-500/20 bg-red-500/10 p-3 text-red-500">
                   <AlertTriangle className="h-5 w-5" />
                  <div className="flex flex-col">
                    <p className="text-xs font-bold uppercase tracking-tight">Draft Shipment</p>
                    <p className="text-[10px]">Complete allocation and mark as shipped when ready</p>
                  </div>
                </div>
              )}
            </div>

            <div className="overflow-hidden rounded-xl border border-border bg-card">
              <div className="flex items-center justify-between border-b border-border bg-muted/30 px-5 py-3">
                <h3 className="text-[10px] font-bold uppercase tracking-widest text-muted-foreground">Documents</h3>
                <FileText className="h-3.5 w-3.5 text-muted-foreground" />
              </div>
              <div className="divide-y px-4">
                {[
                  { documentType: "packing_slip" as const, label: "Packing Slip", title: "Packing Slip", packageId: undefined },
                  { documentType: "shipment_manifest" as const, label: "Shipment Manifest", title: "Shipment Manifest", packageId: undefined },
                  ...shipment.packages.map(pkg => ({
                    documentType: "package_ticket" as const,
                    label: `Package Ticket ${pkg.packageReference}`,
                    title: `Package Ticket · ${boxTitle(pkg.ordinal, shipment.packages)}`,
                    packageId: pkg.id,
                  })),
                ].map(({ documentType, label, title, packageId }) => {
                  const params = new URLSearchParams({ documentType, ...(packageId ? { packageId } : {}) });
                  return <div key={packageId ?? documentType} className="space-y-2 py-3">
                    <p className="text-sm font-semibold">{title}</p>
                    <div className="flex flex-wrap items-center gap-2">
                      {documentActionsDisabled ? <>
                        <Button type="button" variant="secondary" size="sm" disabled aria-label={`Preview ${label}`}>Preview</Button>
                        <Button type="button" variant="secondary" size="sm" disabled aria-label={`Print ${label}`}>Print</Button>
                      </> : <>
                        <Button asChild variant="secondary" size="sm">
                          <a aria-label={`Preview ${label}`} href={`/fulfillment/shipments/${shipment.id}/manifest?${params}`}
                            target="_blank" rel="noreferrer">Preview</a>
                        </Button>
                        <ShippingDocumentPrintDialog shipmentId={shipment.id} documentType={documentType} packageId={packageId} label="Print" />
                      </>}
                    </div>
                  </div>;
                })}
              </div>
              {isDraft && <p role={hasUnsavedChanges ? "status" : undefined} className="border-t px-4 py-2 text-xs text-muted-foreground">{hasUnsavedChanges ? "Waiting for draft autosave before previewing or printing. Documents use saved quantities and context." : "Documents use saved quantities and context."}</p>}
              {documentSourceQuery.isError && <p className="border-t px-4 py-2 text-xs text-destructive">{toFulfillmentError(documentSourceQuery.error).message}</p>}
            </div>

            {isDraft && <div className="flex flex-col gap-3">
              <div role="status" className="text-xs text-muted-foreground">{draftSaveState === 'saving' ? 'Saving draft…' : draftSaveState === 'failed' ? 'Save failed' : validationErrors.size > 0 && savedEditableDraftKey.current === draftKey ? 'Package and address details saved; correct the highlighted allocation before shipping.' : hasUnsavedChanges ? 'Unsaved changes' : draftSaveState === 'saved' ? 'Saved' : 'Draft saved'}{draftSaveError && <span className="block text-destructive">{draftSaveError}</span>}{draftSaveState === 'failed' && !['DRAFT_STALE', 'DRAFT_REQUEST_ID_REUSED'].includes(lastError?.code ?? '') && <button type="button" className="mt-1 font-semibold underline" onClick={retryDraftSave}>Retry save</button>}</div>
              {(markShippedDisabled && (!autoConfirmLabel || needsShipmentConfirmation || !upsCarrierPermitted)) &&
                <p className="text-sm text-muted-foreground" role="status">{trackingDirty ? "Save or discard manual tracking edits before finishing."
                  : validationErrors.size > 0 ? "Correct the highlighted quantities before finishing."
                  : allocatedCount <= 0 ? "Allocate quantities to a package before finishing."
                  : missingDestination.length > 0 ? "Complete the destination address before finishing."
                  : missingBlindSender.length > 0 ? "Complete the blind sender address before finishing."
                  : carrierSelectionRequired || carrierNameRequired ? "Choose the shipment carrier before finishing."
                  : upsActivePurchase?.status === "MAPPING_REQUIRED" ? "Match each purchased label to its package before finishing."
                  : upsActionPending || dispatchPending ? "Shipment action in progress."
                  : "Resolve pending label, tracking, or draft changes before finishing."}</p>}
            </div>}
            {lastError && <p role="alert" className="rounded border border-destructive/30 p-3 text-sm text-destructive">{lastError.message}</p>}
            {repackAvailability.data?.eligible && <button type="button" className="rounded border px-3 py-2 text-sm font-semibold hover:bg-muted"
              onClick={() => { setRepackReason(''); setRepackConfirmed(false); setRepackError(null); setRepackOpen(true); }}>
              Reopen for Shipping
            </button>}
            {canReviewRepack && shipment.status === 'SHIPPED' && repackAvailability.data?.blocker &&
              <p className="text-sm text-muted-foreground">Reopen for Shipping unavailable. {repackAvailability.data.blocker}</p>}
            {canReviewRepack && repackAvailability.isError && <div className="text-sm text-destructive" role="alert">
              {toFulfillmentError(repackAvailability.error).message}{' '}
              <button type="button" className="underline" onClick={() => void repackAvailability.refetch()}>Check again</button>
            </div>}
            {repackAvailability.data?.replacementShipmentId && <button type="button" className="rounded border px-3 py-2 text-sm font-semibold hover:bg-muted"
              onClick={() => openRelatedShipment(repackAvailability.data!.replacementShipmentId!)}>Open replacement shipment</button>}
            {shipment.repackSourceId && <button type="button" className="rounded border px-3 py-2 text-sm font-semibold hover:bg-muted"
              onClick={() => openRelatedShipment(shipment.repackSourceId!)}>View original shipment history</button>}
            {shipment.orders.map(order => <button key={order.orderId} type="button" className="rounded border px-3 py-2 text-sm font-semibold hover:bg-muted" onClick={() => navigate(`${ROUTES.orders.detail(order.orderId)}?panel=timeline`, { state: { referrer: buildReferrer(location), referrerState: location.state } })}>View Order {shipment.orders.length > 1 ? `#${order.orderNumber} ` : ""}Timeline</button>)}

            <details className="mt-2 border-t border-border pt-4">
              <summary className="mb-3 cursor-pointer text-xs font-semibold text-muted-foreground">Exceptional actions</summary>
              <button
                type="button"
                className="w-full rounded border border-red-500/30 py-2 text-[10px] font-bold uppercase tracking-wider text-red-500 transition-colors hover:bg-red-500/10 disabled:cursor-not-allowed disabled:opacity-40"
                disabled={!isDraft || isReplacement || voidShipment.isPending}
                onClick={() => void handleVoid()}
              >
                <span className="inline-flex items-center gap-1">
                  {voidShipment.isPending ? <Loader2 className="h-3 w-3 animate-spin" /> : <X className="h-3 w-3" />}
                  Void Shipment
                </span>
              </button>
            </details>
          </aside>
        </div>

        <FulfillmentDebugPanel enabled={debugEnabled} lastResponse={lastResponse ?? shipmentQuery.data ?? null} lastError={lastError} />
        <Dialog open={!!upsLabelPreview} onOpenChange={open => !open && setUpsLabelPreview(null)}>
          <DialogContent className="max-h-[95dvh] max-w-[min(95vw,40rem)] overflow-auto"><DialogHeader><DialogTitle>UPS label · {upsLabelPreview?.trackingNumber}</DialogTitle></DialogHeader>
            {upsLabelPreview && <><img src={upsLabelPreview.url} alt={`UPS label evidence for ${upsLabelPreview.trackingNumber}`} className="mx-auto max-h-[75dvh] max-w-full object-contain" />{upsLabelPreview.printable ? <Button type="button" variant="secondary" onClick={printPreviewedUpsLabel}>Print in browser</Button> : <p role="alert" className="text-sm text-amber-700">Test or unverified label: not usable for shipping.</p>}</>}
          </DialogContent>
        </Dialog>
        <AttachmentViewerDialog open={!!artworkViewer} onOpenChange={open => !open && setArtworkViewer(null)} attachments={artworkViewer?.attachments ?? []} initialIndex={artworkViewer?.initialIndex ?? 0} />
        <AlertDialog open={repackOpen} onOpenChange={open => { if (!reopenForShipping.isPending) setRepackOpen(open); }}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Reopen for Shipping</AlertDialogTitle>
              <AlertDialogDescription>UPS will verify carrier acceptance for each package. Reopening reverses the shipped status and creates an editable replacement draft with the original quantities. Production stays complete. The original shipment and voided labels stay in history. Buy new labels after repacking.</AlertDialogDescription>
            </AlertDialogHeader>
            <div className="space-y-3">
              <p className="text-sm">{repackAvailability.data?.quantity} units in {repackAvailability.data?.packageCount} original package(s)</p>
              <textarea aria-label="Reason for reopening" className="min-h-24 w-full rounded border border-input bg-background p-3 text-sm"
                maxLength={500} value={repackReason} disabled={reopenForShipping.isPending} onChange={event => setRepackReason(event.target.value)} placeholder="Reason for reopening" />
              <label className="flex items-start gap-2 text-sm">
                <input type="checkbox" checked={repackConfirmed} disabled={reopenForShipping.isPending} onChange={event => setRepackConfirmed(event.target.checked)} />
                <span>I confirm every package is still at the shop and none was handed to the carrier.</span>
              </label>
              {repackError && <p role="alert" className="text-sm text-destructive">{repackError}</p>}
            </div>
            <AlertDialogFooter>
              <AlertDialogCancel disabled={reopenForShipping.isPending}>Cancel</AlertDialogCancel>
              <AlertDialogAction disabled={repackReason.trim().length < 10 || !repackConfirmed || reopenForShipping.isPending}
                onClick={event => { event.preventDefault(); void handleReopenForShipping(); }}>
                {reopenForShipping.isPending ? 'Verifying packages…' : 'Confirm Reopen'}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </main>
    </div>
  );
}

export default function FulfillmentShipmentDetailPage() {
  return <FulfillmentShipmentEditor />;
}
