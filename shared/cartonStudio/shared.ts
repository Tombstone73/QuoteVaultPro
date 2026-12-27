import { z } from "zod";
import { packingSchema, fitsPacking } from "./packing";
import { shippingSettings } from "./policy";
import {
  titanSample,
  referenceWithDust,
  referenceWithoutDust,
} from "./reference";
export const slottedStyles = {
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
export const jointStyles = {
  "CJ-D": { name: "With dust flaps", caption: "Wraparound corner protection" },
  "CJ-N": {
    name: "Without dust flaps",
    caption: "Open corners and end returns",
  },
} as const;
export const trayStyles = {
  "0300": { name: "Base and lid", caption: "Two-piece telescoping tray" },
} as const;
export const folderStyles = {
  "0400": {
    name: "Book wrap",
    caption: "Continuous wrap with a full underlap for books and binders",
    family: "Wraparound Folders",
  },
  "0401": {
    name: "One-piece folder",
    caption: "Short end returns and meeting covers for flat prints",
    family: "Wraparound Folders",
  },
  "0402": {
    name: "Full inner folder",
    caption: "Two layers of meeting flaps protect the top of a print stack",
    family: "Wraparound Folders",
  },
  "0403": {
    name: "Air-cell book wrap",
    caption: "Hollow end buffers protect book spines and corners",
    family: "Wraparound Folders",
  },
  "0407": {
    name: "Double-cover wrap",
    caption: "Overlapping full covers for mounted graphics",
    family: "Wraparound Folders",
  },
  "0409": {
    name: "Five-panel folder",
    caption: "Full side overlap and slotted ends for rails and narrow signs",
    family: "Wraparound Folders",
  },
  "0426": {
    name: "Front rollover mailer",
    caption: "Three floor locks and a tuck lid for literature kits",
    family: "1 Piece Rollover",
  },
  "0427": {
    name: "Roll-end locking mailer",
    caption: "Twin rollover walls and locking ears for sample kits",
    family: "Locking Tab Mailers",
  },
} as const;
export type FolderStyle = keyof typeof folderStyles;
export const isFolder = (code: string): code is FolderStyle =>
  Object.hasOwn(folderStyles, code);
export const folderCodes = Object.keys(folderStyles) as FolderStyle[];
export const styles = {
  ...slottedStyles,
  ...jointStyles,
  ...trayStyles,
  ...folderStyles,
};
export type JointStyle = keyof typeof jointStyles;
export const isJoint = (style: Style): style is JointStyle =>
  style === "CJ-D" || style === "CJ-N";
export const styleLabel = (style: Style) =>
  isJoint(style) ? "Center Joint · " + styles[style].name : "FEFCO " + style;
export const styleSchema = z.enum([
  "0201",
  "0202",
  "0203",
  "CJ-D",
  "CJ-N",
  "0300",
  ...folderCodes,
]);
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
// Effective score allowances already include folded layers. Never add generic caliper again.
const profileSchema = z.strictObject({
  version: z.literal(1),
  baseLengthExtra: allowance,
  baseWidthExtra: allowance,
  endWallExtra: allowance,
  coverWallExtra: allowance,
  endReturn: distance,
  endInset: allowance,
  shoulderRise: allowance,
  shoulderRun: allowance,
  jointGap: allowance,
  dust: z.strictObject({ reach: distance, recess: allowance }).nullable(),
  calibration: z.enum(["Provisional", "Measured"]),
  notes,
});
export type JointProfile = z.infer<typeof profileSchema>;
function matchesStyle(style: JointStyle, p: JointProfile) {
  return style === "CJ-D"
    ? !!p.dust && p.shoulderRise > 0 && p.shoulderRun > 0 && p.endInset > 0
    : p.dust === null && p.shoulderRise === 0 && p.shoulderRun === 0;
}
const profiles = z.strictObject({
  "CJ-D": profileSchema
    .refine(
      (p) =>
        matchesStyle("CJ-D", p) &&
        !!p.dust &&
        p.dust.recess > 0 &&
        p.dust.reach > p.shoulderRise,
      "Check dust relief and reach",
    )
    .optional(),
  "CJ-N": profileSchema
    .refine((p) => matchesStyle("CJ-N", p), "Remove dust wings and shoulders")
    .optional(),
});
export function jointProfile(
  style: JointStyle,
  board: Pick<Material, "jointProfiles"> & Partial<Pick<Material, "caliper">>,
  actualCaliper = board.caliper,
): JointProfile {
  const profile: JointProfile = board.jointProfiles?.[style] ?? {
    ...(style === "CJ-D" ? referenceWithDust : referenceWithoutDust),
    version: 1,
    calibration: "Provisional",
    notes: "",
  };
  return actualCaliper === board.caliper
    ? profile
    : { ...profile, calibration: "Provisional" };
}
const trayProfileSchema = z.strictObject({
  baseSpanExtra: allowance,
  lidSpanIncrease: distance.max(10),
  baseWallExtra: allowance,
  lidWallExtra: allowance,
  tabSetback: distance.max(10),
  tabTaper: allowance,
  cornerRadius: distance.max(10),
});
export type TrayProfile = z.infer<typeof trayProfileSchema>;
export const trayProfile = (material: Material): TrayProfile => ({
  ...(material.tray0300 ?? titanSample),
});
// Folders use a one-bend score allowance plus explicit extra board layers.
const folderStock = z.strictObject({
  bend: allowance,
  rise: allowance,
  relief: distance.max(5),
  play: distance.max(1),
});
const folderSchema = folderStock.extend({
  returnDepth: distance.optional(),
  cell: distance.optional(),
  lockWidth: distance.optional(),
  seam: allowance.optional(),
});
export type FolderProfile = z.infer<typeof folderSchema>;
export function folderProfile(
  board: Pick<Material, "caliper" | "panel" | "slot" | "body" | "folderStock">,
): FolderProfile {
  return {
    ...(board.folderStock ?? {
      bend: board.panel,
      rise: rounded(board.body / 2),
      relief: board.slot,
      play: rounded(Math.max(board.caliper * 0.15, 0.01)),
    }),
  };
}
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
  assembly: z
    .strictObject(
      Object.fromEntries(
        styleSchema.options.map((k) => [
          k,
          z.number().nonnegative().max(1000000).optional(),
        ]),
      ) as Record<Style, z.ZodOptional<z.ZodNumber>>,
    )
    .optional(),
  notes,
  active: z.boolean(),
  jointProfiles: profiles.optional(),
  tray0300: trayProfileSchema.optional(),
  folderStock: folderStock.optional(),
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
  shipping: shippingSettings.optional(),
  unit: z.enum(["in", "mm"]),
  machine: machineSchema,
});
export type Settings = z.infer<typeof settingsSchema>;
export const defaults: Settings = {
  unit: "in",
  machine: { name: "Kongsberg XL24", margin: 0.125, tolerance: 0.001 },
};
const traySchema = z.strictObject({
  lidHeight: distance.nullable(),
  profile: trayProfileSchema,
  gap: distance.max(10),
  planning: z.enum(["Auto", "Mixed", "Separate", "Base", "Lid"]),
});
export const strategies = [
  "Balanced",
  "Maximum yield",
  "Preserve remnant",
  "Minimum cutting time",
] as const;
const optimizeSchema = z.strictObject({
  strategy: z.enum(strategies),
  deep: z.boolean(),
});
export type Optimization = z.infer<typeof optimizeSchema>;
export const designSchema = z
  .strictObject({
    name,
    description: notes,
    customer: text,
    job: text,
    tags: z.array(name).max(50),
    notes,
    stage: z.enum(["Draft", "Prototype"]),
    tested: z.boolean(),
    approved: z.boolean(),
    style: styleSchema,
    centerJoint: profileSchema.optional(),
    tray: traySchema.optional(),
    folder: folderSchema.optional(),
    material: materialSchema,
    machine: machineSchema,
    length: distance,
    width: distance,
    height: distance,
    tab: distance.optional(),
    ...stock,
    slot: stock.slot.optional(),
    panel: allowance.optional(),
    body: allowance.optional(),
    flap: distance.nullable().optional(),
    margin: allowance,
    orientation: z.enum(["X", "Y", "Auto"]),
    quantity: count,
    pieces: count,
    commonLine: z.boolean(),
    clearance: distance.max(10).optional(),
    packing: packingSchema.optional(),
    optimization: optimizeSchema.optional(),
    preserveRemnant: z.boolean().optional(),
  })
  .refine((d) => {
    if (
      d.clearance !== undefined &&
      (d.tray || d.commonLine || d.clearance < d.machine.tolerance)
    )
      return false;
    const slotted = [d.tab, d.flap, d.panel, d.body, d.slot];
    if (isFolder(d.style)) {
      const p = d.folder;
      return (
        !!p &&
        !d.tray &&
        !d.centerJoint &&
        slotted.every((v) => v === undefined) &&
        (p.cell === undefined || d.style === "0403") &&
        (p.lockWidth === undefined ||
          d.style === "0426" ||
          d.style === "0427") &&
        (p.returnDepth === undefined ||
          ["0400", "0401", "0407"].includes(d.style)) &&
        (p.seam === undefined || ["0401", "0402", "0403"].includes(d.style))
      );
    }
    if (d.folder) return false;
    if (d.style === "0300")
      return (
        !!d.tray &&
        !d.commonLine &&
        !d.centerJoint &&
        slotted.every((v) => v === undefined)
      );
    if (d.tray) return false;
    return isJoint(d.style)
      ? d.centerJoint !== undefined &&
          matchesStyle(d.style, d.centerJoint) &&
          (d.caliper === d.material.caliper ||
            d.centerJoint.calibration === "Provisional") &&
          slotted.every((v) => v === undefined)
      : d.centerJoint === undefined && slotted.every((v) => v !== undefined);
  }, "Use only the settings for the selected carton family.")
  .refine(
    (d) => !d.approved || fitsPacking(d),
    "The saved product arrangement no longer fits this carton.",
  );
