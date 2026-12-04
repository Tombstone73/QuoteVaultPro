import { normalizeTreeJson } from "./pbv2ViewModel";
import { describeHydrationRepairs, planPbv2Hydration } from "./hydrationRepairs";

test("opening an ACTIVE tree in the DRAFT editor is a lifecycle view, not a repair", () => {
  const active = { status: "ACTIVE", nodes: { root: { label: "Product" } } };
  const editable = { ...active, status: "DRAFT" };
  expect(describeHydrationRepairs(active, editable)).toEqual([]);
  expect(planPbv2Hydration(active, editable)).toEqual({ tree: editable, repairs: [], hasUserChanges: false });
});

test("meaningful tree changes still require explicit repair", () => {
  const active = { status: "ACTIVE", nodes: { root: { label: "Product" } } };
  const normalized = { status: "DRAFT", nodes: { root: { label: "Changed" } } };
  const plan = planPbv2Hydration(active, normalized);
  expect(plan.tree).toBe(active);
  expect(plan.repairs).toEqual([{ path: "tree.nodes.root.label", before: "Product", after: "Changed" }]);
});

test("the legacy optionless seed opens without a compatibility repair or an orphan node", () => {
  const id = "node_base_entry";
  const seed = {
    id, kind: "computed", type: "COMPUTE", status: "ENABLED", key: "base",
    label: "Base Entry", description: "Base entry node",
    compute: {
      expression: { op: "literal", value: 0 },
      outputs: { value: { type: "number" } },
    },
  };
  const persisted = { status: "ACTIVE", nodes: { [id]: seed }, edges: [], rootNodeIds: [id] };
  const editable = normalizeTreeJson(persisted);
  expect(planPbv2Hydration(persisted, editable).repairs).toEqual([]);
  expect(editable.nodes).toEqual({});
  expect(editable.rootNodeIds).toEqual([]);

  const edited = { ...persisted, nodes: { [id]: { ...seed, label: "Custom calculation" } } };
  expect(normalizeTreeJson(edited).nodes[id]).toEqual(edited.nodes[id]);
  expect(planPbv2Hydration(edited, normalizeTreeJson(edited)).repairs).toHaveLength(1);
});
