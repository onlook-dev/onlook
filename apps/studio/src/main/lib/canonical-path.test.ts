import { expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, symlinkSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonicalPath, canonicalProjectPath, setCanonicalPathMapper, workspaceHash } from './canonical-path.js';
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

test('canonical project identities stop retaining the oldest key at the fixed bound', () => {
  let resolutions = 0;
  setCanonicalPathMapper((path) => { resolutions += 1; return `${path}/canonical`; });
  try {
    for (let index = 0; index <= 4_096; index += 1) projectKey(`/identity-fixture/${String(index)}`);
    expect(resolutions).toBe(4_097);
    canonicalProjectPath('/identity-fixture/2', { refresh: true });
    expect(resolutions).toBe(4_098);
    projectKey('/identity-fixture/1');
    expect(resolutions).toBe(4_098);
    projectKey('/identity-fixture/0');
    expect(resolutions).toBe(4_099);
  } finally { setCanonicalPathMapper(() => undefined); }
});

test('refreshing a canonical project identity replaces its cached spelling exactly once', () => {
  let resolutions = 0;
  let spelling = '/identity-fixture/first';
  setCanonicalPathMapper(() => { resolutions += 1; return spelling; });
  try {
    expect(canonicalProjectPath('/identity-fixture/alias')).toBe(spelling);
    spelling = '/identity-fixture/second';
    expect(canonicalProjectPath('/identity-fixture/alias')).toBe('/identity-fixture/first');
    expect(resolutions).toBe(1);
    expect(canonicalProjectPath('/identity-fixture/alias', { refresh: true })).toBe(spelling);
    expect(canonicalProjectPath('/identity-fixture/alias')).toBe(spelling);
    expect(resolutions).toBe(2);
  } finally { setCanonicalPathMapper(() => undefined); }
});
