import { useState } from "react";
import { Button } from "@/components/ui/button";
import {
  applyMaterial,
  type Material,
  display,
  type Design,
  type Unit,
} from "@shared/cartonStudio/shared";
import type { CartonOrder } from "./orderData";
import { suggestSize } from "./suggestSize";

export function LineSuggestion({
  order,
  materials,
  design,
  unit,
  onChange,
}: {
  order: CartonOrder;
  materials: Material[];
  design: Design;
  unit: Unit;
  onChange: (design: Design) => void;
}) {
  const [lineId, setId] = useState("");
  const [stack, setStack] = useState("");
  const [extra, setExtra] = useState("");
  const [pack, setPack] = useState("");
  const line = order.lines.find((item) => item.id === lineId);
  if (!order.lines.length) return null;
  const sized =
    line && line.width && line.width > 0 && line.height && line.height > 0;
  const result = line && suggestSize(line, unit, stack, extra, pack);
  return (
    <>
      <label>
        Use saved order line
        <select
          value={lineId}
          onChange={(e) => {
            setId(e.target.value);
            setStack("");
            setPack("");
            setExtra("");
          }}
        >
          <option value="">Choose a line…</option>
          {order.lines.map((row, i) => (
            <option key={row.id} value={row.id}>
              {i + 1}. {row.description} · {row.quantity} pcs
            </option>
          ))}
        </select>
      </label>
      {line && (
        <div className="grid min-w-0 gap-2 rounded-md border border-border p-2">
          <strong className="text-xs">
            {line.quantity} pieces
            {sized
              ? " · " +
                display(line.width!, unit) +
                " × " +
                display(line.height!, unit) +
                " " +
                unit
              : " · No finished size"}
          </strong>
          {design.packing && (
            <p>
              Applying this line’s size or quantity clears the current product
              measurements and packing permission. Use Find a Box to configure
              another fold.
            </p>
          )}
          {line.materialId && (
            <>
              <span>Order material · {line.materialName}</span>
              {materials.some(
                (m) => m.active && m.inventoryId === line.materialId,
              ) ? (
                materials
                  .filter((m) => m.active && m.inventoryId === line.materialId)
                  .map((m) => (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      key={m.id}
                      onClick={() => onChange(applyMaterial(design, m))}
                    >
                      Apply board · {m.name}
                    </Button>
                  ))
              ) : (
                <span>
                  No linked board profile. Choose a packaging board separately.
                </span>
              )}
            </>
          )}
          {sized ? (
            <>
              <label>
                Pieces per carton
                <input
                  value={pack}
                  min={1}
                  step={1}
                  type="number"
                  onChange={(e) => setPack(e.target.value)}
                />
              </label>
              <label>
                Measured stack height ({unit})
                <input
                  value={stack}
                  min={0}
                  step="any"
                  type="number"
                  onChange={(e) => setStack(e.target.value)}
                />
              </label>
              <label>
                Total extra per dimension ({unit})
                <input
                  value={extra}
                  min={0}
                  step="any"
                  type="number"
                  onChange={(e) => setExtra(e.target.value)}
                />
              </label>
              {result ? (
                <p>
                  Inside size ·{" "}
                  {[result.length, result.width, result.height]
                    .map((v) => display(v, unit))
                    .join(" × ")}{" "}
                  {unit}
                </p>
              ) : (
                <p>
                  Enter a whole pack count, measured height and positive
                  clearance for all three dimensions. Maximum inside size is{" "}
                  {display(200, unit)} {unit} per axis.
                </p>
              )}
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={!result}
                onClick={() => {
                  if (result) {
                    onChange({ ...design, ...result, packing: undefined });
                    setId("");
                  }
                }}
              >
                Apply size and quantity
              </Button>
            </>
          ) : (
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={!Number.isInteger(line.quantity) || line.quantity < 1}
              onClick={() => {
                onChange({
                  ...design,
                  quantity: line.quantity,
                  packing: undefined,
                });
                setId("");
              }}
            >
              Apply quantity only
            </Button>
          )}
        </div>
      )}
    </>
  );
}
