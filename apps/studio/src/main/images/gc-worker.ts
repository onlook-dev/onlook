import { readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { decodeStateFile, readStateFile } from '../state/file.js';

export interface ImageSweep {
  root: string;
  canvasDir: string;
  roots: string[];
  signal: SharedArrayBuffer;
  version: number;
}

function storedIds(value: unknown, roots: Set<string>): void {
  if (typeof value === 'string') {
    if (/^[a-f0-9]{12}-[a-f0-9-]{36}$/.test(value)) roots.add(value);
  } else if (Array.isArray(value)) {
    for (const item of value) storedIds(item, roots);
  } else if (typeof value === 'object' && value !== null) {
    for (const item of Object.values(value)) storedIds(item, roots);
  }
}

function list(path: string): string[] {
  try { return readdirSync(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
}

export function sweepStoredImages(request: ImageSweep, transcripts: () => { roots: readonly string[]; complete: boolean }): number {
  const signal = new Int32Array(request.signal);
  const current = (): boolean => Atomics.load(signal, 0) === request.version;
  if (!current()) return 0;
  const blobs = join(request.root, 'image-blobs');
  const candidates = list(blobs).filter(name => /^[a-f0-9]{12}$/.test(name)).flatMap(directory =>
    list(join(blobs, directory)).filter(name => /^[a-f0-9-]{36}$/.test(name)).map(file => ({ directory, file })));
  if (candidates.length === 0 || !current()) return 0;
  const transcript = transcripts();
  if (!transcript.complete || !current()) return 0;
  const roots = new Set([...request.roots, ...transcript.roots]);
  for (const [name, version] of [['transcripts', 2], ['chat-history', 1], ['composer-drafts', 1]] as const) {
    if (!current()) return 0;
    const saved = readStateFile(join(request.root, `${name}.json`), version);
    if (saved.kind === 'future') return 0;
    if (saved.kind === 'data') storedIds(saved.data, roots);
  }
  for (const name of list(request.canvasDir)) {
    if (!current()) return 0;
    if (!(name.endsWith('.json') || /\.json\.corrupt-/.test(name)) || name.endsWith('.log.json')) continue;
    let parsed: unknown;
    try { parsed = JSON.parse(readFileSync(join(request.canvasDir, name), 'utf8')) as unknown; }
    catch (error) { if (error instanceof SyntaxError) continue; throw error; }
    const saved = decodeStateFile(parsed, 1);
    if (saved.kind === 'future' || decodeStateFile(saved.data, 1, { inline: true, versionKey: 'schemaVersion' }).kind === 'future') return 0;
    storedIds(saved.data, roots);
  }
  let deleted = 0;
  for (const { directory, file } of candidates) {
    if (!current()) return deleted;
    if (roots.has(`${directory}-${file}`)) continue;
    rmSync(join(blobs, directory, file), { force: true });
    deleted += 1;
  }
  return deleted;
}
