import { WorkspaceLabel } from "@/contexts/WorkspaceContext";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import { Separator } from "@/components/ui/separator";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Command, CommandEmpty, CommandInput, CommandItem, CommandList } from "@/components/ui/command";
import { Edit, Truck, ExternalLink, Check, Edit as EditIcon, Trash2, FileText, ChevronsUpDown } from "lucide-react";
import { FulfillmentStatusBadge } from "@/components/FulfillmentStatusBadge";
import { format } from "date-fns";
import { hasEnteredShipToAddress, resolveCustomerShipTo, type CustomerAddressLike } from "@/lib/customerShipTo";
import { DetailFulfillmentBody, DetailFulfillmentDisclosure } from "@/components/orders/DetailSurface";

function FulfillmentPanelFrame({ detail, open, onOpenChange, children }: { detail: boolean; open: boolean; onOpenChange: (open: boolean) => void; children: ReactNode }) {
  return detail ? <DetailFulfillmentDisclosure open={open} onOpenChange={onOpenChange}>{children}</DetailFulfillmentDisclosure> : <>{children}</>;
}

function FulfillmentPanelBody({ detail, children }: { detail: boolean; children: ReactNode }) {
  return detail ? <DetailFulfillmentBody>{children}</DetailFulfillmentBody> : <>{children}</>;
}

type Mode = "order" | "quote";

type ShipToData = {
  company?: string | null;
  name?: string | null;
  email?: string | null;
  phone?: string | null;
  address1?: string | null;
  address2?: string | null;
  city?: string | null;
  state?: string | null;
  postalCode?: string | null;
  country?: string | null;
};

type Shipment = {
  id: string;
  carrier: string;
  trackingNumber: string;
  shippedAt: string;
  deliveredAt?: string | null;
  notes?: string | null;
};

type Customer = CustomerAddressLike & {
  id: string;
};

type FulfillmentMethod = "pickup" | "ship" | "deliver";

const fulfillmentMethodLabels: Record<FulfillmentMethod, string> = { pickup: "Pickup", ship: "Ship", deliver: "Deliver" };

export function OrderFulfillmentMethodField({ value, onChange, methods = ["pickup", "ship", "deliver"], disabled, compact = false }: {
  value: FulfillmentMethod | "";
  onChange: (method: FulfillmentMethod) => void;
  methods?: readonly FulfillmentMethod[];
  disabled?: boolean;
  compact?: boolean;
}) {
  return <Select value={value} onValueChange={(method) => onChange(method as FulfillmentMethod)} disabled={disabled}>
    <SelectTrigger aria-label="Fulfillment method" className={compact ? "h-8 w-[140px]" : "h-9 w-[128px]"}>
      <SelectValue placeholder="Choose method" />
    </SelectTrigger>
    <SelectContent>{methods.map((method) => <SelectItem key={method} value={method}>{fulfillmentMethodLabels[method]}</SelectItem>)}</SelectContent>
  </Select>;
}

