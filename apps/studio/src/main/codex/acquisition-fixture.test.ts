import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { app } from 'electron';
import { afterEach, beforeEach, expect, it, spyOn } from 'bun:test';
import { codexAcquisitionFixture } from './acquisition-fixture.js';
import { CODEX_VERSION } from './paths.js';

const originalSwitch = process.env['STUDIO_SETUP_PROOF'];
const originalControl = process.env['STUDIO_CODEX_ACQUIRE_PROOF'];
const packagedDescriptor = Object.getOwnPropertyDescriptor(app, 'isPackaged');
let scratch: string;
let sourceRoot: string;
let controlPath: string;
let journalPath: string;
let cacheRoot: string;

beforeEach(() => {
  scratch = mkdtempSync('/tmp/codex-acquisition-fixture-');
  sourceRoot = join(scratch, 'source');
  controlPath = join(scratch, 'control.json');
  journalPath = join(scratch, 'acquire.jsonl');
  cacheRoot = join(scratch, 'cache');
  mkdirSync(sourceRoot);
  writeFileSync(join(sourceRoot, 'codex'), 'scripted runtime');
  chmodSync(join(sourceRoot, 'codex'), 0o755);
  process.env['STUDIO_SETUP_PROOF'] = '1';
  process.env['STUDIO_CODEX_ACQUIRE_PROOF'] = controlPath;
  Object.defineProperty(app, 'isPackaged', { configurable: true, value: false });
  writeControl();
});

afterEach(() => {
  if (originalSwitch === undefined) delete process.env['STUDIO_SETUP_PROOF'];
  else process.env['STUDIO_SETUP_PROOF'] = originalSwitch;
  if (originalControl === undefined) delete process.env['STUDIO_CODEX_ACQUIRE_PROOF'];
  else process.env['STUDIO_CODEX_ACQUIRE_PROOF'] = originalControl;
  if (packagedDescriptor) Object.defineProperty(app, 'isPackaged', packagedDescriptor);
  else Reflect.deleteProperty(app, 'isPackaged');
  Reflect.deleteProperty(globalThis, '__studioCodexAcquireProof');
  rmSync(scratch, { recursive: true, force: true });
});

function writeControl(overrides: Record<string, unknown> = {}): void {
  const next = `${controlPath}.test-next`;
  writeFileSync(next, JSON.stringify({ sourceRoot, journalPath, release: true, failuresRemaining: 0, ...overrides }));
  renameSync(next, controlPath);
}

function fixture() {
  const acquire = codexAcquisitionFixture();
  if (!acquire) throw new Error('Expected acquisition fixture');
  return acquire;
}

function journal(): { kind: string; root: string }[] {
  return existsSync(journalPath)
    ? readFileSync(journalPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as { kind: string; root: string })
    : [];
}

it('leaves normal acquisition untouched without the proof switch or a control path', () => {
  delete process.env['STUDIO_SETUP_PROOF'];
  expect(codexAcquisitionFixture()).toBeUndefined();
  process.env['STUDIO_SETUP_PROOF'] = '1';
  delete process.env['STUDIO_CODEX_ACQUIRE_PROOF'];
  expect(codexAcquisitionFixture()).toBeUndefined();
  expect('__studioCodexAcquireProof' in globalThis).toBe(false);
});

it('never enables the fixture or reads its control file in a packaged build', () => {
  Object.defineProperty(app, 'isPackaged', { configurable: true, value: true });
  process.env['STUDIO_CODEX_ACQUIRE_PROOF'] = 'not-an-absolute-path';
  expect(codexAcquisitionFixture()).toBeUndefined();
  expect('__studioCodexAcquireProof' in globalThis).toBe(false);
});

it('rejects relative paths, malformed JSON and invalid control fields without a handshake', () => {
  process.env['STUDIO_CODEX_ACQUIRE_PROOF'] = 'control.json';
  expect(codexAcquisitionFixture).toThrow('must be absolute');
  process.env['STUDIO_CODEX_ACQUIRE_PROOF'] = controlPath;
  writeFileSync(controlPath, '{');
  expect(codexAcquisitionFixture).toThrow();
  for (const overrides of [
    { sourceRoot: 'relative' }, { journalPath: 'relative' }, { release: 'true' },
    { failuresRemaining: -1 }, { failuresRemaining: 1.5 }, { failuresRemaining: '1' }, { failureMessage: 42 },
  ]) {
    writeControl(overrides);
    expect(codexAcquisitionFixture).toThrow('Invalid Codex acquisition fixture control');
  }
  expect('__studioCodexAcquireProof' in globalThis).toBe(false);
});

