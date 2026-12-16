/** Resolve the explicitly configured selling rate, including old catalog fields.
 * A present but empty value stays missing instead of reviving a lower-priority rate. */
export function readConfiguredHourlyRate(pricingProfileConfig: unknown, treeMeta: unknown): number | null {
  const record = (value: unknown): Record<string, unknown> | undefined =>
    value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
  const config = record(pricingProfileConfig);
  const meta = record(treeMeta);
  for (const values of [config?.formulaVariables, config?.variables, meta?.formulaVariables, meta?.pricingFormulaVariables]) {
    const variables = record(values);
    if (!variables || !Object.hasOwn(variables, "hourly_rate")) continue;
    const raw = variables.hourly_rate;
    if (typeof raw !== "number" && (typeof raw !== "string" || !raw.trim())) return null;
    const rate = Number(raw);
    return Number.isFinite(rate) && rate >= 0 ? rate : null;
  }
  return null;
}

/** Frozen PBV2 commercial terms for hourly services. */
export type HourlyServiceCommercialTerms = { quantity: number; rateCents: number; unit: "hour" };

function positive(value: unknown): number | null {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

export function resolveHourlyServiceCommercialTerms(record: Record<string, any> | null | undefined): HourlyServiceCommercialTerms | null {
  const snapshot = record?.pbv2SnapshotJson;
  const meta = snapshot?.treeJson?.meta;
  const billingUnit = meta?.billingUnit;
  if (billingUnit?.kind !== "hour" || typeof billingUnit.selectionKey !== "string") return null;
  const selections = snapshot?.selections ?? snapshot?.pbv2PricingSnapshot?.effectiveSelections ?? record?.optionSelectionsJson?.selected;
  const selected = selections?.[billingUnit.selectionKey];
  const hours = positive(selected && typeof selected === "object" && "value" in selected ? selected.value : selected);
  const rate = Number((meta.pricingFormulaVariables ?? meta.formulaVariables ?? {}).hourly_rate);
  if (hours === null || !Number.isFinite(rate) || rate < 0) return null;
  return { quantity: hours, rateCents: Math.round(rate * 100), unit: "hour" };
}