export type Design = z.infer<typeof designSchema>;
function stockValues(material: Material, style: Style) {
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
    ...(isFolder(style)
      ? { folder: folderProfile(material) }
      : style === "0300"
        ? {}
        : isJoint(style)
          ? { centerJoint: jointProfile(style, material) }
          : { panel, body, slot }),
    sheetWidth,
    sheetHeight,
    cost,
    orientation,
  };
}
export function applyMaterial(d: Design, material: Material): Design {
  return {
    ...d,
    ...stockValues(material, d.style),
    ...(d.tray ? { tray: { ...d.tray, profile: trayProfile(material) } } : {}),
    approved: false,
    tested: false,
  };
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
    ...(isFolder(style)
      ? style === "0409"
        ? { length: 36, width: 4, height: 2 }
        : { length: 12, width: 9, height: 2 }
      : style === "0300"
        ? {
            length: 24,
            width: 18,
            height: 3,
            tray: {
              lidHeight: null,
              profile: trayProfile(material),
              gap: 0.125,
              planning: "Auto" as const,
            },
          }
        : isJoint(style)
          ? style === "CJ-D"
            ? { length: 20, width: 18.5, height: 1 }
            : { length: 8.5, width: 6.25, height: 2.25 }
          : { length: 36.25, width: 8.25, height: 8.5, tab: 1.25, flap: null }),
    ...stockValues(material, style),
    machine: settings.machine,
    margin: settings.machine.margin,
    quantity: style === "0300" || isJoint(style) || isFolder(style) ? 1 : 9100,
    pieces: style === "0300" || isJoint(style) || isFolder(style) ? 1 : 100,
    commonLine: style !== "0300",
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
export function structural(d: Design) {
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
    d.clearance,
    d.optimization?.strategy,
    d.optimization?.deep,
    d.folder && (folderSchema.safeParse(d.folder).data ?? d.folder),
    d.tray && (traySchema.safeParse(d.tray).data ?? d.tray),
    d.centerJoint && {
      ...(profileSchema.safeParse(d.centerJoint).data ?? d.centerJoint),
      notes: undefined,
    },
  ];
}
export const sameStructure = (a: Design, b: Design) =>
  JSON.stringify(structural(a)) === JSON.stringify(structural(b));