it('waits for release, copies executable files into the requested version, and journals completion', async () => {
  writeControl({ release: false });
  const acquire = fixture();
  expect(Reflect.get(globalThis, '__studioCodexAcquireProof')).toBe(true);
  const pending = acquire({ cacheRoot, version: '9.8.7' });
  expect(journal().map((entry) => entry.kind)).toEqual(['start']);
  expect(existsSync(cacheRoot)).toBe(false);
  writeControl();
  const root = join(cacheRoot, 'codex-9.8.7');
  expect(await pending).toEqual({ outcome: 'ok', root, bin: join(root, 'codex'), downloaded: true });
  expect(readFileSync(join(root, 'codex'), 'utf8')).toBe('scripted runtime');
  expect(statSync(join(root, 'codex')).mode & 0o111).toBe(0o111);
  expect(journal().map((entry) => entry.kind)).toEqual(['start', 'restored']);
  expect(journal().every((entry) => entry.root === root)).toBe(true);
  expect(readdirSync(cacheRoot)).toEqual(['codex-9.8.7']);
});

it('fails once with a synthetic download reason and restores on the next explicit acquisition', async () => {
  writeControl({ failuresRemaining: 1 });
  const acquire = fixture();
  expect(await acquire({ cacheRoot })).toEqual({ outcome: 'failed', failure: 'download', message: 'synthetic download failure' });
  expect(existsSync(cacheRoot)).toBe(false);
  expect(JSON.parse(readFileSync(controlPath, 'utf8')).failuresRemaining).toBe(0);
  expect((await acquire({ cacheRoot })).outcome).toBe('ok');
  expect(existsSync(join(cacheRoot, `codex-${CODEX_VERSION}`, 'codex'))).toBe(true);
  expect(journal().map((entry) => entry.kind)).toEqual(['start', 'failed', 'start', 'restored']);
});

it('accepts a configured failure message without exposing it through the fixture journal', async () => {
  writeControl({ failuresRemaining: 1, failureMessage: 'private fixture detail' });
  expect(await fixture()({ cacheRoot })).toEqual({ outcome: 'failed', failure: 'download', message: 'private fixture detail' });
  expect(readFileSync(journalPath, 'utf8')).not.toContain('private fixture detail');
});

it('rejects an already aborted acquisition before it writes a journal or cache', async () => {
  const controller = new AbortController();
  controller.abort();
  await expect(fixture()({ cacheRoot, signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' });
  expect(journal()).toEqual([]);
  expect(existsSync(cacheRoot)).toBe(false);
});

it('cancels the release wait without copying or publishing success', async () => {
  writeControl({ release: false });
  const controller = new AbortController();
  const pending = fixture()({ cacheRoot, signal: controller.signal });
  controller.abort();
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  expect(journal().map((entry) => entry.kind)).toEqual(['start']);
  expect(existsSync(cacheRoot)).toBe(false);
});

it('cleans up a cancelled staged copy without promoting a runtime', async () => {
  writeFileSync(join(sourceRoot, 'another-file'), 'fixture');
  const controller = new AbortController();
  const throwIfAborted = controller.signal.throwIfAborted.bind(controller.signal);
  const check = spyOn(controller.signal, 'throwIfAborted').mockImplementation(() => {
    const staging = existsSync(cacheRoot) ? readdirSync(cacheRoot).find((name) => name.startsWith('.codex-fixture-')) : undefined;
    if (staging && readdirSync(join(cacheRoot, staging)).length > 0) controller.abort();
    throwIfAborted();
  });
  try {
    await expect(fixture()({ cacheRoot, signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' });
  } finally {
    check.mockRestore();
  }
  expect(readdirSync(cacheRoot)).toEqual([]);
  expect(journal().map((entry) => entry.kind)).toEqual(['start']);
});
