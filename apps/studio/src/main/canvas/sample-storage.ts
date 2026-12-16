import type { CanvasOpEntry } from '@studio/events';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Only the placement reference changes. Do not rewrite page paths, titles, or opaque fields. */
function renameSampleNode(value: unknown, from: 'artifact' | 'sample', to: 'artifact' | 'sample'): unknown {
  if (!isRecord(value) || value['kind'] !== from || !isRecord(value['content'])) return value;
  const { [`${from}Id`]: id, ...content } = value['content'];
  if (typeof id !== 'string' || Object.hasOwn(content, `${to}Id`)) return value;
  return { ...value, kind: to, content: { ...content, [`${to}Id`]: id } };
}

export const encodeSampleNode = (node: unknown): unknown => renameSampleNode(node, 'artifact', 'sample');
export const decodeSampleNode = (node: unknown): unknown => renameSampleNode(node, 'sample', 'artifact');

export function mapStoredCanvasNodes(nodes: Record<string, unknown>, map: (node: unknown) => unknown): Record<string, unknown> {
  let mapped = nodes;
  for (const [id, node] of Object.entries(nodes)) {
    const next = map(node);
    if (next === node) continue;
    if (mapped === nodes) mapped = { ...nodes };
    mapped[id] = next;
  }
  return mapped;
}

export function mapStoredCanvasEntry(entry: CanvasOpEntry, map: (node: unknown) => unknown): unknown {
  const { op, prior } = entry;
  let nextOp: unknown = op;
  let nextPrior: unknown = prior;
  if (op.type === 'create' || op.type === 'duplicate') {
    const node = map(op.node);
    if (node !== op.node) nextOp = { ...op, node };
  }
  if (prior.kind === 'node') {
    const node = map(prior.node);
    if (node !== prior.node) nextPrior = { ...prior, node };
  }
  return nextOp === op && nextPrior === prior ? entry : { ...entry, op: nextOp, prior: nextPrior };
}