type OrderFulfillmentPanelProps = {
  presentation?: "default" | "order-entry" | "order-detail";
  mode?: Mode;
  parentType?: "order" | "quote"; // Controls which sections to show
  fulfillmentMethod: "pickup" | "ship" | "deliver";
  fulfillmentStatus?: string | null;
  shippingInstructions?: string | null;
  shipToData?: ShipToData;
  shippingCents?: number | null; // Shipping cost in cents (quote mode)
  shippingCarrierFields?: ReactNode;
  upsBillingFields?: ReactNode;
  shippingPriceLabel?: string;
  shipments?: Shipment[];
  isManagerOrHigher?: boolean;
  canEditOrder?: boolean;
  isEditingFulfillment?: boolean;
  
  // Handlers (all optional for quote mode)
  onFulfillmentMethodChange?: (method: "pickup" | "ship" | "deliver") => void;
  onFulfillmentStatusChange?: (status: string) => void;
  onShippingInstructionsChange?: (instructions: string | null) => void;
  onShipToChange?: (data: Partial<ShipToData>) => void;
  onShippingCentsChange?: (cents: number | null) => void; // Save shipping cost (quote mode)
  onGeneratePackingSlip?: () => void;
  onAddShipment?: () => void;
  onEditShipment?: (shipment: Shipment) => void;
  onMarkDelivered?: (shipment: Shipment) => void;
  onDeleteShipment?: (shipmentId: string) => void;
  onEnterEdit?: () => void;
  onExitEdit?: () => void;
  onAutofillShipTo?: (customer: Customer) => void;
  onAddNewShipToAddress?: () => void;
  defaultCustomer?: CustomerAddressLike | null;
  
  // For ship-to autofill
  customers?: Customer[];
  isCustomersLoading?: boolean;
  
  // State for autofill popover
  isShipToAutofillOpen?: boolean;
  setIsShipToAutofillOpen?: (open: boolean) => void;
  shipToAutofillQuery?: string;
  setShipToAutofillQuery?: (query: string) => void;
  
  // Loading states
  isGeneratingPackingSlip?: boolean;
  isAdminOrOwner?: boolean;
};

function getTrackingUrl(carrier: string, trackingNumber: string): string {
  const normalized = carrier.toLowerCase();
  if (normalized.includes("ups")) return `https://www.ups.com/track?tracknum=${trackingNumber}`;
  if (normalized.includes("fedex")) return `https://www.fedex.com/fedextrack/?tracknumbers=${trackingNumber}`;
  if (normalized.includes("usps")) return `https://tools.usps.com/go/TrackConfirmAction?qtc_tLabels1=${trackingNumber}`;
  if (normalized.includes("dhl")) return `https://www.dhl.com/en/express/tracking.html?AWB=${trackingNumber}`;
  return "#";
}

