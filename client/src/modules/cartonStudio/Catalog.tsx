import { useState } from "react";
import { ArrowLeft, ArrowRight, ChevronRight, Undo2 } from "lucide-react";
import {
  slottedStyles,
  isJoint,
  jointStyles,
  styles,
  type Style,
} from "@shared/cartonStudio/shared";
import { PackageArt, type Illustration } from "./PackageArt";
import "./catalog.css";

type Item = { title: string; art: Illustration; style?: Style };
type Family = { name: string; items: Item[] };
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
  {
    name: "1 Piece Rollover",
    items: [
      { title: "Rollover sides", art: "roll" },
      { title: "Hinged rollover", art: "hinged" },
    ],
  },
  {
    name: "Locking Tab Mailers",
    items: [
      { title: "Side locking tabs", art: "tabs" },
      { title: "Front locking tab", art: "front" },
    ],
  },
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
      { title: "Single wing", art: "single" },
      { title: "Double wing", art: "double" },
    ],
  },
  {
    name: "Trays",
    items: [
      { title: "Open tray", art: "tray" },
      { title: "Base and lid", art: "lid" },
    ],
  },
];

type CatalogProps = { onSelect: (style: Style) => void; onResume?: () => void };
export default function Catalog({ onSelect, onResume }: CatalogProps) {
  const [family, setFamily] = useState<Family>();
  const previewOnly = family && !family.items.some((i) => i.style);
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
        <p>
          {!family
            ? "Choose a packaging category."
            : previewOnly
              ? "Illustration previews only. These styles are not available for cutting yet."
              : "Select a carton style to set dimensions and board material."}
        </p>
        <div className="cs-options">
          {!family
            ? families.map((f) => {
                const count = f.items.filter((item) => item.style).length;
                return (
                  <button key={f.name} onClick={() => setFamily(f)}>
                    <PackageArt kind={f.items[0].art} />
                    <span className="cs-caption">
                      <strong>{f.name}</strong>
                      {count ? (
                        <span className="cs-ready">{count} design styles</span>
                      ) : (
                        "Style previews"
                      )}
                      <ChevronRight size={18} />
                    </span>
                  </button>
                );
              })
            : family.items.map(({ title, art, style }) => (
                <button
                  key={title}
                  disabled={!style}
                  onClick={() => style && onSelect(style)}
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
                      "Illustration only"
                    )}
                  </span>
                </button>
              ))}
        </div>
        {family && !previewOnly && (
          <p>
            {family.name === "Center Joint"
              ? "Enter usable inside dimensions. Trial the folds on your stock before production."
              : "Based on Titan’s prototype rules. Verify the fit on your board before production."}
          </p>
        )}
      </div>
    </div>
  );
}
