import { lazy, Suspense, useState } from "react";
import { ArrowLeft, ArrowRight, ChevronRight, Pin, Undo2 } from "lucide-react";
import {
  slottedStyles, folderCodes, folderStyles,
  isJoint,
  jointStyles,
  styles,
  type Style,
} from "@shared/cartonStudio/shared";
import { PackageArt, type Illustration } from "./PackageArt";
import type { useQuickStyles } from "./useQuickStyles";
import "./catalog.css";

const EaselDesigner = lazy(() => import("./EaselDesigner"));
type Item = { easel?: "single" | "double"; title: string; art: Illustration; style?: Style };
type Family = { name: string; items: Item[] };
function folderFamily(name:(typeof folderStyles)[keyof typeof folderStyles]["family"]):Family{
 return {name,items:folderCodes.filter(code=>folderStyles[code].family===name).map(style=>({title:folderStyles[style].name,art:style,style}))};
}
const families: Family[] = [
  {
    name: "Standard Boxes",
    items: (Object.keys(slottedStyles) as Style[]).map((style) => ({
      title: styles[style].name,
      art: style,
      style,
    })),
  },
  {
    name: "Center Joint",
    items: (Object.keys(jointStyles) as Array<keyof typeof jointStyles>).map(
      (style) => ({ title: styles[style].name, art: style, style }),
    ),
  },
  folderFamily("Wraparound Folders"),
  folderFamily("1 Piece Rollover"),
  folderFamily("Locking Tab Mailers"),
  {
    name: "Inserts",
    items: [
      { title: "Cell divider", art: "grid" },
      { title: "Product cutout", art: "pocket" },
    ],
  },
  {
    name: "Easel Backs",
    items: [
      { title: "Single wing", art: "single", easel: "single" },
      { title: "Double wing", art: "double", easel: "double" },
    ],
  },
  {
    name: "Trays",
    items: [
      { title: "Base and lid", art: "0300", style: "0300" },
      { title: "Open tray", art: "tray" },
    ],
  },
];

type CatalogProps = {
  readOnly?: boolean;
  onSelect: (style: Style) => void;
  onResume?: () => void;
  quick: ReturnType<typeof useQuickStyles>;
};

const available = families.flatMap((group) =>
  group.items.flatMap((item) => item.style ? [item.style] : []),
);

function QuickStyles({ quick, onSelect }: Pick<CatalogProps, "quick" | "onSelect">) {
  const { pinned, recent, limit, togglePin, temporary } = quick;
  const shortcuts = Array.from(new Set([...pinned, ...recent, ...available]))
    .filter((style) => available.includes(style))
    .slice(0, limit);
  return (
    <section className="cs-shortcuts" aria-label="Quick styles">
      <h2>Quick styles</h2>
      <div className="cs-shortcut-grid">
        {shortcuts.map((style) => {
          const fixed = pinned.includes(style);
          const label = isJoint(style) ? "Center Joint" : "FEFCO " + style;
          const name = label + " · " + styles[style].name;
          const action = (fixed ? "Unpin " : "Pin ") + name;
          return (
            <div key={style} className="cs-shortcut">
              <button className="cs-start" aria-label={"Start new " + name}
                onClick={() => onSelect(style)}>
                <PackageArt kind={style} />
                <span>
                  <strong>{label}</strong>
                  {styles[style].name}
                </span>
              </button>
              <button className="cs-pin" title={action} aria-label={action}
                aria-pressed={fixed} onClick={() => togglePin(style)}>
                <Pin size={16} fill={fixed ? "currentColor" : "none"} />
              </button>
            </div>
          );
        })}
      </div>
      <p>{temporary
        ? "Browser storage unavailable. Pins and recent styles last for this session."
        : "Pinned first, then recently used on this browser. Each style starts a new design."}</p>
    </section>
  );
}

export default function Catalog({ onSelect, onResume, quick, readOnly }: CatalogProps) {
  const [family, setFamily] = useState<Family>();
  const [easel, setEasel] = useState<Item["easel"]>();
  if (easel) return (
    <Suspense fallback={<p role="status">Loading easel designer…</p>}>
      <EaselDesigner readOnly={readOnly} kind={easel} close={() => setEasel(undefined)} />
    </Suspense>
  );
  const previewOnly = family && !family.items.some((i) => i.style || i.easel);
  return (
    <div className="cs-catalog" key={family?.name}>
      <div className="cs-picker">
        <div className="cs-picker-actions">
          {family && (
            <button onClick={() => setFamily(undefined)}>
              <ArrowLeft size={16} />
              All categories
            </button>
          )}
          {onResume && (
            <button className="cs-return" onClick={onResume}>
              <Undo2 size={16} />
              Return to design
            </button>
          )}
        </div>
        <h1>{family ? family.name : "New design"}</h1>
        {!family ? (
          <>
            <QuickStyles quick={quick} onSelect={onSelect} />
            <h2>All categories</h2>
          </>
        ) : (
          <p>{previewOnly
            ? "Illustration previews only. These styles are not available for cutting yet."
            : "Select a style to set dimensions and board material."}</p>
        )}
        <div className="cs-options">
          {!family
            ? families.map((f) => {
                const count = f.items.filter((item) => item.style || item.easel).length;
                return (
                  <button key={f.name} onClick={() => setFamily(f)}>
                    <PackageArt kind={f.items[0].art} />
                    <span className="cs-caption">
                      <strong>{f.name}</strong>
                      {count ? (
                        <span className="cs-ready">
                          {count} design {count === 1 ? "style" : "styles"}
                        </span>
                      ) : (
                        "Style previews"
                      )}
                      <ChevronRight size={18} />
                    </span>
                  </button>
                );
              })
            : family.items.map(({ title, art, style, easel: variant }) => (
                <button
                  key={title}
                  disabled={!style && !variant}
                  onClick={() => variant ? setEasel(variant) : style && onSelect(style)}
                >
                  {style && (
                    <span className="cs-code">
                      {isJoint(style) ? "Center Joint" : "FEFCO " + style}
                    </span>
                  )}
                  <PackageArt kind={art} />
                  <span className="cs-caption">
                    <strong>{title}</strong>
                    {style ? (
                      <>
                        {styles[style].caption}
                        <ArrowRight size={18} />
                      </>
                    ) : (
                      variant ? "Adjust lean, glue and wing dimensions" : "Illustration only"
                    )}
                  </span>
                </button>
              ))}
        </div>
        {family && !previewOnly && (
          <p>
            {family.name === "Easel Backs" ? "Trial designs · Fold wings to 90° and check stability before use." : family.items.some(item=>item.style && item.style in folderStyles) ? "Provisional fold allowances. Trial fold on your chosen board before production." : family.name === "Center Joint"
              ? "Enter usable inside dimensions. Trial the folds on your stock before production."
              : "Based on Titan’s prototype rules. Verify the fit on your board before production."}
          </p>
        )}
      </div>
    </div>
  );
}
