import { isAbsolute, resolve } from 'node:path';
import { canonicalPath } from '../lib/canonical-path.js';
import { isContainedIn } from '../server/owner.js';

export function imageInsideProject(cwd: string, path: string): string | undefined {
  const asked = canonicalPath(isAbsolute(path) ? path : resolve(cwd, path));
  return isContainedIn(asked, canonicalPath(cwd)) ? asked : undefined;
}
