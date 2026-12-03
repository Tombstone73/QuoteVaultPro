import { useCallback, useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Building2, ImageUp, Loader2, Save, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Separator } from "@/components/ui/separator";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { useToast } from "@/hooks/use-toast";
import { apiFetchBlob, apiRequest } from "@/lib/queryClient";
import { useWorkspaceUnsavedChanges } from "@/contexts/navigationGuardRegistration";
import { parseCustomerShippingChargeCents } from "@shared/upsCustomerCharge";
import {
  INVOICE_LOGO_ACCEPT_ATTRIBUTE,
  INVOICE_LOGO_HELPER_TEXT,
  INVOICE_LOGO_MAX_BYTES,
  INVOICE_LOGO_TOO_LARGE_MESSAGE,
  INVOICE_LOGO_UNSUPPORTED_TYPE_MESSAGE,
  isInvoiceLogoAcceptedMimeType,
} from "@shared/companyInfoInvoiceBranding";

type Address = {
  line1?: string | null;
  line2?: string | null;
  city?: string | null;
  state?: string | null;
  postalCode?: string | null;
  country?: string | null;
};

type RemittanceAddress = Address & {
  enabled?: boolean | null;
};

type CompanySettings = {
  id: string | null;
  companyDisplayName?: string | null;
  legalCompanyName?: string | null;
  phone?: string | null;
  email?: string | null;
  website?: string | null;
  taxId?: string | null;
  physicalAddress?: Address | null;
  remittanceAddress?: RemittanceAddress | null;
  invoiceLogoUrl?: string | null;
  invoiceLogoAssetId?: string | null;
  invoiceLogoPreviewUrl?: string | null;
  invoiceLogoOriginalUrl?: string | null;
  invoiceLogoDisplayUrl?: string | null;
  invoicePaymentInstructions?: string | null;
  invoiceFooterNote?: string | null;
  checksPayableTo?: string | null;
  upsShippingHandlingFeeCents?: number;
};

const emptyAddress: Address = {
  line1: "",
  line2: "",
  city: "",
  state: "",
  postalCode: "",
  country: "",
};

const emptySettings: CompanySettings = {
  id: null,
  companyDisplayName: "",
  legalCompanyName: "",
  phone: "",
  email: "",
  website: "",
  taxId: "",
  physicalAddress: emptyAddress,
  remittanceAddress: { ...emptyAddress, enabled: false },
  invoiceLogoUrl: "",
  invoiceLogoAssetId: "",
  invoiceLogoPreviewUrl: "",
  invoiceLogoOriginalUrl: "",
  invoiceLogoDisplayUrl: "",
  invoicePaymentInstructions: "",
  invoiceFooterNote: "",
  checksPayableTo: "",
};

function normalizeAddress(address: Address | null | undefined): Address {
  return { ...emptyAddress, ...(address ?? {}) };
}

function normalizeSettings(settings: CompanySettings | null | undefined): CompanySettings {
  return {
    ...emptySettings,
    ...(settings ?? {}),
    physicalAddress: normalizeAddress(settings?.physicalAddress),
    remittanceAddress: {
      ...emptyAddress,
      ...(settings?.remittanceAddress ?? {}),
      enabled: settings?.remittanceAddress?.enabled === true,
    },
  };
}

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result || "");
      resolve(result.includes(",") ? result.split(",")[1] : result);
    };
    reader.onerror = () => reject(reader.error ?? new Error("Could not read file"));
    reader.readAsDataURL(file);
  });
}

export function validateInvoiceLogoFileForUpload(file: Pick<File, "size" | "type">): string | null {
  if (!isInvoiceLogoAcceptedMimeType(file.type)) {
    return INVOICE_LOGO_UNSUPPORTED_TYPE_MESSAGE;
  }
  if (file.size > INVOICE_LOGO_MAX_BYTES) {
    return INVOICE_LOGO_TOO_LARGE_MESSAGE;
  }
  return null;
}