export type Operation = "Cut" | "Crease";
export type Line = [Operation, number, number, number, number];
export type Cubic = [
  Operation,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
];
export type Page = {
  width: number;
  height: number;
  lines: Line[];
  cubics?: Cubic[];
};
export type TrayPart = Page & {
  spanX: number;
  spanY: number;
  wall: number;
  area: number;
};
export type TrayPlan = {
  type: "Mixed" | "Separate" | "Base" | "Lid";
  basesPerSheet: number;
  lidsPerSheet: number;
  baseSheets: number;
  lidSheets: number;
  mixedSheets: number;
  lidRotated: boolean;
  sets: number;
  stockArea: number;
  netArea: number;
};
export const modes = ["blank", "sheet", "base", "lid", "lidSheet"] as const;
export type PageMode = (typeof modes)[number];
export function pageFor(s: Snapshot, mode: PageMode) {
  return mode === "base" || mode === "lid" ? s.components?.[mode] : s[mode];
}
export type SlottedStructure = {
  flap: number;
  long: number;
  short: number;
  body: number;
};
export type JointStructure = {
  baseLength: number;
  baseWidth: number;
  endWall: number;
  coverWall: number;
  closureDepth: number;
  endReturn: number;
  dustReach: number;
};
export type FolderStructure = {
  floorX: number;
  floorY: number;
  wall: number;
  outerWall: number;
  cover: number;
  endReturn: number;
  cell: number;
  bridge: number;
  lockWidth: number;
  lockDepth: number;
  slotDepth: number;
  locks: number;
  dust: number;
  tuck: number;
  netArea: number;
};
export type Snapshot = {
  schemaVersion: 1;
  category:
    | "Standard Boxes"
    | "Center Joint"
    | "Trays"
    | (typeof folderStyles)[FolderStyle]["family"];
  components?: { base: TrayPart; lid: TrayPart };
  plan?: TrayPlan;
  lidSheet?: Page;
  fefco?: keyof typeof slottedStyles | "0300" | FolderStyle;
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
    mixedAxes?: boolean;
  };
  structure:
    | SlottedStructure
    | JointStructure
    | FolderStructure
    | { baseWall: number; lidWall: number };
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
