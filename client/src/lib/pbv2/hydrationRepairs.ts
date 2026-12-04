/** Changes made by compatibility normalization, before any user edit. */
export type HydrationRepair = { path: string; before: unknown; after: unknown };

function sameValue(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (!left || !right || typeof left !== "object" || typeof right !== "object") return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    return Array.isArray(left) && Array.isArray(right) && left.length === right.length &&
      left.every((value, index) => sameValue(value, right[index]));
  }
  const leftRecord = left as Record<string, unknown>;
  const rightRecord = right as Record<string, unknown>;
  const keys = Object.keys(leftRecord);
  return keys.length === Object.keys(rightRecord).length &&
    keys.every((key) => Object.prototype.hasOwnProperty.call(rightRecord, key) && sameValue(leftRecord[key], rightRecord[key]));
}

// Older editors seeded optionless products with a zero-valued placeholder.
const legacyBaseEntry = {
  id: "node_base_entry",
  kind: "computed",
  type: "COMPUTE",
  status: "ENABLED",
  key: "base",
  label: "Base Entry",
  description: "Base entry node",
  compute: {
    expression: { op: "literal", value: 0 },
    outputs: { value: { type: "number" } },
  },
};

export function removeLegacyOptionlessBaseEntry(tree: unknown): unknown {
  if (!tree || typeof tree !== "object" || Array.isArray(tree)) return tree;
  const record = tree as Record<string, unknown>;
  const nodes = record.nodes;
  if (!nodes || typeof nodes !== "object") return tree;
  const entries = Object.values(nodes);
  if (entries.length !== 1 || !sameValue(entries[0], legacyBaseEntry) ||
      !sameValue(record.edges, []) ||
      (!sameValue(record.rootNodeIds, [legacyBaseEntry.id]) && !sameValue(record.rootNodeIds, []))) {
    return tree;
  }
  return { ...record, nodes: Array.isArray(nodes) ? [] : {}, rootNodeIds: [] };
}

export function describeHydrationRepairs(before: unknown, after: unknown): HydrationRepair[] {
  const repairs: HydrationRepair[] = [];
  const visit = (left: unknown, right: unknown, path: string) => {
    if (sameValue(left, right)) return;
    // The evaluator uses "base" when an addPercent impact has no basis.
    // Writing that default explicitly is formatting, not a pricing repair.
    if (path.includes("pricingImpact[") && path.endsWith(".basis") &&
        (left === undefined || left === null || left === "") && right === "base") return;
    // An ACTIVE published tree is copied into a DRAFT editing view. This is
    // lifecycle presentation, not a repair to the persisted product.
    if (path === "tree.status" && left === "ACTIVE" && right === "DRAFT") return;
    if (Array.isArray(left) && Array.isArray(right)) {
      for (let index = 0; index < Math.max(left.length, right.length); index++) {
        visit(left[index], right[index], `${path}[${index}]`);
      }
      return;
    }
    if (left && right && typeof left === "object" && typeof right === "object" &&
        !Array.isArray(left) && !Array.isArray(right)) {
      const leftRecord = left as Record<string, unknown>;
      const rightRecord = right as Record<string, unknown>;
      for (const key of Array.from(new Set([...Object.keys(leftRecord), ...Object.keys(rightRecord)]))) {
        visit(leftRecord[key], rightRecord[key], `${path}.${key}`);
      }
      return;
    }
    repairs.push({ path, before: left, after: right });
  };
  visit(before, after, "tree");
  return repairs;
}

/** Hydration is never a manual edit. Leave proposed changes out of the live tree. */
export function planPbv2Hydration(
  persistedTree: unknown,
  normalizedTree: unknown,
  repairedFromActive = false,
): { tree: unknown; repairs: HydrationRepair[]; hasUserChanges: false } {
  const repairs = describeHydrationRepairs(removeLegacyOptionlessBaseEntry(persistedTree), normalizedTree);
  if (repairedFromActive) {
    repairs.unshift({ path: "draft.treeJson", before: "Unusable DRAFT tree", after: "ACTIVE tree fallback" });
  }
  return { tree: repairs.length ? persistedTree : normalizedTree, repairs, hasUserChanges: false };
}