function normalizeNullableString(value: string): string | null {
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

export function OrderFulfillmentPanel({
  presentation = "default",
  mode = "order",
  parentType = "order", // Default to order for backward compat
  fulfillmentMethod,
  fulfillmentStatus,
  shippingInstructions,
  shipToData,
  shippingCents,
  shippingCarrierFields,
  upsBillingFields,
  shippingPriceLabel,
  shipments = [],
  isManagerOrHigher = false,
  canEditOrder = false,
  isEditingFulfillment = false,
  onFulfillmentMethodChange,
  onFulfillmentStatusChange,
  onShippingInstructionsChange,
  onShipToChange,
  onShippingCentsChange,
  onGeneratePackingSlip,
  onAddShipment,
  onEditShipment,
  onMarkDelivered,
  onDeleteShipment,
  onEnterEdit,
  onExitEdit,
  onAutofillShipTo,
  onAddNewShipToAddress,
  defaultCustomer,
  customers = [],
  isCustomersLoading = false,
  isShipToAutofillOpen = false,
  setIsShipToAutofillOpen,
  shipToAutofillQuery = "",
  setShipToAutofillQuery,
  isGeneratingPackingSlip = false,
  isAdminOrOwner = false,
}: OrderFulfillmentPanelProps) {
  const isQuoteMode = mode === "quote";
  const [detailOpen, setDetailOpen] = useState(false);
  const suppressBlurRef = useRef(false);

  // Local draft state for shipping price input (allows typing without blocking)
  const [shippingDraft, setShippingDraft] = useState<string>(
    shippingCents != null
      ? (parentType === "order" && shippingCents === 0 ? "" : (shippingCents / 100).toFixed(2))
      : ""
  );

  // Keep the input in sync when shippingCents hydrates/changes (e.g., reopening a quote)
  const [isEditingShippingDraft, setIsEditingShippingDraft] = useState(false);
  useEffect(() => {
    if (isEditingShippingDraft) return;
    setShippingDraft(
      shippingCents != null
        ? (parentType === "order" && shippingCents === 0 ? "" : (shippingCents / 100).toFixed(2))
        : ""
    );
  }, [shippingCents, isEditingShippingDraft]);

  // Refs for ship-to inputs
  const shipToCompanyInputRef = useRef<HTMLInputElement>(null);
  const shipToNameInputRef = useRef<HTMLInputElement>(null);
  const shipToEmailInputRef = useRef<HTMLInputElement>(null);
  const shipToPhoneInputRef = useRef<HTMLInputElement>(null);
  const shipToAddress1InputRef = useRef<HTMLInputElement>(null);
  const shipToAddress2InputRef = useRef<HTMLInputElement>(null);
  const shipToCityInputRef = useRef<HTMLInputElement>(null);
  const shipToStateInputRef = useRef<HTMLInputElement>(null);
  const shipToPostalCodeInputRef = useRef<HTMLInputElement>(null);
  const resolvedDefaultCustomerAddress = resolveCustomerShipTo(defaultCustomer);

  const handleShipToBlur = (field: keyof ShipToData, value: string) => {
    if (suppressBlurRef.current) return;
    const nextValue = normalizeNullableString(value);
    if ((shipToData?.[field] ?? null) === nextValue) return;
    onShipToChange?.({ [field]: nextValue });
  };

  const handleQuoteShipToInput = (field: keyof ShipToData, value: string) => {
    if (mode === "quote" && !suppressBlurRef.current) {
      onShipToChange?.({ [field]: normalizeNullableString(value) });
    }
  };

  const handleAddNewShipToAddress = () => {
    suppressBlurRef.current = true;
    onAddNewShipToAddress?.();
    setTimeout(() => {
      suppressBlurRef.current = false;
    }, 100);
  };

  const handleUseCustomerAddress = () => {
    if (!resolvedDefaultCustomerAddress) return;
    if (
      hasEnteredShipToAddress(shipToData as Record<string, unknown>) &&
      !window.confirm("Replace the current Ship To address with the customer's address?")
    ) {
      return;
    }

    const next = resolvedDefaultCustomerAddress.data;
    suppressBlurRef.current = true;
    if (shipToCompanyInputRef.current) shipToCompanyInputRef.current.value = next.company ?? "";
    if (shipToEmailInputRef.current) shipToEmailInputRef.current.value = next.email ?? "";
    if (shipToPhoneInputRef.current) shipToPhoneInputRef.current.value = next.phone ?? "";
    if (shipToAddress1InputRef.current) shipToAddress1InputRef.current.value = next.address1 ?? "";
    if (shipToAddress2InputRef.current) shipToAddress2InputRef.current.value = next.address2 ?? "";
    if (shipToCityInputRef.current) shipToCityInputRef.current.value = next.city ?? "";
    if (shipToStateInputRef.current) shipToStateInputRef.current.value = next.state ?? "";
    if (shipToPostalCodeInputRef.current) shipToPostalCodeInputRef.current.value = next.postalCode ?? "";
    try {
      onShipToChange?.(next);
    } finally {
      setTimeout(() => {
        suppressBlurRef.current = false;
      }, 0);
    }
  };

  return (
    <FulfillmentPanelFrame detail={presentation === "order-detail"} open={detailOpen} onOpenChange={setDetailOpen}>
    <Card className={presentation === "order-entry" ? "border-border/60 shadow-sm" : undefined}>
      <CardHeader className={presentation === "order-entry" ? "border-b border-border/60 px-4 py-3" : presentation === "order-detail" ? "px-4 py-3" : undefined}>
        <div className="flex items-center justify-between">
          <CardTitle className={presentation === "order-entry" ? "text-sm font-semibold" : "text-lg font-medium"}>Fulfillment</CardTitle>
          <div className="flex items-center gap-2">
            <OrderFulfillmentMethodField
              value={fulfillmentMethod}
              onChange={(next) => {
                // If switching to pickup, clear persisted fulfillment pricing
                if (next === "pickup") {
                  setShippingDraft("");
                  onShippingCentsChange?.(parentType === "order" ? 0 : null);
                }

                onFulfillmentMethodChange?.(next);
              }}
              disabled={!canEditOrder}
              compact={presentation !== "order-entry"}
            />
            {!isQuoteMode && fulfillmentStatus && (
              <FulfillmentStatusBadge status={fulfillmentStatus as any} />
            )}
            {!isQuoteMode && canEditOrder && !isEditingFulfillment && onEnterEdit && (
              <Button
                variant="ghost"
                size="icon"
                className="h-7 w-7"
                onClick={onEnterEdit}
                title="Edit Fulfillment"
              >
                <Edit className="h-4 w-4" />
              </Button>
            )}
            {!isQuoteMode && isEditingFulfillment && onExitEdit && (
              <Button
                variant="ghost"
                size="sm"
                onClick={onExitEdit}
              >
                Done
              </Button>
            )}
            {presentation === "order-detail" && <Button type="button" variant="ghost" size="sm" className="h-8 px-2" onClick={() => setDetailOpen(open => !open)}>{detailOpen ? "Collapse" : "Details"}</Button>}
          </div>
        </div>
        {presentation === "order-detail" && !detailOpen && <div className="mt-2 text-sm text-muted-foreground">{fulfillmentMethod === "pickup" ? "Pickup" : shipToData?.company || shipToData?.name || "Ship To pending"}</div>}
      </CardHeader>
      <FulfillmentPanelBody detail={presentation === "order-detail"}>
      <CardContent className={presentation === "order-entry" ? "space-y-3 p-4 [&_input]:h-9" : presentation === "order-detail" ? "space-y-3 px-4 pb-4 pt-0" : "space-y-4"}>
        {fulfillmentMethod === "pickup" && presentation === "order-detail" && isQuoteMode ? (
          <p className="text-sm text-muted-foreground">Pickup by customer</p>
        ) : fulfillmentMethod === "pickup" ? (
          <div className="space-y-2">
            <WorkspaceLabel className="text-sm font-medium">
              Pickup notes
            </WorkspaceLabel>
            <Textarea
              aria-label={presentation === "order-entry" ? "Pickup notes" : undefined}
              rows={presentation === "order-entry" ? 2 : undefined}
              className={presentation === "order-entry" ? "min-h-[64px]" : undefined}
              placeholder="Add pickup instructions, contact info, dock hours, etc."
              defaultValue={shippingInstructions ?? ""}
              disabled={!canEditOrder || (!isQuoteMode && !isEditingFulfillment)}
              onBlur={(e) => {
                const nextValue = normalizeNullableString(e.target.value);
                if ((shippingInstructions ?? null) === nextValue) return;
                onShippingInstructionsChange?.(nextValue);
              }}
            />
          </div>
        ) : (
          <>
            {/* Ship To */}
            <div className="space-y-3">
              <div className="text-sm font-medium">{presentation === "order-entry" && fulfillmentMethod === "deliver" ? "Deliver to" : "Ship To"}</div>

              {isEditingFulfillment && defaultCustomer && (
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={handleUseCustomerAddress}
                    disabled={!resolvedDefaultCustomerAddress}
                  >
                    Use customer address
                  </Button>
                  <span className="text-xs text-muted-foreground">
                    {resolvedDefaultCustomerAddress?.source === "shipping"
                      ? "Customer shipping address"
                      : resolvedDefaultCustomerAddress?.source === "billing"
                        ? "Billing address fallback"
                        : "No customer address on file"}
                  </span>
                </div>
              )}

              {!isQuoteMode && isEditingFulfillment && setIsShipToAutofillOpen && (
                <div className="flex items-center gap-2">
                  <Popover open={isShipToAutofillOpen} onOpenChange={setIsShipToAutofillOpen}>
                    <PopoverTrigger asChild>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="h-8 flex-1 justify-between font-normal"
                        aria-expanded={isShipToAutofillOpen}
                      >
                        <span className="truncate">Search customers...</span>
                        <ChevronsUpDown className="ml-2 h-4 w-4 shrink-0 opacity-50" />
                      </Button>
                    </PopoverTrigger>
                    <PopoverContent className="w-[460px] p-0" align="start">
                      <Command shouldFilter={false}>
                        <CommandInput
                          placeholder="Search customers..."
                          value={shipToAutofillQuery}
                          onValueChange={setShipToAutofillQuery}
                        />
                        <CommandList>
                          {isCustomersLoading ? (
                            <div className="p-4 text-sm text-muted-foreground text-center">Loading customers...</div>
                          ) : (
                            <>
                              <CommandEmpty>No customers found.</CommandEmpty>
                              {customers.map((customer) => {
                                const street = customer.shippingStreet1 || "";
                                const city = customer.shippingCity || "";
                                const state = customer.shippingState || "";
                                const postal = customer.shippingPostalCode || "";

                                const addressLeft = [street, city].filter(Boolean).join(", ");
                                const addressRight = [state, postal].filter(Boolean).join(" ");
                                const address = [addressLeft, addressRight].filter(Boolean).join(" • ");

                                const label = `${customer.companyName || customer.email || "Customer"} — ${address || "No shipping address"}`;
                                const searchValue = [customer.companyName, customer.email, customer.phone, customer.shippingStreet1, customer.shippingCity]
                                  .filter(Boolean)
                                  .join(" ");

                                return (
                                  <CommandItem
                                    key={customer.id}
                                    value={searchValue}
                                    onSelect={async () => {
                                      onAutofillShipTo?.(customer);
                                      setIsShipToAutofillOpen(false);
                                      setShipToAutofillQuery?.("");
                                    }}
                                  >
                                    <div className="flex flex-col min-w-0 flex-1">
                                      <div className="font-medium truncate" title={label}>
                                        {label}
                                      </div>
                                    </div>
                                  </CommandItem>
                                );
                              })}
                            </>
                          )}
                        </CommandList>
                      </Command>
                    </PopoverContent>
                  </Popover>

                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-8 px-2 ml-auto"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={handleAddNewShipToAddress}
                  >
                    Add new address
                  </Button>
                </div>
              )}

              {!isEditingFulfillment ? (
                <div className="space-y-1 text-sm text-muted-foreground">
                  {(shipToData?.company || shipToData?.name) && (
                    <div className="text-foreground">
                      {shipToData?.company || shipToData?.name}
                    </div>
                  )}
                  {shipToData?.company && shipToData?.name && shipToData?.company !== shipToData?.name && (
                    <div>{shipToData?.name}</div>
                  )}

                  {(shipToData?.email || shipToData?.phone) && (
                    <div className="grid grid-cols-1 gap-1 md:grid-cols-2 md:gap-3">
                      {shipToData?.email && (
                        <span className="min-w-0 truncate font-mono" title={shipToData?.email}>
                          {shipToData?.email}
                        </span>
                      )}
                      {shipToData?.phone && (
                        <span className="md:justify-self-end font-mono" title={shipToData?.phone}>
                          {shipToData?.phone}
                        </span>
                      )}
                    </div>
                  )}

                  {(shipToData?.address1 || shipToData?.address2) && (
                    <div>
                      {shipToData?.address1 && <div>{shipToData?.address1}</div>}
                      {shipToData?.address2 && <div>{shipToData?.address2}</div>}
                    </div>
                  )}

                  {(shipToData?.city || shipToData?.state || shipToData?.postalCode) && (
                    <div>
                      {[shipToData?.city, shipToData?.state].filter(Boolean).join(", ")}
                      {shipToData?.postalCode ? ` ${shipToData?.postalCode}` : ""}
                    </div>
                  )}
                  
                  {!shipToData?.company && !shipToData?.name && !shipToData?.address1 && (
                    <div className="text-xs">No shipping address specified</div>
                  )}
                </div>
              ) : (
                <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                  <div className="space-y-1">
                    <WorkspaceLabel className="text-xs text-muted-foreground">Company</WorkspaceLabel>
                    <Input
                      ref={shipToCompanyInputRef}
                      defaultValue={shipToData?.company ?? ""}
                      onChange={(e) => handleQuoteShipToInput("company", e.target.value)}
                      onBlur={(e) => { if (mode !== "quote") handleShipToBlur("company", e.target.value); }}
                    />
                  </div>

                  <div className="space-y-1">
                    <WorkspaceLabel className="text-xs text-muted-foreground">Contact</WorkspaceLabel>
                    <Input
                      ref={shipToNameInputRef}
                      defaultValue={shipToData?.name ?? ""}
                      onChange={(e) => handleQuoteShipToInput("name", e.target.value)}
                      onBlur={(e) => { if (mode !== "quote") handleShipToBlur("name", e.target.value); }}
                    />
                  </div>

                  <div className="space-y-1">
                    <WorkspaceLabel className="text-xs text-muted-foreground">Email</WorkspaceLabel>
                    <Input
                      ref={shipToEmailInputRef}
                      defaultValue={shipToData?.email ?? ""}
                      onChange={(e) => handleQuoteShipToInput("email", e.target.value)}
                      onBlur={(e) => { if (mode !== "quote") handleShipToBlur("email", e.target.value); }}
                    />
                  </div>

                  <div className="space-y-1">
                    <WorkspaceLabel className="text-xs text-muted-foreground">Phone</WorkspaceLabel>
                    <Input
                      ref={shipToPhoneInputRef}
                      defaultValue={shipToData?.phone ?? ""}
                      onChange={(e) => handleQuoteShipToInput("phone", e.target.value)}
                      onBlur={(e) => { if (mode !== "quote") handleShipToBlur("phone", e.target.value); }}
                    />
                  </div>

                  <div className="space-y-1 md:col-span-2">
                    <WorkspaceLabel className="text-xs text-muted-foreground">Address 1</WorkspaceLabel>
                    <Input
                      ref={shipToAddress1InputRef}
                      defaultValue={shipToData?.address1 ?? ""}
                      onChange={(e) => handleQuoteShipToInput("address1", e.target.value)}
                      onBlur={(e) => { if (mode !== "quote") handleShipToBlur("address1", e.target.value); }}
                    />
                  </div>

                  <div className="space-y-1 md:col-span-2">
                    <WorkspaceLabel className="text-xs text-muted-foreground">Address 2</WorkspaceLabel>
                    <Input
                      ref={shipToAddress2InputRef}
                      defaultValue={shipToData?.address2 ?? ""}
                      onChange={(e) => handleQuoteShipToInput("address2", e.target.value)}
                      onBlur={(e) => { if (mode !== "quote") handleShipToBlur("address2", e.target.value); }}
                    />
                  </div>

                  <div className="space-y-1">
                    <WorkspaceLabel className="text-xs text-muted-foreground">City</WorkspaceLabel>
                    <Input
                      ref={shipToCityInputRef}
                      defaultValue={shipToData?.city ?? ""}
                      onChange={(e) => handleQuoteShipToInput("city", e.target.value)}
                      onBlur={(e) => { if (mode !== "quote") handleShipToBlur("city", e.target.value); }}
                    />
                  </div>

                  <div className="space-y-1">
                    <WorkspaceLabel className="text-xs text-muted-foreground">State</WorkspaceLabel>
                    <Input
                      ref={shipToStateInputRef}
                      defaultValue={shipToData?.state ?? ""}
                      onChange={(e) => handleQuoteShipToInput("state", e.target.value)}
                      onBlur={(e) => { if (mode !== "quote") handleShipToBlur("state", e.target.value); }}
                    />
                  </div>

                  <div className="space-y-1">
                    <WorkspaceLabel className="text-xs text-muted-foreground">Postal Code</WorkspaceLabel>
                    <Input
                      ref={shipToPostalCodeInputRef}
                      defaultValue={shipToData?.postalCode ?? ""}
                      onChange={(e) => handleQuoteShipToInput("postalCode", e.target.value)}
                      onBlur={(e) => { if (mode !== "quote") handleShipToBlur("postalCode", e.target.value); }}
                    />
                  </div>
                </div>
              )}
            </div>

            {shippingCarrierFields}
            {upsBillingFields}
            {/* Shipping / Delivery Price */}
            {(fulfillmentMethod === "ship" || fulfillmentMethod === "deliver") && (
              <div className="space-y-2">
                <WorkspaceLabel className="text-sm font-medium">
                  {shippingPriceLabel ?? ((parentType === "order" || presentation === "order-entry") && fulfillmentMethod === "deliver" ? "Delivery Fee" : "Shipping Price")}
                </WorkspaceLabel>
                <div className="relative">
                  <span className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground">$</span>
                  <Input
                    type="text"
                    inputMode="decimal"
                    value={shippingDraft}
                    onFocus={() => setIsEditingShippingDraft(true)}
                    onChange={(e) => {
                      // Allow partial typing (e.g., "1", "12.", "12.5")
                      setShippingDraft(e.target.value);
                    }}
                    onBlur={(e) => {
                      const val = e.target.value.trim();
                      if (val === "" || val === "$") {
                        setShippingDraft("");
                        onShippingCentsChange?.(parentType === "order" ? 0 : null);
                      } else {
                        // Remove any $ symbols and parse
                        const cleaned = val.replace(/[$,]/g, "");
                        const dollars = Number.parseFloat(cleaned);
                        if (Number.isFinite(dollars) && dollars >= 0) {
                          const cents = Math.round(dollars * 100);
                          setShippingDraft(parentType === "order" && dollars === 0 ? "" : dollars.toFixed(2));
                          onShippingCentsChange?.(cents);
                        } else {
                          // Invalid input, reset to last valid value
                          setShippingDraft(
                            shippingCents != null
                              ? (parentType === "order" && shippingCents === 0 ? "" : (shippingCents / 100).toFixed(2))
                              : ""
                          );
                        }
                      }

                      setIsEditingShippingDraft(false);
                    }}
                    placeholder="0.00"
                    className="pl-7"
                    disabled={!isEditingFulfillment}
                  />
                </div>
              </div>
            )}

            {presentation === "order-entry" && (
              <div className="space-y-2">
                <WorkspaceLabel htmlFor="order-fulfillment-instructions" className="text-sm font-medium">
                  {fulfillmentMethod === "deliver" ? "Delivery instructions" : "Shipping instructions"}
                </WorkspaceLabel>
                <Textarea
                  id="order-fulfillment-instructions"
                  defaultValue={shippingInstructions ?? ""}
                  placeholder="Access details, timing, or handling instructions"
                  rows={2}
                  className="min-h-[64px]"
                  disabled={!canEditOrder || (!isQuoteMode && !isEditingFulfillment)}
                  onBlur={(event) => {
                    const nextValue = normalizeNullableString(event.target.value);
                    if ((shippingInstructions ?? null) === nextValue) return;
                    onShippingInstructionsChange?.(nextValue);
                  }}
                />
              </div>
            )}

            {/* Packing Slip (Order Mode Only) */}
            {parentType === "order" && (
            <div className="flex items-center justify-between">
              <span className="text-sm font-medium">Packing Slip</span>
              <Button
                variant="outline"
                size="sm"
                onClick={onGeneratePackingSlip}
                disabled={isQuoteMode || isGeneratingPackingSlip}
              >
                <FileText className="h-4 w-4 mr-2" />
                {isGeneratingPackingSlip ? "Generating..." : "Generate & View"}
              </Button>
            </div>
            )}

            {/* Manual Status Override (Manager+, Order Mode Only) */}
            {parentType === "order" && isManagerOrHigher && onFulfillmentStatusChange && (
              <div className="space-y-2">
                <WorkspaceLabel className="text-sm font-medium">Manual Status Override</WorkspaceLabel>
                <Select
                  value={fulfillmentStatus || "pending"}
                  onValueChange={(value) => onFulfillmentStatusChange(value as any)}
                >
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="pending">Pending</SelectItem>
                    <SelectItem value="packed">Packed</SelectItem>
                    <SelectItem value="shipped">Shipped</SelectItem>
                    <SelectItem value="delivered">Delivered</SelectItem>
                  </SelectContent>
                </Select>
              </div>
            )}

            <Separator />

            {/* Shipments (Order Mode Only) */}
            {parentType === "order" && (
            <div className="space-y-3">
              <div className="flex items-center justify-between">
                <span className="text-sm font-medium">Shipments ({shipments.length})</span>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={onAddShipment}
                  disabled={isQuoteMode}
                >
                  <Truck className="h-4 w-4 mr-2" />
                  Add Shipment
                </Button>
              </div>

              {shipments.length === 0 ? (
                <div className="text-xs text-muted-foreground">No shipments yet.</div>
              ) : (
                <div className="space-y-2">
                  {shipments.map((shipment) => (
                    <div
                      key={shipment.id}
                      className="border rounded-lg p-3 space-y-2"
                    >
                      <div className="flex items-start justify-between">
                        <div className="space-y-1">
                          <div className="flex items-center gap-2">
                            <Badge variant="outline" className="text-xs">
                              {shipment.carrier}
                            </Badge>
                            {shipment.deliveredAt && (
                              <Badge className="bg-green-500/10 text-green-500 border-green-500/20 text-xs">
                                Delivered
                              </Badge>
                            )}
                          </div>
                          <div className="flex items-center gap-2">
                            <span className="text-sm font-mono">
                              {shipment.trackingNumber}
                            </span>
                            {shipment.carrier !== "Other" && shipment.trackingNumber && (
                              <a
                                href={getTrackingUrl(shipment.carrier, shipment.trackingNumber)}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="text-primary hover:underline"
                              >
                                <ExternalLink className="h-3 w-3" />
                              </a>
                            )}
                          </div>
                          <div className="text-xs text-muted-foreground">
                            Shipped: {format(new Date(shipment.shippedAt), "MMM d, yyyy h:mm a")}
                          </div>
                          {shipment.deliveredAt && (
                            <div className="text-xs text-muted-foreground">
                              Delivered: {format(new Date(shipment.deliveredAt), "MMM d, yyyy h:mm a")}
                            </div>
                          )}
                          {shipment.notes && (
                            <div className="text-xs text-muted-foreground italic mt-1">
                              {shipment.notes}
                            </div>
                          )}
                        </div>
                        {!isQuoteMode && (
                          <div className="flex items-center gap-1">
                            {!shipment.deliveredAt && onMarkDelivered && (
                              <Button
                                variant="ghost"
                                size="sm"
                                onClick={() => onMarkDelivered(shipment)}
                                title="Mark as delivered"
                              >
                                <Check className="h-4 w-4" />
                              </Button>
                            )}

                            {onEditShipment && (
                              <Button
                                variant="ghost"
                                size="sm"
                                onClick={() => onEditShipment(shipment)}
                                title="Edit shipment"
                              >
                                <EditIcon className="h-4 w-4" />
                              </Button>
                            )}
                            
                            {isAdminOrOwner && onDeleteShipment && (
                              <Button
                                variant="ghost"
                                size="sm"
                                onClick={() => onDeleteShipment(shipment.id)}
                                className="text-destructive hover:text-destructive"
                              >
                                <Trash2 className="h-4 w-4" />
                              </Button>
                            )}
                          </div>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
            )}
          </>
        )}
      </CardContent>
      </FulfillmentPanelBody>
    </Card>
    </FulfillmentPanelFrame>
  );
}