function extractUploadErrorMessage(error: Error): string {
  const jsonStart = error.message.indexOf("{");
  if (jsonStart >= 0) {
    try {
      const parsed = JSON.parse(error.message.slice(jsonStart));
      if (typeof parsed?.message === "string" && parsed.message.trim()) {
        return parsed.message;
      }
    } catch {
      // Fall through to the raw error message.
    }
  }
  return error.message;
}

function toAuthorizedLogoReadUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("/objects/")) return trimmed;
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.pathname.startsWith("/objects/")) return `${parsed.pathname}${parsed.search}`;
    } catch {
      return null;
    }
  }
  return null;
}

function savedLogoCandidates(settings: CompanySettings): string[] {
  const candidates = [settings.invoiceLogoPreviewUrl, settings.invoiceLogoOriginalUrl, settings.invoiceLogoDisplayUrl];
  if (!settings.invoiceLogoAssetId) candidates.push(settings.invoiceLogoUrl);
  return Array.from(new Set(candidates.map(toAuthorizedLogoReadUrl).filter((url): url is string => !!url)));
}

type LogoStatus = "none" | "uploading" | "selectedUnavailable" | "savedLoading" | "savedActive" | "savedUnavailable" | "removing" | "removed";

const nonLogoKeys = ["companyDisplayName", "legalCompanyName", "phone", "email", "website", "taxId", "physicalAddress", "remittanceAddress", "invoicePaymentInstructions", "invoiceFooterNote", "checksPayableTo"] as const;
function nonLogoFields(value: CompanySettings) {
  return Object.fromEntries(nonLogoKeys.map(key => [key, key === "physicalAddress" || key === "remittanceAddress"
    ? Object.fromEntries(Object.entries(normalizeAddress(value[key] as Address)).map(([name, field]) => [name, typeof field === "string" ? field.trim() : field]))
    : String(value[key] ?? "").trim()]));
}

