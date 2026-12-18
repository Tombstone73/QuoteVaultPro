import { inches, rounded, type Unit } from "@shared/cartonStudio/shared";
import type { CartonOrder } from "./orderData";

type OrderLine = CartonOrder["lines"][number];

// The finished print is flat. Only measured stack height determines the third axis.
// The operator specifies total clearance per inside dimension, not per side.
export function suggestSize(
  line: OrderLine,
  unit: Unit,
  stack: string,
  extra: string,
  pack: string,
) {
  const pieces = Number(pack);
  const clearance = inches(Number(extra), unit);
  const stackHeight = inches(Number(stack), unit);
  if (
    !(line.width && line.height && line.width > 0 && line.height > 0) ||
    !Number.isInteger(pieces) ||
    pieces <= 0 ||
    pieces > 100000000 ||
    !Number.isInteger(line.quantity) ||
    line.quantity < 1 ||
    line.quantity > 100000000 ||
    !(stackHeight > 0) ||
    !(clearance > 0)
  )
    return null;
  const length = rounded(Math.max(line.width, line.height) + clearance);
  const width = rounded(Math.min(line.width, line.height) + clearance);
  const height = rounded(stackHeight + clearance);
  if (Math.max(length, width, height) > 200) return null;
  return { length, width, height, quantity: line.quantity, pieces };
}
