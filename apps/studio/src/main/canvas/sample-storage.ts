import type { CanvasOpEntry } from '@studio/events';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Only the placement reference changes. Do not rewrite page paths, titles, or opaque fields. */
function migrateSampleNode(value: unknown): unknown {
  if (!isRecord(value) || value['kind'] !== 'artifact' || !isRecord(value['content'])) return value;
  const { artifactId, ...content } = value['content'];
  if (typeof artifactId !== 'string' || Object.hasOwn(content, 'sampleId')) return value;
  return { ...value, kind: 'sample', content: { ...content, sampleId: artifactId } };
}

export function migrateStoredCanvasNodes(nodes: Record<string, unknown>): Record<string, unknown> {
  let mapped = nodes;
  for (const [id, node] of Object.entries(nodes)) {
    const next = migrateSampleNode(node);
    if (next === node) continue;
    if (mapped === nodes) mapped = { ...nodes };
    mapped[id] = next;
  }
  return mapped;
}

export function migrateStoredCanvasEntry(entry: CanvasOpEntry): CanvasOpEntry {
  const { op, prior } = entry;
  let nextOp = op;
  let nextPrior = prior;
  if (op.type === 'create' || op.type === 'duplicate') {
    const node = migrateSampleNode(op.node);
    if (node !== op.node) nextOp = op.type === 'create'
      ? { ...op, node: node as typeof op.node }
      : { ...op, node: node as typeof op.node };
  }
  if (prior.kind === 'node') {
    const node = migrateSampleNode(prior.node);
    if (node !== prior.node) nextPrior = { ...prior, node: node as typeof prior.node };
  }
  return nextOp === op && nextPrior === prior ? entry : { ...entry, op: nextOp, prior: nextPrior };
}
