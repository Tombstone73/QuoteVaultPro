import { isEnabledRuntimeOptionNodeV2 } from '../optionTreeV2';

const upper = (value: unknown) => typeof value === 'string' ? value.toUpperCase() : '';

type GroupOrderNode = { id: string; type?: string; displayOrder?: number; ui?: { sortOrder?: number } };

/** Stamp missing group order from authored sort ranks instead of JSON object iteration order. */
export function normalizePbv2EditorGroupOrder<T extends GroupOrderNode>(nodes: T[]): T[] {
  const groups = nodes.filter(node => upper(node?.type) === 'GROUP');
  const missing = groups.filter(group => !Number.isFinite(group.displayOrder));
  if (!missing.length) return nodes;

  const sortRank = (group: T) => group.ui?.sortOrder ?? Infinity;
  missing.sort((left, right) => sortRank(left) - sortRank(right) || left.id.localeCompare(right.id));
  const maxOrder = groups.reduce((max, group) => Math.max(max, Number.isFinite(group.displayOrder) ? (group.displayOrder ?? -1) : -1), -1);
  const orders = new Map(missing.map((group, index) => [group.id, maxOrder + 1 + index]));
  return nodes.map(node => {
    const order = orders.get(node?.id);
    return order === undefined ? node : { ...node, displayOrder: order, ui: { ...node.ui, sortOrder: order } };
  });
}

/** Keep the authored order of valid roots and derive membership from the runtime graph. */
export function ensurePbv2RuntimeRoots<T extends { nodes?: unknown; edges?: unknown; rootNodeIds?: unknown }>(tree: T) {
  const nodes = tree.nodes && typeof tree.nodes === 'object' ? Object.values(tree.nodes) : [];
  const runtimeIds = new Set<string>(nodes.filter(isEnabledRuntimeOptionNodeV2).map(node => node.id));
  const edges = Array.isArray(tree.edges) ? tree.edges : [];
  const incoming = new Set(edges.filter(edge => (upper(edge?.status) || 'ENABLED') === 'ENABLED'
    && runtimeIds.has(edge?.fromNodeId) && runtimeIds.has(edge?.toNodeId)).map(edge => edge.toNodeId));
  const roots = Array.from(runtimeIds).filter(id => !incoming.has(id));
  // Preserve the editor's fallback for cyclic drafts so validation can diagnose them.
  const candidates = roots.length ? new Set(roots) : runtimeIds;
  const ordered = new Set<string>();
  for (const id of Array.isArray(tree.rootNodeIds) ? tree.rootNodeIds : []) {
    if (candidates.has(id)) ordered.add(id);
  }
  for (const id of Array.from(candidates).sort()) ordered.add(id);
  return { ...tree, rootNodeIds: Array.from(ordered) };
}

/** Give a runtime-only option tree an editable group without changing its runtime graph. */
export function defaultPbv2EditorOptionGroup(nodes: readonly Record<string, unknown>[], edges: readonly Record<string, unknown>[]) {
  if (nodes.some(node => upper(node?.status) !== 'DELETED' && upper(node?.type) === 'GROUP')) return null;
  const options = nodes.filter(node => typeof node?.id === 'string' && (upper(node.status) || 'ENABLED') === 'ENABLED'
    && (['INPUT', 'OPTION'].includes(upper(node.type)) || upper(node.kind) === 'QUESTION'));
  if (!options.length) return null;

  const usedIds = new Set([...nodes, ...edges].map(entry => entry?.id));
  let id = 'group_options';
  let suffix = 1;
  while (usedIds.has(id)) id = `group_options_${suffix++}`;
  const group = { id, kind: 'group', type: 'GROUP', status: 'ENABLED', key: id, label: 'Options', displayOrder: 0, ui: { sortOrder: 0 } };
  const containment = options.map((node, index) => {
    const base = `edge_${id}_${node.id}`;
    return {
      id: usedIds.has(base) ? `${base}_${index}` : base,
      status: 'DISABLED', fromNodeId: id, toNodeId: node.id, priority: index,
      condition: { op: 'EXISTS', value: { op: 'literal', value: true } },
    };
  });
  return { group, containment };
}
