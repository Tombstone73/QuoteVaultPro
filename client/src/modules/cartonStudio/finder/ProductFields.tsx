import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  bases,
  pieceMass,
  type Basis,
  type Product,
} from "@shared/cartonStudio/finder/product";
import { toInches } from "@shared/cartonStudio/finder/inputs";
import type { User } from "@shared/cartonStudio/shared";
import { api, scope } from "../api";
import type { FinderMemory } from "./Finder";

export type Source = {
  key?: { sku: string } | { id: string };
  basis?: Basis;
  mass?: string;
  sample?: string;
  x?: string;
  y?: string;
};
export function useProduct(user: User, form: FinderMemory) {
  const { source: s, unit, values: v } = form;
  const query = useQuery({
    queryKey: [...scope(user), "product-material", s.key],
    queryFn: () =>
      api<Product>("product-material?" + new URLSearchParams(s.key)),
    enabled: !!s.key,
    retry: false,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
  });
  const product = query.data;
  const thickness = product?.thicknessIn;
  const basis = s.basis ?? (product?.basis === "sheet" ? "lb/sheet" : "lb/ft²");
  const manual = !!s.basis;
  const amount = manual
    ? Number(s.mass)
    : product?.basis === "each"
      ? null
      : product?.lb;
  const derived = amount
    ? pieceMass(
        basis,
        amount,
        toInches(+v.length, unit),
        toInches(+v.width, unit),
        manual ? Number(s.x) : (product?.width ?? undefined),
        manual ? Number(s.y) : (product?.height ?? undefined),
        Number(s.sample),
      )
    : undefined;
  const origin = v.pieceWeight
    ? "Manual override"
    : derived
      ? manual
        ? "Manual " + basis
        : "Inventory " + product!.weightLabel
      : "Unknown";
  return {
    product,
    derived,
    manual,
    basis,
    thickness,
    origin,
    pending: query.isFetching,
    error: query.error,
    invalid: manual && !derived && !v.pieceWeight,
    label: thickness
      ? String(+(thickness * (unit === "in" ? 1 : 25.4)).toPrecision(14))
      : "",
  };
}

export function ProductFields({
  form,
  state,
  select,
}: {
  form: FinderMemory;
  state: ReturnType<typeof useProduct>;
  select: (s: Source, reset?: boolean) => void;
}) {
  const { source: s, values: v } = form;
  const [sku, setSku] = useState("");
  const { product: p, derived, origin } = state;
  const pick = () => {
    if (sku.trim()) select({ key: { sku: sku.trim() } }, true);
  };
  const field = (k: "x" | "y" | "mass" | "sample", title: string) => (
    <label>
      {title}
      <input
        type="number"
        step="any"
        value={s[k] ?? ""}
        onChange={(e) => select({ ...s, [k]: e.target.value })}
      />
    </label>
  );
  return (
    <>
      <div className="fit-sku">
        <input
          aria-label="Product SKU"
          placeholder="Product SKU · optional"
          maxLength={100}
          value={sku}
          onChange={(e) => setSku(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              pick();
            }
          }}
        />
        <button
          type="button"
          className="ui-btn"
          disabled={!sku.trim() || state.pending}
          onClick={pick}
        >
          Use inventory
        </button>
      </div>
      {s.key && (
        <div className="fit-material">
          {p ? (
            <>
              <strong>
                {p.name} · {p.sku}
              </strong>
              <small>
                Inventory · {p.thicknessLabel} · {p.weightLabel}{" "}
                {p.basis === "sheet" && p.width && p.height
                  ? "on " + p.width + " × " + p.height + " in"
                  : ""}
              </small>
              {p.basis === "each" && (
                <small>
                  Confirm one inventory unit equals one finished piece before
                  using its weight.
                </small>
              )}
              {p.basis === "each" && p.lb && (
                <button
                  className="ui-btn"
                  type="button"
                  onClick={() =>
                    select({ ...s, basis: "lb/piece", mass: String(p.lb) })
                  }
                >
                  Use each as finished piece
                </button>
              )}
            </>
          ) : state.pending ? (
            "Loading product…"
          ) : (
            "Material unavailable. Check the SKU or use manual measurements."
          )}
          <button
            type="button"
            className="ui-btn"
            onClick={() => {
              setSku("");
              select({}, true);
            }}
          >
            Clear product
          </button>
        </div>
      )}
      <small>
        Thickness ·{" "}
        {v.measured
          ? "Measured stack"
          : v.thickness
            ? "Manual"
            : state.thickness
              ? "Inventory"
              : "Unknown"}{" "}
        · Weight · {origin}{" "}
        {derived && !v.pieceWeight
          ? "→ " + Number(derived.toPrecision(6)) + " lb/pc"
          : ""}
      </small>
      <details>
        <summary>Product weight &amp; sample</summary>
        <label>
          Product weight basis
          <select
            value={s.basis ?? ""}
            onChange={(e) =>
              select({
                key: s.key,
                basis: (e.target.value || undefined) as Basis | undefined,
              })
            }
          >
            <option value="">Inventory or direct entry</option>
            {bases.map((b) => (
              <option key={b}>{b}</option>
            ))}
          </select>
        </label>
        {s.basis && field("mass", s.basis)}
        {s.basis === "lb/sample" && field("sample", "Pieces weighed")}
        {s.basis === "lb/sheet" && (
          <div className="bf-pair">
            {field("x", "Product sheet X (in)")}
            {field("y", "Product sheet Y (in)")}
          </div>
        )}
        <small>
          Direct piece weight overrides this calculation. Area estimates assume
          uniform stock. Weigh samples after printing and finishing.
        </small>
      </details>
    </>
  );
}
