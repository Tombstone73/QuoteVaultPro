import { ArrowRight, Layers, Scale, Boxes } from "lucide-react";
import {
  display,
  styles,
  styleLabel,
  type Design,
  type Unit,
} from "@shared/cartonStudio/shared";
import { heading } from "@shared/cartonStudio/finder/inputs";
import type { Option, Result } from "@shared/cartonStudio/finder/search";
import { ShippingLine } from "../Shipping";
import { CompareRates } from "./CompareRates";
import { features } from "@shared/cartonStudio/shipping";
import { PackageArt } from "../PackageArt";
const usd = (n: number | null, digits = 2) =>
  n === null
    ? "Unknown"
    : "$" +
      n.toLocaleString("en-US", {
        minimumFractionDigits: digits,
        maximumFractionDigits: digits,
      });
const mins = (n: number) => (n / 60).toFixed(2) + " min";
const lb = (n: number | null) =>
  n === null ? "Unknown" : n.toFixed(3) + " lb";
const number = (n: number) => n.toLocaleString("en-US");
const inside = (d: Design, unit: Unit) =>
  [d.length, d.width, d.height]
    .map((n) => Number(display(n, unit).toFixed(4)))
    .join(" × ") +
  " " +
  unit;
type Props = { unit: Unit; open: (o: Option) => void; readOnly: boolean };
function Card({
  o,
  labels,
  unit,
  open,
  readOnly,
}: { o: Option; labels: string[] } & Props) {
  const { design: d, pack: p, cost: c, tooling: t, plan } = o;
  const stacks = p.columns * p.rows;
  const count = p.pieces % stacks;
  const explanation = plan
    ? "Includes both parts of every set. " +
      (plan.type === "Mixed"
        ? "Base and lid share the same sheet."
        : "Base and lid run on separate sheets.")
    : styles[d.style].caption + ".";
  return (
    <article className="bf-card">
      {labels.length > 0 && (
        <div className="bf-badges">
          {labels.map((l) => (
            <strong key={l}>{l}</strong>
          ))}
        </div>
      )}
      <div className="bf-title">
        <PackageArt kind={d.style} />
        <div>
          <small>
            {d.style.startsWith("CJ") ? "Center Joint" : styleLabel(d.style)}
          </small>
          <h3>{styles[d.style].name}</h3>
          <p>{inside(d, unit)} inside</p>
        </div>
      </div>
      <div className="bf-counts">
        <span>
          Pieces / carton<b>{number(p.pieces)}</b>
        </span>
        <span>
          Cartons<b>{number(o.cartons)}</b>
        </span>
        <span>
          Sheets<b>{number(o.sheets)}</b>
        </span>
        <span>
          {c.total != null ? "Estimated total" : "Board only"}
          <b>{usd(c.total ?? c.board)}</b>
        </span>
      </div>
      <p className="bf-note">
        {labels.includes("Recommended")
          ? c.total == null
            ? "Balances sheet use, handling and shipping exposure. "
            : "Balances packaging cost, handling and shipping exposure. "
          : ""}
        {explanation} {p.turned ? "Product turned 90°. " : ""}
        {o.last < p.pieces
          ? "Final carton holds " + number(o.last) + " pieces."
          : ""}
      </p>
      <div className="bf-facts">
        <span>
          <Layers /> {o.utilization.toFixed(1)}% utilization
        </span>
        <span>
          <Scale /> Packed weight · {lb(o.heaviest)}
        </span>
        <span>
          <Boxes /> {stacks} {stacks === 1 ? "stack" : "stacks"} ×{" "}
          {count ? "up to " : ""}
          {number(p.perStack)} pcs
        </span>
      </div>
      <ShippingLine s={o.shipping} unit={unit} />
      <small>
        {features[d.style].closures.join(" / ")} ·{" "}
        {features[d.style].corners
          ? "Reinforced corners"
          : "No rated corner protection"}{" "}
        · Weight{" "}
        {o.heaviest == null ? "unverified" : "calculated, scale check pending"}{" "}
        · Untested · Unapproved
      </small>
      <div className="bf-action">
        <details>
          <summary>Cost &amp; packing details</summary>
          <dl>
            {[
              [
                "Product layout",
                p.columns +
                  " × " +
                  p.rows +
                  (stacks === 1 ? " stack" : " stacks"),
              ],
              [
                "Pieces per full pack",
                count
                  ? count +
                    " × " +
                    p.perStack +
                    " + " +
                    (stacks - count) +
                    " × " +
                    (p.perStack - 1)
                  : stacks + " × " + p.perStack,
              ],
              [
                "Tallest stack",
                Number(display(p.height, unit).toFixed(4)) + " " + unit,
              ],
              ["Final carton", number(o.last) + " pcs"],
              ["Product load · heaviest", lb(o.productLoad)],
              ["Board tare / carton", lb(o.tare)],
              ["Final packed weight", lb(o.lastWeight)],
              ["Purchased stock", (o.stockArea / 144).toFixed(2) + " ft²"],
              ["Board / carton", (o.area / 144).toFixed(2) + " ft²"],
              ...(plan
                ? [
                    ["Complete sets", number(plan.sets)],
                    [
                      "Base / lid / mixed sheets",
                      [plan.baseSheets, plan.lidSheets, plan.mixedSheets].join(
                        " / ",
                      ),
                    ],
                  ]
                : [["Sheet yield", o.up + " up"]]),
              ["Cut / crease", mins(t.cut) + " / " + mins(t.crease)],
              ["Machine incl. handling", mins(t.machine)],
              [
                d.material.assembly?.[d.style] === t.assembly / o.cartons
                  ? "Assembly · profile"
                  : "Assembly · estimate",
                mins(t.assembly),
              ],
              ["Board", usd(c.board)],
              ["Sheet price", usd(c.board == null ? null : d.cost)],
              ["Machine", usd(c.machine)],
              ["Labor", usd(c.labor)],
              ["Supplies", usd(c.supplies)],
              ...(d.packing?.configuration
                ? [["Score / prep", usd(c.prep)]]
                : []),
              ["Packaging total", usd(c.total)],
              ["Per finished piece", usd(c.perPiece, 4)],
            ].map(([name, value]) => (
              <div key={name}>
                <dt>{name}</dt>
                <dd>{value}</dd>
              </div>
            ))}
          </dl>
          {o.warning && <p>{o.warning}</p>}
        </details>
        <span className="bf-trial">Geometric fit · Trial fold required</span>
        {!readOnly && (
          <button className="ui-btn ui-primary" onClick={() => open(o)}>
            Open in designer <ArrowRight />
          </button>
        )}
      </div>
    </article>
  );
}
export function Recommendations({
  result: r,
  elapsed,
  comparing,
  ...props
}: Props & { result: Result; elapsed: number; comparing: boolean }) {
  return (
    <>
      <header className="bf-results-head">
        <div>
          <h2>
            {r.primary.length
              ? "Box recommendations"
              : "No feasible pack found"}
          </h2>
          <p>
            {r.measured ? "Measured stack" : "Nominal thickness"} · {r.checked}{" "}
            layouts screened · {r.refined} nesting passes ·{" "}
            {(elapsed / 1000).toFixed(2)} s
          </p>
        </div>
      </header>
      {r.warnings.map((w) => (
        <p key={w} className="bf-alert">
          {w}
        </p>
      ))}
      {!r.primary.length ? (
        <p className="bf-alert">
          No sampled layout meets all constraints. Check the stock, pack size
          and limits below. No input was reduced.
        </p>
      ) : (
        <>
          {!!r.missing.length && (
            <p className="bf-alert">
              Incomplete cost · Enter {r.missing.join(", ")} for a total.
              Packaging comparisons use sheet counts.
            </p>
          )}
          <div className="bf-list">
            {r.primary.map(({ option, labels }, i) => (
              <Card key={i} {...props} o={option} labels={labels} />
            ))}
          </div>
          {!props.readOnly && !comparing && (
            <CompareRates options={r.primary.map((p) => p.option)} />
          )}
          {r.others.length > 0 && (
            <details className="bf-more">
              <summary>More options ({r.others.length})</summary>
              <div className="bf-list">
                {r.others.map((option, i) => (
                  <Card key={i} {...props} o={option} labels={[]} />
                ))}
              </div>
            </details>
          )}
        </>
      )}
      {r.excluded.length > 0 && (
        <details className="bf-more" open={!r.primary.length}>
          <summary>Excluded designs ({r.excluded.length})</summary>
          {r.excluded.map((x) => (
            <div className="bf-exclusion" key={x.style}>
              <strong>{heading(x.style)}</strong>
              <span>{x.reason}</span>
            </div>
          ))}
        </details>
      )}
      <p className="bf-foot">
        Bounded search · UPS ranking considers parcel eligibility, order-wide
        surcharge counts and billable pounds. Cost awards cover packaging only.
        For packed weight, enter piece, profile sheet and supplies weights. Use
        0 lb for no supplies. Check compression, handling and protection on real
        stock.
      </p>
    </>
  );
}
