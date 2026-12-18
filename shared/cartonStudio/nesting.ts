import * as legacy from "./baseline";
import { optimize } from "./optimizer/plan";
import { sameStructure, type Design, type Snapshot } from "./shared";
export { stats, largestEdgeStrip } from "./measures";
export { grid, type Nester, type Layout } from "./baseline";
export function manufacture(d: Design, nest?: legacy.Nester): Snapshot {
  if (!d.optimization) return legacy.manufacture(d, nest);
  return optimize(d, d.optimization).best;
}
export function reprice(prior: Snapshot, d: Design): Snapshot {
  if (
    d.optimization &&
    sameStructure(prior.design, d) &&
    Math.ceil(d.quantity / d.pieces) !== prior.metrics.cartons
  )
    return manufacture(d);
  return legacy.reprice(prior, d);
}
