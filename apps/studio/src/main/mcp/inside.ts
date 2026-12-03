import { existsSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { canonicalPath } from '../lib/canonical-path.js';
import { setupState } from '../project-setup/state.js';
import { studioStarterEntry } from '../server/index.js';
import { isContainedIn } from '../server/owner.js';
import { servesStatically } from '../starter/adapter.js';
import { knownProject, workspaceHeldOrigin } from '../workspace/store.js';

export function imageInsideProject(cwd: string, path: string): string | undefined {
  const asked = canonicalPath(isAbsolute(path) ? path : resolve(cwd, path));
  return isContainedIn(asked, canonicalPath(cwd)) ? asked : undefined;
}

export function madeBlank(cwd: string): boolean {
  const record = knownProject(cwd);
  return record !== undefined && record.internal !== 'artifacts' && workspaceHeldOrigin(record) === 'blank';
}

function noSetup(cwd: string): boolean {
  const record = setupState.read(cwd);
  return record.saved === null && record.failure === null;
}

export function fileToolsReach(cwd: string): boolean {
  return madeBlank(cwd) && servesStatically(cwd) && studioStarterEntry(cwd) !== undefined && noSetup(cwd) && !existsSync(join(cwd, 'package.json'));
}
