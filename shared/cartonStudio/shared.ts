import { z } from "zod";
export const styles = {
  "0201": {
    name: "Regular Slotted Container",
    ratio: 0.5,
    caption: "Meets at center",
  },
  "0202": {
    name: "Overlap Slotted Container",
    ratio: 0.75,
    caption: "Partial overlap",
  },
  "0203": {
    name: "Full Overlap Slotted Container",
    ratio: 1,
    caption: "Full-width flap",
  },
} as const;
export type Style = keyof typeof styles;
export type Unit = "in" | "mm";
export const rounded = (value: number) => Number(value.toFixed(9));
export const display = (value: number, unit: Unit) =>
  rounded(unit === "mm" ? value * 25.4 : value);
export const inches = (value: number, unit: Unit) =>
  rounded(unit === "mm" ? value / 25.4 : value);

const name = z.string().trim().min(1).max(160);
const text = z.string().max(300);
const notes = z.string().max(8000);
const distance = z.number().min(0.00001).max(200);
const allowance = z.number().min(0).max(10);
const cost = z.number().min(0).max(100000);
const count = z.number().int().min(1).max(100000000);
const stock = {
  caliper: distance.max(5),
  panel: allowance,
  body: allowance,
  slot: distance.max(10),
  sheetWidth: distance,
  sheetHeight: distance,
  cost,
};
export const materialSchema = z.strictObject({
  id: z.string().uuid(),
  name,
  manufacturer: text,
  supplier: text,
  sku: text,
  flute: name,
  ...stock,
  orientation: z.enum(["X", "Y"]),
  weight: z.number().positive().max(10000).nullable(),
  notes,
  active: z.boolean(),
  inventoryId: z.string().min(1).max(160).nullable().optional(),
  costWarning: z.string().max(500).optional(),
  calibration: z.enum(["Provisional", "Prototype", "Verified"]),
});
export type Material = z.infer<typeof materialSchema>;
const machineSchema = z.strictObject({
  name,
  margin: allowance,
  tolerance: distance.max(1),
});
export type Machine = z.infer<typeof machineSchema>;
export const settingsSchema = z.strictObject({
  unit: z.enum(["in", "mm"]),
  machine: machineSchema,
});
export type Settings = z.infer<typeof settingsSchema>;
export const defaults: Settings = {
  unit: "in",
  machine: { name: "Kongsberg XL24", margin: 0.125, tolerance: 0.001 },
};
export const designSchema = z.strictObject({
  name,
  description: notes,
  customer: text,
  job: text,
  tags: z.array(name).max(50),
  notes,
  stage: z.enum(["Draft", "Prototype"]),
  tested: z.boolean(),
  approved: z.boolean(),
  style: z.enum(["0201", "0202", "0203"]),
  material: materialSchema,
  machine: machineSchema,
  length: distance,
  width: distance,
  height: distance,
  tab: distance,
  ...stock,
  flap: distance.nullable(),
  margin: allowance,
  orientation: z.enum(["X", "Y", "Auto"]),
  quantity: count,
  pieces: count,
  commonLine: z.boolean(),
  preserveRemnant: z.boolean().optional(),
});
export type Design = z.infer<typeof designSchema>;
function stockValues(material: Material) {
  const {
    caliper,
    panel,
    body,
    slot,
    sheetWidth,
    sheetHeight,
    cost,
    orientation,
  } = material;
  return {
    material,
    caliper,
    panel,
    body,
    slot,
    sheetWidth,
    sheetHeight,
    cost,
    orientation,
  };
}
export function applyMaterial(d: Design, material: Material): Design {
  return { ...d, ...stockValues(material), approved: false, tested: false };
}
export function newDesign(
  style: Style,
  material: Material,
  settings: Settings,
): Design {
  return {
    style,
    name: "Untitled carton",
    description: "",
    customer: "",
    job: "",
    tags: [],
    notes: "",
    stage: "Draft",
    tested: false,
    approved: false,
    length: 36.25,
    width: 8.25,
    height: 8.5,
    tab: 1.25,
    ...stockValues(material),
    machine: settings.machine,
    margin: settings.machine.margin,
    quantity: 9100,
    pieces: 100,
    commonLine: true,
    flap: null,
  };
}
export function initialMaterials(): Material[] {
  const rows: [string, string, number, number, number][] = [
    ["Kemi/Milk White B-flute", "B", 0.112, 0.125, 0.25],
    ["C flute", "C", 0.15625, 0.15625, 0.3125],
    ["E flute", "E", 0.0625, 0.0625, 0.125],
    ["BC double wall", "BC", 0.275, 0.275, 0.55],
  ];
  return rows.map(([name, flute, caliper, panel, body]) => ({
    id: crypto.randomUUID(),
    name,
    flute,
    caliper,
    panel,
    body,
    slot: panel,
    manufacturer: "",
    supplier: "",
    sku: "",
    orientation: "Y",
    weight: null,
    sheetWidth: 96,
    sheetHeight: 48,
    cost: 5,
    active: true,
    notes:
      flute === "B"
        ? "Titan Graphics prototype values for this stock only."
        : "Trial settings. Verify before production.",
    calibration: flute === "B" ? "Prototype" : "Provisional",
  }));
}
// Compare snapshots in schema order, independent of PostgreSQL JSONB key order.
function structural(d: Design) {
  const {
    style,
    material,
    machine,
    length,
    width,
    height,
    tab,
    caliper,
    panel,
    body,
    slot,
    flap,
    sheetWidth,
    sheetHeight,
    margin,
    orientation,
    commonLine,
  } = d;
  return [
    style,
    materialSchema.parse(material),
    machineSchema.parse(machine),
    length,
    width,
    height,
    tab,
    caliper,
    panel,
    body,
    slot,
    flap,
    sheetWidth,
    sheetHeight,
    margin,
    orientation,
    commonLine,
    d.preserveRemnant ?? false,
  ];
}
export const sameStructure = (a: Design, b: Design) =>
  JSON.stringify(structural(a)) === JSON.stringify(structural(b));
export type Operation = "Cut" | "Crease";
export type Line = [Operation, number, number, number, number];
export type Page = { width: number; height: number; lines: Line[] };
export type Snapshot = {
  schemaVersion: 1;
  category: "Standard Boxes";
  fefco: Style;
  units: "in";
  engineVersion: string;
  design: Design;
  blank: Page;
  sheet: Page | null;
  metrics: {
    yield: number;
    utilization: number;
    cartons: number;
    sheets: number;
    total: number;
    perCarton: number;
    rotated: boolean;
  };
  structure: { flap: number; long: number; short: number; body: number };
  warning: string;
};
export type Row = {
  id: string;
  number: string;
  revision: number;
  archived: boolean;
  favorite: boolean;
  createdAt: string;
  createdBy: string;
  modifiedAt: string;
  modifiedBy: string;
  thumbnail: string;
  design: Design;
  engineVersion: string;
};
export type Saved = Row & { snapshot: Snapshot };
export type User = {
  id: string;
  name: string;
  organization: string;
  orgId: string;
  role: "admin" | "operator" | "viewer";
};