export function CompanyInfoInvoiceBrandingCard() {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [draft, setDraft] = useState<CompanySettings>(emptySettings);
  const [baseline, setBaseline] = useState<CompanySettings>(emptySettings);
  const initializedRef = useRef(false);
  const savedLogoRef = useRef<CompanySettings>(emptySettings);
  const draftRef = useRef(draft); draftRef.current = draft;
  const [handlingFeeAmount, setHandlingFeeAmount] = useState("0.00");
  const feeRef = useRef(handlingFeeAmount); feeRef.current = handlingFeeAmount;
  const saveInFlightRef = useRef<Promise<unknown> | null>(null);
  const [logoPreviewUrl, setLogoPreviewUrl] = useState("");
  const [logoStatus, setLogoStatus] = useState<LogoStatus>("none");
  const [logoSaveError, setLogoSaveError] = useState<string | null>(null);
  const [logoFileDetails, setLogoFileDetails] = useState("");
  const selectedObjectUrlRef = useRef<string | null>(null);
  const savedObjectUrlRef = useRef<string | null>(null);
  const logoLoadGenerationRef = useRef(0);
  const selectedImageSizeRef = useRef(0);

  const { data: settings, isLoading } = useQuery<CompanySettings>({
    queryKey: ["/api/company-settings"],
  });

  const revokeLogoUrls = () => {
    if (selectedObjectUrlRef.current) URL.revokeObjectURL(selectedObjectUrlRef.current);
    if (savedObjectUrlRef.current) URL.revokeObjectURL(savedObjectUrlRef.current);
    selectedObjectUrlRef.current = null;
    savedObjectUrlRef.current = null;
  };

  const loadSavedLogo = (normalized: CompanySettings) => {
    const generation = ++logoLoadGenerationRef.current;
    revokeLogoUrls();
    setLogoPreviewUrl("");
    setLogoFileDetails("");
    const hasSavedLogo = !!(normalized.invoiceLogoAssetId || normalized.invoiceLogoUrl);
    const candidates = savedLogoCandidates(normalized);
    if (!hasSavedLogo) return setLogoStatus("none");
    if (!candidates.length) {
      // Older settings may contain an external image URL without a canonical asset.
      const legacyUrl = !normalized.invoiceLogoAssetId && /^https?:\/\//i.test(normalized.invoiceLogoUrl ?? "")
        ? String(normalized.invoiceLogoUrl)
        : null;
      if (legacyUrl) {
        setLogoPreviewUrl(legacyUrl);
        return setLogoStatus("savedLoading");
      }
      return setLogoStatus("savedUnavailable");
    }
    setLogoStatus("savedLoading");
    void (async () => {
      for (const candidate of candidates) {
        let objectUrl: string | null = null;
        try {
          const blob = await apiFetchBlob(candidate, { method: "GET" });
          objectUrl = URL.createObjectURL(blob);
          const image = new Image();
          image.src = objectUrl;
          await image.decode();
          if (generation !== logoLoadGenerationRef.current) {
            URL.revokeObjectURL(objectUrl);
            return;
          }
          savedObjectUrlRef.current = objectUrl;
          setLogoPreviewUrl(objectUrl);
          setLogoStatus("savedActive");
          return;
        } catch {
          if (objectUrl) URL.revokeObjectURL(objectUrl);
        }
      }
      if (generation === logoLoadGenerationRef.current) setLogoStatus("savedUnavailable");
    })();
  };

  useEffect(() => {
    if (!settings || initializedRef.current) return;
    initializedRef.current = true;
    const normalized = normalizeSettings(settings);
    setDraft(normalized);
    setBaseline(normalized);
    savedLogoRef.current = normalized;
    setHandlingFeeAmount(((normalized.upsShippingHandlingFeeCents ?? 0) / 100).toFixed(2));
    loadSavedLogo(normalized);
  }, [settings]);

  useEffect(() => () => {
    logoLoadGenerationRef.current++;
    revokeLogoUrls();
  }, []);

  const saveMutation = useMutation({
    mutationFn: async ({ data, feeCents }: { data: CompanySettings; feeCents: number; feeAmount: string }) => {
      const payload = {
        companyDisplayName: data.companyDisplayName,
        legalCompanyName: data.legalCompanyName,
        phone: data.phone,
        email: data.email,
        website: data.website,
        taxId: data.taxId,
        physicalAddress: normalizeAddress(data.physicalAddress),
        remittanceAddress: {
          ...normalizeAddress(data.remittanceAddress),
          enabled: data.remittanceAddress?.enabled === true,
        },
        invoicePaymentInstructions: data.invoicePaymentInstructions,
        invoiceFooterNote: data.invoiceFooterNote,
        checksPayableTo: data.checksPayableTo,
        upsShippingHandlingFeeCents: feeCents,
      };
      const endpoint = data.id ? `/api/company-settings/${data.id}` : "/api/company-settings";
      const method = data.id ? "PATCH" : "POST";
      const response = await apiRequest(method, endpoint, payload);
      return response.json();
    },
    onSuccess: async (saved, variables) => {
      await queryClient.cancelQueries({ queryKey: ["/api/company-settings"] });
      const normalized = normalizeSettings(saved);
      setBaseline(normalized);
      queryClient.setQueryData(["/api/company-settings"], normalized);
      setDraft(current => {
        const merged = { ...current, id: normalized.id };
        for (const key of nonLogoKeys) {
          if (JSON.stringify(current[key]) === JSON.stringify(variables.data[key])) (merged as any)[key] = normalized[key];
        }
        return merged;
      });
      setHandlingFeeAmount(current => current === variables.feeAmount
        ? ((normalized.upsShippingHandlingFeeCents ?? 0) / 100).toFixed(2) : current);
      toast({ title: "Company info saved", description: "Invoice branding settings are ready for generated invoices." });
    },
    onError: (error: Error) => {
      toast({ title: "Could not save company info", description: error.message, variant: "destructive" });
    },
  });

  const saveManual = () => {
    if (saveInFlightRef.current) return saveInFlightRef.current;
    const feeCents = parseCustomerShippingChargeCents(feeRef.current.trim() || "0");
    if (feeCents === null) return Promise.reject(new Error("Enter a nonnegative UPS handling fee with up to two decimal places."));
    const data = { ...draftRef.current, upsShippingHandlingFeeCents: feeCents };
    const promise = saveMutation.mutateAsync({ data, feeCents, feeAmount: feeRef.current }).finally(() => { saveInFlightRef.current = null; });
    saveInFlightRef.current = promise;
    return promise;
  };
  const feeCents = parseCustomerShippingChargeCents(handlingFeeAmount.trim() || "0");
  const dirty = initializedRef.current && (JSON.stringify(nonLogoFields(draft)) !== JSON.stringify(nonLogoFields(baseline)) || feeCents !== (baseline.upsShippingHandlingFeeCents ?? 0));
  const saveManualRef = useRef(saveManual); saveManualRef.current = saveManual;
  const guardSave = useCallback(async () => { await saveManualRef.current(); }, []);
  useWorkspaceUnsavedChanges(dirty, "Company Info", guardSave);

  const uploadMutation = useMutation({
    mutationFn: async (file: File) => {
      const validationMessage = validateInvoiceLogoFileForUpload(file);
      if (validationMessage) {
        throw new Error(validationMessage);
      }
      const dataBase64 = await fileToBase64(file);
      const response = await apiRequest("POST", "/api/company-settings/invoice-logo", {
        fileName: file.name,
        mimeType: file.type,
        dataBase64,
      });
      return response.json();
    },
    onSuccess: async (uploaded) => {
      await queryClient.cancelQueries({ queryKey: ["/api/company-settings"] });
      const normalized = normalizeSettings(uploaded.settings);
      savedLogoRef.current = normalized;
      queryClient.setQueryData(["/api/company-settings"], normalized);
      setLogoSaveError(null);
      setDraft((current) => ({
        ...current,
        invoiceLogoUrl: normalized.invoiceLogoUrl,
        invoiceLogoAssetId: normalized.invoiceLogoAssetId,
        invoiceLogoPreviewUrl: normalized.invoiceLogoPreviewUrl,
        invoiceLogoOriginalUrl: normalized.invoiceLogoOriginalUrl,
        invoiceLogoDisplayUrl: normalized.invoiceLogoDisplayUrl,
      }));
      loadSavedLogo(normalized);
    },
    onError: (error: Error) => {
      logoLoadGenerationRef.current++;
      revokeLogoUrls();
      loadSavedLogo(savedLogoRef.current);
      setLogoSaveError(extractUploadErrorMessage(error));
    },
  });

  const removeMutation = useMutation({
    mutationFn: async () => (await apiRequest("DELETE", "/api/company-settings/invoice-logo")).json(),
    onSuccess: async (saved) => {
      await queryClient.cancelQueries({ queryKey: ["/api/company-settings"] });
      const normalized = normalizeSettings(saved);
      savedLogoRef.current = normalized;
      queryClient.setQueryData(["/api/company-settings"], normalized);
      setLogoSaveError(null);
      setDraft(current => ({ ...current, invoiceLogoUrl: null, invoiceLogoAssetId: null, invoiceLogoPreviewUrl: null, invoiceLogoOriginalUrl: null, invoiceLogoDisplayUrl: null }));
      loadSavedLogo(normalized);
      setLogoStatus("removed");
    },
    onError: (error: Error) => {
      loadSavedLogo(savedLogoRef.current);
      setLogoSaveError(extractUploadErrorMessage(error));
    },
  });

  const setField = <K extends keyof CompanySettings>(key: K, value: CompanySettings[K]) => {
    setDraft((current) => ({ ...current, [key]: value }));
  };

  const setAddressField = (scope: "physicalAddress" | "remittanceAddress", key: keyof Address, value: string) => {
    setDraft((current) => ({
      ...current,
      [scope]: {
        ...normalizeAddress(current[scope]),
        ...(scope === "remittanceAddress" ? { enabled: current.remittanceAddress?.enabled === true } : {}),
        [key]: value,
      },
    }));
  };

  const handlingFeeCents = parseCustomerShippingChargeCents(handlingFeeAmount.trim() || "0");
  const remittanceEnabled = draft.remittanceAddress?.enabled === true;
  const hasLogo = !!(logoPreviewUrl || draft.invoiceLogoAssetId || draft.invoiceLogoUrl);
  const showLogoFallback = logoStatus === "savedUnavailable" || logoStatus === "selectedUnavailable";
  const logoStatusText: Record<LogoStatus, string> = {
    none: "", uploading: "Saving logo…", selectedUnavailable: "Selected image preview unavailable while saving…",
    savedLoading: "Loading saved logo…", savedActive: "Saved and active", savedUnavailable: "Saved, but preview unavailable", removing: "Removing logo…", removed: "Logo removed",
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Building2 className="h-5 w-5" />
          Company Info & Branding
        </CardTitle>
        <CardDescription>
          Organization identity, logo, contact information, and invoice display details.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-6">
        {isLoading ? (
          <div className="flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" />
            Loading company info
          </div>
        ) : (
          <>
            <div>
              <h3 id="company-info-branding" tabIndex={-1} className="text-base font-semibold scroll-mt-6">Company Info & Branding</h3>
              <p className="text-sm text-muted-foreground">
                These fields identify the organization on invoices and other generated documents.
              </p>
            </div>

            <div className="grid gap-4 md:grid-cols-2">
              <div className="space-y-2">
                <Label htmlFor="company-display-name">Display name</Label>
                <Input id="company-display-name" value={draft.companyDisplayName ?? ""} onChange={(event) => setField("companyDisplayName", event.target.value)} />
              </div>
              <div className="space-y-2">
                <Label htmlFor="legal-company-name">Legal name</Label>
                <Input id="legal-company-name" value={draft.legalCompanyName ?? ""} onChange={(event) => setField("legalCompanyName", event.target.value)} />
              </div>
              <div className="space-y-2">
                <Label htmlFor="company-phone">Phone</Label>
                <Input id="company-phone" value={draft.phone ?? ""} onChange={(event) => setField("phone", event.target.value)} />
              </div>
              <div className="space-y-2">
                <Label htmlFor="company-email">Email</Label>
                <Input id="company-email" type="email" value={draft.email ?? ""} onChange={(event) => setField("email", event.target.value)} />
              </div>
              <div className="space-y-2">
                <Label htmlFor="company-website">Website</Label>
                <Input id="company-website" value={draft.website ?? ""} onChange={(event) => setField("website", event.target.value)} />
              </div>
              <div className="space-y-2">
                <Label htmlFor="company-tax-id">Tax ID</Label>
                <Input id="company-tax-id" value={draft.taxId ?? ""} onChange={(event) => setField("taxId", event.target.value)} />
              </div>
            </div>

            <Separator />

            <div className="grid gap-6 lg:grid-cols-[260px_1fr]">
              <div className="space-y-3">
                <Label>Invoice logo</Label>
                <div className="flex h-32 items-center justify-center rounded-md border bg-muted/30 p-3">
                  {hasLogo ? (
                    showLogoFallback ? (
                      <span className="text-sm text-muted-foreground">Logo could not be loaded</span>
                    ) : logoPreviewUrl ? (
                      <img
                        src={logoPreviewUrl}
                        alt="Invoice logo preview"
                        className="max-h-full max-w-full object-contain"
                        onLoad={(event) => {
                          if (selectedObjectUrlRef.current === logoPreviewUrl) {
                            const image = event.currentTarget;
                            setLogoFileDetails(`${image.naturalWidth} × ${image.naturalHeight} px · ${Math.round(selectedImageSizeRef.current / 1024)} KB`);
                          } else if (/^https?:\/\//i.test(logoPreviewUrl)) {
                            setLogoStatus("savedActive");
                          }
                        }}
                        onError={() => {
                          setLogoStatus(selectedObjectUrlRef.current === logoPreviewUrl ? "selectedUnavailable" : "savedUnavailable");
                        }}
                      />
                    ) : (
                      <span className="text-sm text-muted-foreground">Loading logo preview</span>
                    )
                  ) : (
                    <span className="text-sm text-muted-foreground">No logo selected</span>
                  )}
                </div>
                {logoStatusText[logoStatus] && <p role="status" className="text-xs text-muted-foreground">{logoStatusText[logoStatus]}</p>}
                {logoSaveError && <p role="alert" className="text-xs text-destructive">Could not save logo. Previous logo retained. {logoSaveError}</p>}
                {logoFileDetails && <p className="text-xs text-muted-foreground">{logoFileDetails}</p>}
                <input
                  ref={fileInputRef}
                  className="hidden"
                  type="file"
                  accept={INVOICE_LOGO_ACCEPT_ATTRIBUTE}
                  onChange={(event) => {
                    const file = event.target.files?.[0];
                    if (file) {
                      const validationMessage = validateInvoiceLogoFileForUpload(file);
                      if (validationMessage) {
                        toast({ title: "Logo upload rejected", description: validationMessage, variant: "destructive" });
                      } else {
                        logoLoadGenerationRef.current++;
                        revokeLogoUrls();
                        selectedImageSizeRef.current = file.size;
                        setLogoSaveError(null);
                        const objectUrl = URL.createObjectURL(file);
                        selectedObjectUrlRef.current = objectUrl;
                        setLogoPreviewUrl(objectUrl);
                        setLogoStatus("uploading");
                        setLogoFileDetails("");
                        uploadMutation.mutate(file);
                      }
                    }
                    event.currentTarget.value = "";
                  }}
                />
                <p className="text-xs text-muted-foreground">{INVOICE_LOGO_HELPER_TEXT}</p>
                <div className="flex flex-wrap gap-2">
                  <Button type="button" variant="outline" onClick={() => fileInputRef.current?.click()} disabled={uploadMutation.isPending || removeMutation.isPending || saveMutation.isPending}>
                    {uploadMutation.isPending ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <ImageUp className="mr-2 h-4 w-4" />}
                    {hasLogo ? "Replace" : "Upload"}
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    disabled={!hasLogo || uploadMutation.isPending || removeMutation.isPending || saveMutation.isPending}
                    onClick={() => {
                      setLogoStatus("removing");
                      removeMutation.mutate();
                    }}
                  >
                    <Trash2 className="mr-2 h-4 w-4" />
                    Remove
                  </Button>
                </div>
              </div>

              <div className="grid gap-4 md:grid-cols-2">
                <div className="space-y-2 md:col-span-2">
                  <Label>Physical address</Label>
                  <Input value={draft.physicalAddress?.line1 ?? ""} placeholder="Line 1" onChange={(event) => setAddressField("physicalAddress", "line1", event.target.value)} />
                  <Input value={draft.physicalAddress?.line2 ?? ""} placeholder="Line 2" onChange={(event) => setAddressField("physicalAddress", "line2", event.target.value)} />
                </div>
                <Input value={draft.physicalAddress?.city ?? ""} placeholder="City" onChange={(event) => setAddressField("physicalAddress", "city", event.target.value)} />
                <Input value={draft.physicalAddress?.state ?? ""} placeholder="State" onChange={(event) => setAddressField("physicalAddress", "state", event.target.value)} />
                <Input value={draft.physicalAddress?.postalCode ?? ""} placeholder="Postal code" onChange={(event) => setAddressField("physicalAddress", "postalCode", event.target.value)} />
                <Input value={draft.physicalAddress?.country ?? ""} placeholder="Country" onChange={(event) => setAddressField("physicalAddress", "country", event.target.value)} />
              </div>
            </div>

            <Separator />

            <div className="space-y-4">
              <div>
                <h3 id="invoice-payment-details" tabIndex={-1} className="text-base font-semibold scroll-mt-6">Invoice & Payment Details</h3>
                <p className="text-sm text-muted-foreground">
                  Payment mailing details and invoice-specific instructions shown on generated invoices.
                </p>
              </div>

              <div className="flex items-center justify-between gap-3 rounded-md border p-3">
                <div>
                  <Label htmlFor="remittance-enabled">Use separate remittance address</Label>
                  <p className="text-xs text-muted-foreground">When off, invoices use the physical address for payment mailing display.</p>
                </div>
                <Switch
                  id="remittance-enabled"
                  checked={remittanceEnabled}
                  onCheckedChange={(enabled) => setDraft((current) => ({
                    ...current,
                    remittanceAddress: { ...normalizeAddress(current.remittanceAddress), enabled },
                  }))}
                />
              </div>

              {remittanceEnabled ? (
                <div className="grid gap-4 md:grid-cols-2">
                  <div className="space-y-2 md:col-span-2">
                    <Label>Send payments to</Label>
                    <Input value={draft.remittanceAddress?.line1 ?? ""} placeholder="Line 1" onChange={(event) => setAddressField("remittanceAddress", "line1", event.target.value)} />
                    <Input value={draft.remittanceAddress?.line2 ?? ""} placeholder="Line 2" onChange={(event) => setAddressField("remittanceAddress", "line2", event.target.value)} />
                  </div>
                  <Input value={draft.remittanceAddress?.city ?? ""} placeholder="City" onChange={(event) => setAddressField("remittanceAddress", "city", event.target.value)} />
                  <Input value={draft.remittanceAddress?.state ?? ""} placeholder="State" onChange={(event) => setAddressField("remittanceAddress", "state", event.target.value)} />
                  <Input value={draft.remittanceAddress?.postalCode ?? ""} placeholder="Postal code" onChange={(event) => setAddressField("remittanceAddress", "postalCode", event.target.value)} />
                  <Input value={draft.remittanceAddress?.country ?? ""} placeholder="Country" onChange={(event) => setAddressField("remittanceAddress", "country", event.target.value)} />
                </div>
              ) : null}
            </div>

            <div className="grid gap-4 md:grid-cols-2">
              <div className="space-y-2">
                <Label htmlFor="checks-payable-to">Checks payable to</Label>
                <Input id="checks-payable-to" value={draft.checksPayableTo ?? ""} onChange={(event) => setField("checksPayableTo", event.target.value)} />
              </div>
              <div className="space-y-2">
                <Label htmlFor="invoice-footer-note">Invoice footer note</Label>
                <Input id="invoice-footer-note" value={draft.invoiceFooterNote ?? ""} onChange={(event) => setField("invoiceFooterNote", event.target.value)} />
              </div>
              <div className="space-y-2 md:col-span-2">
                <Label htmlFor="invoice-payment-instructions">Payment instructions</Label>
                <Textarea
                  id="invoice-payment-instructions"
                  rows={3}
                  value={draft.invoicePaymentInstructions ?? ""}
                  onChange={(event) => setField("invoicePaymentInstructions", event.target.value)}
                />
              </div>
            </div>

            <Separator />

            <div className="space-y-2">
              <Label htmlFor="ups-shipping-handling-fee">UPS handling fee (USD)</Label>
              <Input
                id="ups-shipping-handling-fee"
                className="max-w-48"
                inputMode="decimal"
                value={handlingFeeAmount}
                aria-invalid={handlingFeeCents === null}
                aria-describedby="ups-shipping-handling-fee-help"
                onChange={(event) => setHandlingFeeAmount(event.target.value)}
              />
              <p id="ups-shipping-handling-fee-help" className="text-xs text-muted-foreground">
                Added once to the selected UPS rate when it sets the Order’s customer shipping charge.
              </p>
              {handlingFeeCents === null && (
                <p role="alert" className="text-xs text-destructive">Enter a nonnegative amount with up to two decimal places.</p>
              )}
            </div>

            <div className="flex justify-end">
              <Button
                type="button"
                onClick={() => {
                  if (handlingFeeCents !== null) void saveManual().catch(() => {});
                }}
                disabled={saveMutation.isPending || uploadMutation.isPending || removeMutation.isPending || handlingFeeCents === null}
              >
                {saveMutation.isPending ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Save className="mr-2 h-4 w-4" />}
                Save Company Info
              </Button>
            </div>
          </>
        )}
      </CardContent>
    </Card>
  );
}
