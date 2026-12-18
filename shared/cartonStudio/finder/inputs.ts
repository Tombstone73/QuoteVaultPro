import { closures, modes } from "../policy";
import { z } from "zod";
import {
  materialSchema,
  settingsSchema,
  styleSchema,
  styles,
  type Style,
  type Unit,
} from "../shared";

// Do not round a single layer to design precision before multiplying by a stack count.
export const toInches = (value: number, unit: Unit) =>
  unit === "mm" ? value / 25.4 : value;
export const codes = Object.keys(styles) as Style[];
// Planning assumptions in seconds per completed carton, including both tray parts.
export const trialSeconds: Record<Style, number> = {
  "0201": 35,
  "0202": 40,
  "0203": 45,
  "CJ-D": 45,
  "CJ-N": 30,
  "0300": 80,
  "0400": 30,
  "0401": 25,
  "0402": 30,
  "0403": 55,
  "0407": 30,
  "0409": 50,
  "0426": 55,
  "0427": 60,
};
const span = z.number().positive().max(200);
const count = z.number().int().positive().max(100000000);
const amount = z.number().nonnegative().max(1000000);
const mass = amount.positive();
export const requestSchema = z
  .strictObject({
    length: span,
    width: span,
    thickness: span.optional(),
    quantity: count,
    pack: count.optional(),
    measured: span.optional(),
    sample: count.optional(),
    pieceWeight: mass.optional(),
    board: materialSchema,
    settings: settingsSchema,
    sheetWidth: span,
    sheetHeight: span,
    sheetPrice: amount.max(100000).optional(),
    sheetWeight: mass.optional(),
    clearX: amount,
    clearY: amount,
    clearZ: amount,
    maxHeight: span.optional(),
    maxWeight: mass.optional(),
    preferredWeight: mass.optional(),
    preferredPack: count.optional(),
    mode: z.enum(modes).optional(),
    maxLength: span.optional(),
    maxWidth: span.optional(),
    maxCartonHeight: span.optional(),
    corners: z.boolean().optional(),
    enclosed: z.boolean().optional(),
    closures: z
      .array(z.enum(closures))
      .min(1, "Select a permitted closure.")
      .optional(),
    stacks: z.number().int().min(1).max(4),
    orientation: z.enum(["Either", "As entered", "Quarter turn"]),
    allowed: z.array(styleSchema).min(1, "Choose at least one construction."),
    labor: amount.optional(),
    machine: amount.optional(),
    supplies: amount.optional(),
    extraWeight: amount.optional(),
    seconds: z.record(styleSchema, amount),
  })
  .superRefine((v, ctx) => {
    const issue = (message: string) =>
      ctx.addIssue({ code: "custom", message });
    if (!v.board.active) issue("Select an active board.");
    if ((v.sample == null) !== (v.measured == null))
      issue("Enter both measured height and sample count.");
    else if (!v.measured && !v.thickness)
      issue("Enter product thickness or a measured stack.");
    if (v.maxWeight && (!v.pieceWeight || !(v.sheetWeight ?? v.board.weight)))
      issue(
        "A weight limit requires product weight and the weight of a profile sheet.",
      );
    if (v.maxWeight && v.extraWeight == null)
      issue("Enter supplies weight per carton, including zero if none.");
    if (v.allowed.some((code) => v.seconds[code] == null))
      issue("Enter assembly seconds for each selected style.");
    const { board: b, sheetWidth: w, sheetHeight: h } = v;
    if (
      b.inventoryId &&
      (Math.max(w, h) > Math.max(b.sheetWidth, b.sheetHeight) + 0.001 ||
        Math.min(w, h) > Math.min(b.sheetWidth, b.sheetHeight) + 0.001)
    )
      issue("Sheet exceeds the linked inventory size.");
    if (b.weight != null && v.sheetWeight != null && b.weight !== v.sheetWeight)
      issue("Use the board profile sheet weight.");
    if (b.inventoryId && v.sheetPrice != null && v.sheetPrice !== b.cost)
      issue("Linked stock uses its Inventory price.");
    if (Math.min(w, h) <= 2 * v.settings.machine.margin)
      issue("The machine margin consumes this sheet.");
  });
export type Request = z.infer<typeof requestSchema>;
export const heading = (code: Style) =>
  code.startsWith("CJ")
    ? "Center Joint · " + styles[code].name
    : "FEFCO " + code + " · " + styles[code].name;
