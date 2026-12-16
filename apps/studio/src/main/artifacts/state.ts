import { type ArtifactDimensions, type ArtifactId, type ArtifactPage, isArtifactId } from '@studio/events';
import { defineDomain } from '../state/store.js';
import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { canWriteStateFile, readStateFile, writeStateFile } from '../state/file.js';
import { stateRoot } from '../state/root.js';

const SAMPLE_INDEX_DOMAIN = 'samples-index';

/** Every field here is also in the artifact's manifest, so the index is rebuildable from disk (ONL-2568). */
export interface ArtifactIndexRow {
  id: ArtifactId;
  title: string;
  pagePath: string;
  pages?: ArtifactPage[];
  dimensions?: ArtifactDimensions;
  createdAt: string;
  updatedAt: string;
  /** Carried so listing does not have to open every manifest to know what it may write. */
  minReaderVersion: number;
  [unknownField: string]: unknown;
}

export interface ArtifactIndex {
  artifacts: Record<ArtifactId, ArtifactIndexRow>;
  /** A sibling key a newer build wrote survives a read and the write-back after it (ONL-2568). */
  [unknownField: string]: unknown;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Lossless: a migration's return is written back the same tick, so a dropped field is gone for good (ONL-2568). */
function salvage(value: unknown): ArtifactIndex {
  if (!isRecord(value)) return { artifacts: {} };
  const { samples, artifacts: legacyRows, ...siblings } = value;
  const rows = samples ?? legacyRows;
  if (!isRecord(rows)) return { ...siblings, artifacts: {} };
  const artifacts: Record<ArtifactId, ArtifactIndexRow> = {};
  for (const [id, row] of Object.entries(rows)) {
    if (!isArtifactId(id)) continue;
    if (!isRecord(row)) continue;
    artifacts[id] = { ...row, id } as ArtifactIndexRow;
  }
  return { ...siblings, artifacts };
}

const domain = defineDomain<unknown>({
  name: SAMPLE_INDEX_DOMAIN,
  version: 1,
  fallback: () => ({ samples: {} }),
  migrate: (data) => storedIndex(salvage(data)),
  readFuture: (data) => data,
  // Undebounced: the directory is on disk before this, so a lost write is an invisible orphan (ONL-2568).
});

const indexPath = (): string => join(stateRoot(), `${SAMPLE_INDEX_DOMAIN}.json`);

function storedIndex({ artifacts, ...siblings }: ArtifactIndex): Record<string, unknown> {
  return { ...siblings, samples: artifacts };
}

function legacyIndex(): ReturnType<typeof readStateFile> | undefined {
  try {
    lstatSync(indexPath());
    return undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  try {
    const saved = readStateFile(join(stateRoot(), 'artifacts-index.json'), 1);
    return saved.kind === 'missing' ? undefined : saved;
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

/** Sanitised on every read: a version-matched file is returned unchecked, and `data: null` is a real shape on disk. */
export function readArtifactIndex(): ArtifactIndex {
  const legacy = legacyIndex();
  if (legacy !== undefined && legacy.kind !== 'missing') {
    const index = salvage(legacy.data);
    if (legacy.kind === 'data') {
      try { writeArtifactIndex(index); } catch { return index; }
    }
    return index;
  }
  return salvage(domain.read());
}

export function writeArtifactIndex(next: ArtifactIndex): void {
  if (!canWriteArtifactIndex() || !writeStateFile(indexPath(), 1, storedIndex(salvage(next)))) {
    throw new Error('Sample index requires a newer Onlook build');
  }
  domain.reset();
}

export function canWriteArtifactIndex(): boolean {
  return legacyIndex()?.kind !== 'future' && canWriteStateFile(indexPath(), 1);
}

export function updateArtifactIndex(fn: (current: ArtifactIndex) => ArtifactIndex): void {
  writeArtifactIndex(fn(readArtifactIndex()));
}

export function resetArtifactIndexCache(): void {
  domain.reset();
}
