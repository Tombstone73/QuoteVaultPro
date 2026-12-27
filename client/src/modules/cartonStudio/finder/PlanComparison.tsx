import { display, styleLabel, type Unit } from "@shared/cartonStudio/shared";
import {
  packingNames,
  packedProduct,
  type PackingMode,
} from "@shared/cartonStudio/packing";
import type { Result, Option } from "@shared/cartonStudio/finder/search";
import { CompareRates } from "./CompareRates";

const money = (n: number | null) =>
  n == null ? "Unknown" : "$" + n.toFixed(2);
const weight = (n: number | null) =>
  n == null ? "Unknown" : Number(n.toFixed(3)) + " lb";

function metrics(o: Option, unit: Unit) {
  const { shipping: s, cost, design: d } = o;
  const p = packedProduct(d.packing!);
  const size = (values: number[]) =>
    values.map((n) => Number(display(n, unit).toFixed(3))).join(" × ") +
    " " +
    unit;
  return {
    "Packed piece": size([p.length, p.width]),
    "Effective thickness":
      size([p.thickness!]) + (d.packing?.measured ? " · measured" : ""),
    "Weight / piece":
      d.packing?.pieceWeight != null
        ? Number(d.packing.pieceWeight.toFixed(5)) + " lb"
        : "Unknown",
    Carton: d.style.startsWith("CJ") ? d.style : styleLabel(d.style),
    Cartons:
      o.last === o.pack.pieces
        ? o.cartons + " × " + o.pack.pieces + " pcs"
        : o.cartons +
          " total · " +
          (o.cartons - 1) +
          " × " +
          o.pack.pieces +
          " + " +
          o.last +
          " pcs",
    "Est. outside": size(s.outside),
    "Packed weight":
      weight(o.heaviest) +
      (o.last !== o.pack.pieces ? " · last " + weight(o.lastWeight) : ""),
    ...(s.mode === "UPS"
      ? {
          "DIM / carton": weight(s.full.dim),
          "Billable / order": weight(s.billable),
          "UPS exposure":
            s.over +
            " over max · " +
            s.large +
            " large · " +
            s.handling +
            " handling",
          Triggers:
            Array.from(new Set([...s.full.reasons, ...s.last.reasons])).join(
              " · ",
            ) || (s.billable == null ? "Weight unverified" : "None estimated"),
        }
      : {}),
    "Board / order": o.sheets + " sheets · " + money(cost.board),
    "Score / prep": money(cost.prep),
    "Packaging incl. prep": money(cost.total),
  };
}
export function PlanComparison({
  selected,
  flat,
  packing,
  unit,
  showFlat,
  choose,
  readOnly,
}: {
  selected: Result;
  flat: Result;
  packing: PackingMode;
  unit: Unit;
  showFlat: boolean;
  choose: (flat: boolean) => void;
  readOnly: boolean;
}) {
  const a = flat.primary[0]?.option,
    b = selected.primary[0]?.option;
  const left: Record<string, string> = a ? metrics(a, unit) : {};
  const right: Record<string, string> = b ? metrics(b, unit) : {};
  const keys = Object.keys(a ? left : right);
  const label = packingNames[packing];
  return (
    <section className="bf-compare">
      <h3>Packing comparison</h3>
      <p>
        Best sampled plan per configuration · same finished piece and weight.
        The flat plan uses original thickness.
      </p>
      <table>
        <thead>
          <tr>
            <th>Order</th>
            <th>Ship flat</th>
            <th>{label}</th>
          </tr>
        </thead>
        <tbody>
          {(!a || !b) && (
            <tr>
              <th>Fit</th>
              <td>{a ? "Geometric fit" : "No sampled fit"}</td>
              <td>{b ? "Geometric fit" : "No sampled fit"}</td>
            </tr>
          )}
          {keys.map((k) => (
            <tr key={k}>
              <th scope="row">{k}</th>
              <td>{left[k] ?? "—"}</td>
              <td>{right[k] ?? "—"}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p>
        Shipping is excluded until rated. Enter scoring and folding costs per
        finished piece under Costs &amp; packed weight.
      </p>
      {!readOnly && a && b && <CompareRates options={[a, b]} />}
      <div className="ui-segment">
        <button
          type="button"
          aria-pressed={showFlat}
          onClick={() => choose(true)}
        >
          Flat plans
        </button>
        <button
          type="button"
          aria-pressed={!showFlat}
          onClick={() => choose(false)}
        >
          {packing === "custom" ? "Custom plans" : "Folded plans"}
        </button>
      </div>
    </section>
  );
}
