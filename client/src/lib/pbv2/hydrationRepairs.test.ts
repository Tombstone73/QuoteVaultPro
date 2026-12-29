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

test("keeps authored root order across node key reordering and repairs missing group ranks explicitly", () => {
  const group = (id: string, sortOrder: number) => ({ id, type: "GROUP", ui: { sortOrder } });
  const input = (id: string) => ({ id, type: "INPUT", kind: "question", input: { selectionKey: id } });
  const dependency = { id: "finish_dependency", fromNodeId: "setup", toNodeId: "dependent", status: "ENABLED",
    condition: { op: "EQ", left: { op: "ref", ref: { kind: "selectionRef", selectionKey: "setup" } }, right: { op: "literal", value: "yes" } } };
  const persisted = { status: "DRAFT", nodes: { cutting: group("cutting", 32), print: group("print", 20),
    cutting_choice: input("cutting_choice"), dependent: input("dependent"), setup: input("setup") },
    edges: [dependency], rootNodeIds: ["setup", "cutting_choice"] };
  const repaired = normalizeTreeJson(persisted);
  expect(planPbv2Hydration(persisted, repaired).repairs.map(repair => repair.path)).toEqual([
    "tree.nodes.cutting.ui.sortOrder", "tree.nodes.cutting.displayOrder",
    "tree.nodes.print.ui.sortOrder", "tree.nodes.print.displayOrder",
  ]);
  expect(repaired.nodes.print.displayOrder).toBe(0);
  expect(repaired.nodes.cutting.displayOrder).toBe(1);
  expect(repaired.rootNodeIds).toEqual(persisted.rootNodeIds);
  expect(repaired.edges).toEqual([dependency]);
  const reopened = { ...repaired, nodes: Object.fromEntries(Object.entries(repaired.nodes).reverse()) };
  expect(planPbv2Hydration(reopened, normalizeTreeJson(reopened)).repairs).toEqual([]);

  const explicitRoots = { ...reopened, rootNodeIds: ["dependent", "setup"] };
  expect(normalizeTreeJson(explicitRoots).rootNodeIds).toEqual(explicitRoots.rootNodeIds);
  expect(planPbv2Hydration(explicitRoots, normalizeTreeJson(explicitRoots)).repairs).toEqual([]);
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
