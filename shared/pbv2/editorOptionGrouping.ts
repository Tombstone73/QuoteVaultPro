const upper = (value: unknown) => typeof value === 'string' ? value.toUpperCase() : '';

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
