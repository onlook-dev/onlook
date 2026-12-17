import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { parseChanges } from '../agent-host/turn-file-changes.js';
import { TurnFileIndex } from '../agent-host/turn-file-index.js';
import type { FileWatch, VisitFiles } from './visits.js';

/** Snapshots the Project's files through a private index, as the Onlook Agent's turns do, so the Project's own index and objects are never written. */
export function watchVisitFiles(cwd: string): (FileWatch & { started: Promise<void> }) | undefined {
  if (!existsSync(join(cwd, '.git'))) return undefined;
  const index = new TurnFileIndex(cwd);
  const before = index.capture().catch(() => undefined);
  let ending: Promise<VisitFiles | undefined> | undefined;
  const end = async (): Promise<VisitFiles | undefined> => {
    try {
      const start = await before;
      if (start === undefined) return undefined;
      const after = await index.capture();
      const changes = start === after ? [] : parseChanges(cwd, await index.compare(start, after));
      return {
        files_changed: changes.length,
        lines_added: changes.reduce((sum, change) => sum + (change.additions ?? 0), 0),
        lines_removed: changes.reduce((sum, change) => sum + (change.deletions ?? 0), 0),
      };
    } catch {
      return undefined;
    } finally {
      await index.close().catch(() => undefined);
    }
  };
  return { end: () => (ending ??= end()), close: () => index.close(), started: before.then(() => undefined) };
}
