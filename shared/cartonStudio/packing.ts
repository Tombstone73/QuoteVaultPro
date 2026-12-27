import { z } from "zod";

export const packingNames = {
  flat: "Ship flat",
  length: "Fold length in half",
  width: "Fold width in half",
  custom: "Custom packed dimensions",
} as const;
export type PackingMode = keyof typeof packingNames;
const span = z.number().positive().max(200);
export const configurationSchema = z
  .strictObject({
    mode: z.enum(["length", "width", "custom"]),
    confirmed: z.boolean(),
    customLength: span.optional(),
    customWidth: span.optional(),
    packedThickness: span.optional(),
    extraHeight: z.number().nonnegative().max(200).optional(),
  })
  .superRefine((c, ctx) => {
    const issue = (message: string) =>
      ctx.addIssue({ code: "custom", message });
    if (!c.confirmed)
      issue(
        "Confirm customer permission for this packing configuration before searching.",
      );
    if (c.mode === "custom") {
      if (!c.customLength || !c.customWidth)
        issue("Enter both custom packed dimensions.");
    } else if (c.customLength != null || c.customWidth != null)
      issue("Custom dimensions require custom packing.");
  });

// The absence of a configuration always means flat. Measurements belong only
// to this configuration. Length and width here are always the finished piece.
export const productFields = {
  length: span,
  width: span,
  thickness: span.optional(),
  measured: span.optional(),
  sample: z.number().int().positive().max(100000000).optional(),
  pieceWeight: z.number().positive().max(1000000).optional(),
  configuration: configurationSchema.optional(),
};
type ProductInput = z.infer<z.ZodObject<typeof productFields>>;
export function packedProduct(p: ProductInput) {
  const c = p.configuration;
  const mode = c?.mode ?? "flat";
  const length =
    mode === "custom"
      ? c!.customLength!
      : mode === "length"
        ? p.length / 2
        : p.length;
  const width =
    mode === "custom"
      ? c!.customWidth!
      : mode === "width"
        ? p.width / 2
        : p.width;
  const theoretical =
    mode === "custom" || !p.thickness
      ? undefined
      : p.thickness * (mode === "flat" ? 1 : 2);
  const thickness =
    p.measured && p.sample
      ? p.measured / p.sample
      : (c?.packedThickness ?? theoretical);
  return {
    mode,
    length,
    width,
    theoretical,
    thickness,
    extraHeight: c?.extraHeight ?? 0,
  } as const;
}
export function checkProduct(p: ProductInput, ctx: z.RefinementCtx) {
  const issue = (message: string) => ctx.addIssue({ code: "custom", message });
  if ((p.sample == null) !== (p.measured == null))
    issue("Enter both measured height and sample count.");
  else if (!packedProduct(p).thickness)
    issue(
      p.configuration
        ? "Enter packed thickness or a measured packed stack."
        : "Enter product thickness or a measured stack.",
    );
}

// Only the selected design carries this job-specific input snapshot. Keep
// measurements at their original precision and derive the footprint on read.
export const packingSchema = z
  .strictObject({
    ...productFields,
    columns: z.number().int().min(1).max(4),
    rows: z.number().int().min(1).max(4),
    turned: z.boolean(),
  })
  .superRefine((p, ctx) => {
    checkProduct(p, ctx);
    if (p.columns * p.rows > 4)
      ctx.addIssue({ code: "custom", message: "Invalid stack arrangement." });
  });
export type PackingSnapshot = z.infer<typeof packingSchema>;
export function fitsPacking(d: {
  packing?: PackingSnapshot;
  length: number;
  width: number;
  height: number;
  pieces: number;
}) {
  const p = d.packing;
  if (!p) return true;
  const { length, width, thickness, extraHeight } = packedProduct(p);
  return (
    p.rows * p.columns <= d.pieces &&
    (p.turned ? width : length) * p.columns <= d.length + 1e-8 &&
    (p.turned ? length : width) * p.rows <= d.width + 1e-8 &&
    Math.ceil(d.pieces / (p.rows * p.columns)) * thickness! + extraHeight <=
      d.height + 1e-8
  );
}
