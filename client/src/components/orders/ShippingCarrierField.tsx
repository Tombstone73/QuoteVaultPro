import { Input } from "@/components/ui/input";
import { maxShippingCarrierLength, normalizeShippingCarrier, shippingCarrierOptions } from "@shared/shippingCarrier";

export function ShippingCarrierField({ value, onChange, label, disabled }: {
  value: string | null | undefined;
  onChange: (value: string) => void;
  label: string;
  disabled?: boolean;
}) {
  const carrier = normalizeShippingCarrier(value);
  const option = carrier === null ? "Not Specified"
    : carrier === "UPS" || carrier === "FedEx" || carrier === "USPS" ? carrier : "Other";
  return (
    <div className="flex flex-wrap items-end gap-2">
      <label className="grid gap-1 text-sm font-medium">
        {label}
        <select value={option} disabled={disabled}
          className="h-9 rounded-md border border-input bg-background px-2 text-sm"
          onChange={event => onChange(event.target.value === "Not Specified" ? "" : event.target.value)}>
          {shippingCarrierOptions.map(choice => <option key={choice} value={choice}>{choice}</option>)}
        </select>
      </label>
      {option === "Other" && <label className="grid min-w-0 gap-1 text-sm font-medium">
        Carrier name
        <Input value={carrier === "Other" ? "" : value ?? ""} disabled={disabled} required
          maxLength={maxShippingCarrierLength} onChange={event => onChange(event.target.value.trim() ? event.target.value : "Other")} />
      </label>}
    </div>
  );
}
