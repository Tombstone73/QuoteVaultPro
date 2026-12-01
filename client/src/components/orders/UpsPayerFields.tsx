import { Input } from "@/components/ui/input";
import type { UpsPayerView, UpsTransportationPayerInput } from "@shared/upsTransportationPayer";

export function upsPayerDraft(saved?: UpsPayerView): UpsTransportationPayerInput {
  return saved?.mode === "receiver" || saved?.mode === "third_party"
    ? { mode: saved.mode, country: saved.country, postalCode: saved.postalCode }
    : { mode: "company" };
}

export function upsPayerLabel(payer: Pick<UpsPayerView, "mode"> & { accountLast4?: string }) {
  switch (payer.mode) {
    case "company": return "Our UPS Account (default)";
    case "conflict": return "Choose the UPS payer for this combined shipment.";
    case "receiver":
    case "third_party": return `Customer UPS Account · ${payer.mode === "receiver" ? "Receiver" : "Third party"}${payer.accountLast4 ? ` · ••••${payer.accountLast4}` : ""}`;
  }
}

export function UpsPayerFields({ value, saved, onChange, disabled }: {
  value: UpsTransportationPayerInput | null;
  saved?: UpsPayerView;
  onChange: (payer: UpsTransportationPayerInput) => void;
  disabled?: boolean;
}) {
  const external = value && value.mode !== "company";
  const savedAccount = saved?.mode === "receiver" || saved?.mode === "third_party" ? saved.accountLast4 : null;
  const selectClass = "h-9 w-full rounded-md border border-input bg-background px-2 text-sm";
  return (
    <fieldset disabled={disabled} className="grid min-w-0 gap-2">
      <label className="grid max-w-sm gap-1 text-sm font-medium">
        Bill UPS Transportation To
        <select className={selectClass} value={value ? (external ? "customer" : "company") : ""} onChange={event =>
          onChange(event.target.value === "company" ? { mode: "company" }
            : savedAccount ? upsPayerDraft(saved) : { mode: "third_party", postalCode: "", country: "US" })}>
          {!value && <option value="" disabled>Choose a UPS payer</option>}
          <option value="company">Our UPS Account (default)</option>
          <option value="customer">Customer UPS Account</option>
        </select>
      </label>
      {external && <>
        <label className="grid max-w-sm gap-1 text-sm font-medium">
          UPS account holder
          <select className={selectClass} value={value.mode} onChange={event =>
            onChange({ ...value, mode: event.target.value === "receiver" ? "receiver" : "third_party" })}>
            <option value="third_party">Third party · account belongs to someone other than the Ship To recipient</option>
            <option value="receiver">Receiver · account belongs to the Ship To recipient</option>
          </select>
        </label>
        <div className="grid gap-2 sm:grid-cols-3">
          <label className="grid min-w-0 gap-1 text-sm font-medium">
            UPS account number
            <Input type="password" name="ups-billing-account" autoComplete="off" spellCheck={false} maxLength={6}
              placeholder={savedAccount ? `••••${savedAccount}` : undefined}
              value={value.accountNumber ?? ""}
              onChange={event => onChange({ ...value, accountNumber: event.target.value || undefined })} />
          </label>
          <label className="grid min-w-0 gap-1 text-sm font-medium">
            Account billing ZIP / postal code
            <Input autoComplete="off" maxLength={9} value={value.postalCode}
              onChange={event => onChange({ ...value, postalCode: event.target.value })} />
          </label>
          <label className="grid min-w-0 gap-1 text-sm font-medium">
            Account billing country
            <Input autoComplete="off" maxLength={2} value={value.country}
              onChange={event => onChange({ ...value, country: event.target.value.toUpperCase() })} />
          </label>
        </div>
        <p className="text-xs text-muted-foreground">
          Use the postal code and two-letter country registered with UPS.
          {savedAccount && " Leave the account number blank to keep the saved number."}
        </p>
      </>}
    </fieldset>
  );
}
