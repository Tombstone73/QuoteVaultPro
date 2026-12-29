import { isEnabledRuntimeOptionNodeV2 } from '../optionTreeV2';

const upper = (value: unknown) => typeof value === 'string' ? value.toUpperCase() : '';
export const PBV2_UNCONDITIONAL_EDGE = { op: 'EXISTS', value: { op: 'literal', value: true } } as const;

type GroupOrderNode = { id: string; type?: string; displayOrder?: number; ui?: { sortOrder?: number } };

export function comparePbv2EditorGroupOrder(left: GroupOrderNode, right: GroupOrderNode): number {
  const rank = (node: GroupOrderNode) => node.displayOrder ?? node.ui?.sortOrder ?? Infinity;
  return rank(left) - rank(right) || left.id.localeCompare(right.id);
}

/** Stamp missing group order from authored sort ranks instead of JSON object iteration order. */
export function normalizePbv2EditorGroupOrder<T extends GroupOrderNode>(nodes: T[]): T[] {
  const groups = nodes.filter(node => upper(node?.type) === 'GROUP');
  if (groups.every(group => Number.isFinite(group.displayOrder))) return nodes;

  groups.sort(comparePbv2EditorGroupOrder);
  const orders = new Map(groups.map((group, index) => [group.id, index]));
  return nodes.map(node => {
    const order = orders.get(node?.id);
    return order === undefined || node.displayOrder === order ? node : { ...node, displayOrder: order, ui: { ...node.ui, sortOrder: order } };
  });
}

/** Keep the authored order of valid roots and derive membership from the runtime graph. */
export function ensurePbv2RuntimeRoots<T extends { nodes?: unknown; edges?: unknown; rootNodeIds?: unknown }>(tree: T, preserveConfigured = false) {
  const nodes = tree.nodes && typeof tree.nodes === 'object' ? Object.values(tree.nodes) : [];
  const runtimeIds = new Set<string>(nodes.filter(isEnabledRuntimeOptionNodeV2).map(node => node.id));
  const configured = Array.isArray(tree.rootNodeIds) ? tree.rootNodeIds.filter(id => runtimeIds.has(id)) : [];
  if (preserveConfigured && configured.length) return { ...tree, rootNodeIds: Array.from(new Set<string>(configured)) };
  const edges = Array.isArray(tree.edges) ? tree.edges : [];
  const incoming = new Set(edges.filter(edge => (upper(edge?.status) || 'ENABLED') === 'ENABLED'
    && runtimeIds.has(edge?.fromNodeId) && runtimeIds.has(edge?.toNodeId)).map(edge => edge.toNodeId));
  const roots = Array.from(runtimeIds).filter(id => !incoming.has(id));
  // Preserve the editor's fallback for cyclic drafts so validation can diagnose them.
  const candidates = roots.length ? new Set(roots) : runtimeIds;
  const ordered = new Set<string>();
  for (const id of configured) {
    if (candidates.has(id)) ordered.add(id);
  }
  for (const id of Array.from(candidates).sort()) ordered.add(id);
  return { ...tree, rootNodeIds: Array.from(ordered) };
}

/** Give a runtime-only option tree an editable group without changing its runtime graph. */
function defaultPbv2EditorOptionGroup(nodes: readonly Record<string, any>[], edges: readonly Record<string, unknown>[], roots: readonly string[]) {
  if (nodes.some(node => upper(node?.status) !== 'DELETED' && upper(node?.type) === 'GROUP')) return null;
  const options = nodes.filter(node => typeof node?.id === 'string' && (upper(node.status) || 'ENABLED') === 'ENABLED'
    && (['INPUT', 'OPTION'].includes(upper(node.type)) || upper(node.kind) === 'QUESTION'));
  if (!options.length) return null;
  const rootOrder = new Map(roots.map((root, index) => [root, index]));
  options.sort((left, right) => (left.ui?.sortOrder ?? Infinity) - (right.ui?.sortOrder ?? Infinity)
    || (rootOrder.get(left.id) ?? Infinity) - (rootOrder.get(right.id) ?? Infinity) || left.id.localeCompare(right.id));

  const usedIds = new Set([...nodes.flatMap(node => [node?.id, node?.key]), ...edges.map(edge => edge?.id)]);
  let id = 'group_options';
  let suffix = 1;
  while (usedIds.has(id)) id = `group_options_${suffix++}`;
  const group = { id, kind: 'group', type: 'GROUP', status: 'ENABLED', key: id, label: 'Options', displayOrder: 0, ui: { sortOrder: 0 } };
  const containment = options.map((node, index) => {
    const base = `edge_${id}_${node.id}`;
    return {
      id: usedIds.has(base) ? `${base}_${index}` : base,
      status: 'DISABLED', fromNodeId: id, toNodeId: node.id, priority: index,
      condition: PBV2_UNCONDITIONAL_EDGE,
    };
  });
  return { group, containment };
}

/** Canonical editor structure at creation, save, and hydration. Pricing and runtime edges are preserved. */
export function normalizePbv2TreeLayout<T extends Record<string, any>>(tree: T): T {
  const rawNodes = tree.nodes;
  if (!rawNodes || typeof rawNodes !== 'object') return tree;
  const nodes = normalizePbv2EditorGroupOrder(Object.values<GroupOrderNode>(rawNodes));
  const edges = Array.isArray(tree.edges) ? tree.edges : [];
  const structuralEdges = edges.map((edge: any) => {
    if (!['DISABLED', 'DELETED'].includes(upper(edge?.status)) || edge.condition != null) return edge;
    return { ...edge, condition: PBV2_UNCONDITIONAL_EDGE };
  });
  const rooted = ensurePbv2RuntimeRoots({ ...tree, nodes, edges: structuralEdges }, true);
  const fallback = defaultPbv2EditorOptionGroup(nodes, structuralEdges, rooted.rootNodeIds);
  const layoutNodes = Array.isArray(rawNodes) ? (fallback ? [fallback.group, ...nodes] : nodes)
    : Object.fromEntries(Object.keys(rawNodes).map((key, index) => [key, nodes[index]]));
  if (fallback && !Array.isArray(layoutNodes)) layoutNodes[fallback.group.id] = fallback.group;
  return {
    ...rooted,
    nodes: layoutNodes,
    edges: fallback ? [...structuralEdges, ...fallback.containment] : structuralEdges,
  };
}
