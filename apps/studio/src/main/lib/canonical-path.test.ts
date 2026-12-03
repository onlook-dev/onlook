import { expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, symlinkSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonicalPath, setCanonicalPathMapper, workspaceHash } from './canonical-path.js';
import { projectKey } from '../project/key.js';

test('canonical identities stay cached until the path mapper changes', () => {
  const root = mkdtempSync(join(tmpdir(), 'canonical-cache-'));
  const target = join(root, 'target');
  const alias = join(root, 'alias');
  mkdirSync(target);
  symlinkSync(target, alias);
  const canonical = projectKey(alias);
  const hash = workspaceHash(alias);
  unlinkSync(alias);
  expect(projectKey(alias)).toBe(canonical);
  expect(canonicalPath(alias)).toBe(alias);
  expect(workspaceHash(alias)).toBe(hash);
  setCanonicalPathMapper(() => undefined);
  expect<string>(projectKey(alias)).toBe(alias);
});
