import { existsSync } from 'node:fs';
import { isInPlaceWorkspace } from '@studio/events';
import { isAbsolute, join, resolve } from 'node:path';
import { canonicalPath } from '../lib/canonical-path.js';
import { setupState } from '../project-setup/state.js';
import { studioStarterEntry } from '../server/index.js';
import { isContainedIn } from '../server/owner.js';
import { servesStatically } from '../starter/adapter.js';
import { knownProject, workspaceHeldOrigin } from '../workspace/store.js';
import type { Via } from './clients.js';
import { PAGE_FILES, type FileReach } from './files.js';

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

export type FileToolsRefusal = 'unknown' | 'in-place' | 'copy' | 'package-json' | 'setup' | 'not-plain';

function whyNotServedAsPlainPage(cwd: string): FileToolsRefusal | undefined {
  if (!madeBlank(cwd)) {
    const record = knownProject(cwd);
    if (record === undefined) return 'unknown';
    return isInPlaceWorkspace(record) ? 'in-place' : 'copy';
  }
  if (existsSync(join(cwd, 'package.json'))) return 'package-json';
  if (!noSetup(cwd)) return 'setup';
  if (!servesStatically(cwd) || studioStarterEntry(cwd) === undefined) return 'not-plain';
  return undefined;
}

export function servedAsPlainPage(cwd: string): boolean {
  return whyNotServedAsPlainPage(cwd) === undefined;
}

export function whyNoFileTools(cwd: string, via: Via | undefined): FileToolsRefusal | undefined {
  if (via === 'local') return knownProject(cwd) === undefined ? 'unknown' : undefined;
  return whyNotServedAsPlainPage(cwd);
}

export function fileToolsReach(cwd: string, via: Via | undefined): boolean {
  return whyNoFileTools(cwd, via) === undefined;
}

export function fileReachFor(cwd: string, via: Via | undefined): FileReach {
  return via === 'local' ? { kind: 'project', keepsOnlookServer: madeBlank(cwd) } : PAGE_FILES;
}
