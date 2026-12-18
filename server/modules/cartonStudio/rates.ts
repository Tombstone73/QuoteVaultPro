import { fail, type Context } from "./context";
import type { UpsRatePackage } from "../../services/ups/upsRates";
import { rounded } from "@shared/cartonStudio/shared";
import { daily } from "@shared/cartonStudio/policy";

type Entry = {
  outside: number[];
  full: number;
  last: number;
  cartons: number;
};
export function packagesFor(i: Entry): UpsRatePackage[] {
  i = { ...i, full: rounded(i.full), last: rounded(i.last) };
  const [lengthIn, widthIn, heightIn] = i.outside
    .map(Math.ceil)
    .sort((a, b) => b - a);
  const m = daily.maximum;
  if (
    lengthIn > m.length ||
    lengthIn + 2 * (widthIn + heightIn) > m.girth ||
    Math.max(i.full, i.last) > m.weight ||
    i.last > i.full ||
    (i.cartons === 1 && i.last !== i.full)
  )
    return fail(
      422,
      "Only eligible parcels with complete weights can be rated.",
    );
  return Array.from({ length: i.cartons }, (_, j) => ({
    id: String(j + 1),
    packagingType: "02",
    weightLbs: Math.ceil(j === i.cartons - 1 ? i.last : i.full),
    lengthIn,
    widthIn,
    heightIn,
  }));
}
// Hypothetical layouts cannot be recorded as purchase-ready fulfillment quotes.
// Use only company-paid domestic draft context and the host's rating primitives.
async function contextFor(c: Context, shipmentId: string) {
  const { resolveUpsShippingContext, countryCode } =
    await import("../../services/ups/upsRates");
  const { upsEnvironmentMode } =
    await import("../../services/ups/upsConnection");
  const ctx = await resolveUpsShippingContext(c.org, shipmentId).catch(() =>
    fail(
      409,
      "Select a UPS draft in this organization with complete shipping addresses.",
    ),
  );
  if (
    ctx.payer.mode !== "company" ||
    [ctx.origin, ctx.destination, ctx.sender].some(
      (p) => countryCode(p.country) !== "US",
    )
  )
    return fail(
      422,
      "Comparison requires a company-paid US domestic shipment.",
    );
  return { ...ctx, mode: upsEnvironmentMode() };
}
export async function previewRates(c: Context, id: string) {
  const { origin, destination, sender, mode, shipment } = await contextFor(
    c,
    id,
  );
  const { fingerprint } = await import("../../operations/readEvidence");
  return {
    mode,
    id,
    context: fingerprint([
      origin,
      sender,
      destination,
      shipment.shipDate,
      shipment.updatedAt,
    ]),
  };
}
export async function compareRates(
  c: Context,
  i: { shipmentId: string; options: Entry[] },
) {
  const packages = i.options.map(packagesFor);
  const { origin, sender, destination, payer, shipment, mode } =
    await contextFor(c, i.shipmentId);
  const { buildUpsRateRequest, normalizeUpsRates } =
    await import("../../services/ups/upsRates");
  const { upsRateCredentials } =
    await import("../../services/ups/upsConnection");
  const credentials = await upsRateCredentials(c.org).catch(() =>
    fail(409, "Check the organization's UPS connection and rate entitlement."),
  );
  const shipDate = shipment.shipDate
    ? new Date(shipment.shipDate).toISOString().slice(0, 10)
    : null;
  const quotes = await Promise.all(
    packages.map(async (boxes) => {
      const request = buildUpsRateRequest({
        origin,
        sender,
        destination,
        shipperNumber: credentials.accountNumber,
        packages: boxes,
        shipDate,
        payer,
      });
      const res = await fetch(
        credentials.baseUrl +
          "/api/rating/v2409/" +
          (shipDate ? "Shoptimeintransit" : "Shop"),
        {
          method: "POST",
          redirect: "error",
          signal: AbortSignal.timeout(15000),
          headers: {
            Authorization: "Bearer " + credentials.token,
            "Content-Type": "application/json",
            Accept: "application/json",
            transactionSrc: "PrintersHero",
            transId: crypto.randomUUID().replaceAll("-", ""),
          },
          body: JSON.stringify(request),
        },
      ).catch(() => null);
      if (!res?.ok) return [];
      return normalizeUpsRates(await res.json().catch(() => null))
        .filter((r) => r.negotiated && r.currency === "USD")
        .map(({ serviceCode, serviceName, total }) => ({
          serviceCode,
          serviceName,
          total,
        }));
    }),
  );
  return { mode, quotes };
}
