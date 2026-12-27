import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'bun:test';
import { decideAcceleration, readStoredAcceleration, rememberSoftwareAcceleration, type StoredAcceleration } from './acceleration.js';

const made: string[] = [];

function recordPath(name: string): string {
  const root = mkdtempSync(join(tmpdir(), `studio-gpu-${name}-`));
  made.push(root);
  return join(root, 'gpu-acceleration');
}

afterAll(() => {
  for (const dir of made) {
    chmodSync(dir, 0o700);
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('what a launch starts with', () => {
  it.each([
    ['no record at all', { kind: 'none' }, 'win32', 'hardware', true],
    ['no record on a platform this never fires on', { kind: 'none' }, 'darwin', 'hardware', false],
    ['this version remembered as crashing', { kind: 'software', appVersion: '2.5.3' }, 'win32', 'software', false],
    ['this version remembered, on any platform', { kind: 'software', appVersion: '2.5.3' }, 'darwin', 'software', false],
    ['another version remembered as crashing', { kind: 'software', appVersion: '2.5.2' }, 'win32', 'hardware', true],
    ['a record nothing can read', { kind: 'unreadable' }, 'win32', 'hardware', false],
  ] as Array<[string, StoredAcceleration, NodeJS.Platform, 'hardware' | 'software', boolean]>)(
    'with %s',
    (_name, stored, platform, mode, canEscalate) => {
      expect(decideAcceleration(stored, platform, '2.5.3')).toEqual({ mode, canEscalate });
    },
  );
});

it('remembers hardware acceleration off and reads it back', () => {
  const path = recordPath('roundtrip');
  expect(readStoredAcceleration(path)).toEqual({ kind: 'none' });
  expect(rememberSoftwareAcceleration('2.5.3', path)).toBe(true);
  expect(readStoredAcceleration(path)).toEqual({ kind: 'software', appVersion: '2.5.3' });
  expect(decideAcceleration(readStoredAcceleration(path), 'win32', '2.5.3')).toEqual({ mode: 'software', canEscalate: false });
});

it('gives the next version one more try on hardware acceleration', () => {
  const path = recordPath('upgrade');
  rememberSoftwareAcceleration('2.5.3', path);
  // A driver update, or Chromium's own fix, never reaches a machine pinned to software rendering forever.
  expect(decideAcceleration(readStoredAcceleration(path), 'win32', '2.6.0')).toEqual({ mode: 'hardware', canEscalate: true });
  expect(rememberSoftwareAcceleration('2.6.0', path)).toBe(true);
  expect(decideAcceleration(readStoredAcceleration(path), 'win32', '2.6.0')).toEqual({ mode: 'software', canEscalate: false });
});

it.each([
  ['truncated JSON', '{"version":1,"data":{'],
  ['a record of something else', '{"version":1,"data":{"mode":"hardware"}}'],
  ['a version no build here wrote', '{"version":7,"data":{"mode":"software","appVersion":"2.5.3"}}'],
  ['an app version that is not one', '{"version":1,"data":{"mode":"software","appVersion":42}}'],
])('refuses to escalate over %s', (_name, contents) => {
  const path = recordPath('corrupt');
  writeFileSync(path, contents);
  expect(readStoredAcceleration(path)).toEqual({ kind: 'unreadable' });
  expect(decideAcceleration(readStoredAcceleration(path), 'win32', '2.5.3')).toEqual({ mode: 'hardware', canEscalate: false });
});

it('answers that it could not write when the state root refuses', () => {
  const path = recordPath('readonly');
  chmodSync(join(path, '..'), 0o500);
  expect(rememberSoftwareAcceleration('2.5.3', path)).toBe(false);
});

describe('a launch that does not own this machine', () => {
  const headless = { AGENT_HEADLESS: '1' };

  it('neither reads nor writes the real user\'s record', () => {
    const path = recordPath('headless');
    rememberSoftwareAcceleration('2.5.3', path);
    expect(readStoredAcceleration(path, headless)).toEqual({ kind: 'unreadable' });
    expect(rememberSoftwareAcceleration('2.5.3', path, headless)).toBe(false);
    expect(decideAcceleration(readStoredAcceleration(path, headless), 'win32', '2.5.3')).toEqual({ mode: 'hardware', canEscalate: false });
  });

  it('owns its own state root', () => {
    const path = recordPath('headless-state-root');
    const env = { ...headless, STUDIO_STATE_ROOT: join(path, '..') };
    expect(rememberSoftwareAcceleration('2.5.3', path, env)).toBe(true);
    expect(readStoredAcceleration(path, env)).toEqual({ kind: 'software', appVersion: '2.5.3' });
  });
});
