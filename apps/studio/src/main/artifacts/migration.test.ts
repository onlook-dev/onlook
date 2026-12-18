import { afterAll, beforeEach, describe, expect, it } from 'bun:test';
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ARTIFACT_FIRST_PAGE_PATH, ARTIFACT_MANIFEST_VERSION, artifactPageUrl } from '@studio/events';
import { cleanupTempFixtures, makeStateRoot } from '@studio/fixtures';
import { exportArtifact } from './export.js';
import { createArtifactRequestHandler } from './protocol.js';
import { resetArtifactIndexCache } from './state.js';
import { createArtifactStore } from './store.js';

const FIRST = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
const SECOND = 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb';
const THIRD = 'cccccccc-3333-4333-8333-cccccccccccc';
const NEW = 'dddddddd-4444-4444-8444-dddddddddddd';
const STAMP = '2026-01-01T00:00:00.000Z';
const PAGE = ARTIFACT_FIRST_PAGE_PATH;
const savedStateRoot = process.env['STUDIO_STATE_ROOT'];

let root: string;
let legacy: string;
let canonical: string;
let index: string;

beforeEach(() => {
  root = makeStateRoot({ name: 'sample-migration' });
  legacy = join(root, 'artifacts');
  canonical = join(root, 'samples');
  index = join(root, 'artifacts-index.json');
  process.env['STUDIO_STATE_ROOT'] = root;
  resetArtifactIndexCache();
});

afterAll(() => {
  if (savedStateRoot === undefined) delete process.env['STUDIO_STATE_ROOT'];
  else process.env['STUDIO_STATE_ROOT'] = savedStateRoot;
  resetArtifactIndexCache();
  cleanupTempFixtures();
});

function plant(directory: string, id: string, title: string): void {
  const record = join(directory, id);
  mkdirSync(join(record, 'pages'), { recursive: true });
  writeFileSync(join(record, PAGE), `<h1>${title}</h1>`);
  writeFileSync(join(record, 'manifest.json'), JSON.stringify({
    schemaVersion: ARTIFACT_MANIFEST_VERSION,
    minReaderVersion: 1,
    id,
    title,
    createdAt: STAMP,
    updatedAt: STAMP,
    pages: [{ path: PAGE, name: 'index.html' }],
    provenance: { madeIn: 'onlook' },
    unknownManifestField: { keep: true },
  }));
}

function plantIndex(id: string, title: string): string {
  const bytes = `${JSON.stringify({
    version: 1,
    data: {
      artifacts: { [id]: { id, title, pagePath: PAGE, createdAt: STAMP, updatedAt: STAMP, minReaderVersion: 1, unknownRowField: true } },
      unknownIndexField: { keep: true },
    },
  })}\n`;
  writeFileSync(index, bytes);
  return bytes;
}

describe('Samples directory migration', () => {
  it('keeps the legacy directory readable when its index belongs to a newer build', async () => {
    plant(legacy, FIRST, 'Still readable');
    const originalIndex = plantIndex(FIRST, 'Still readable');
    const futureIndex = originalIndex.replace('"version":1', '"version":99');
    writeFileSync(index, futureIndex);

    const store = createArtifactStore();
    expect(await store.list()).toMatchObject([{ id: FIRST, title: 'Still readable', readOnly: true }]);
    expect(await store.readPage(FIRST, PAGE)).toBe('<h1>Still readable</h1>');
    expect(readFileSync(index, 'utf8')).toBe(futureIndex);
    expect(existsSync(canonical)).toBe(false);
  });

  it('moves the legacy directory and migrates the index once without changing the stored page reference', async () => {
    plant(legacy, FIRST, 'Original');
    plant(legacy, SECOND, 'Recoverable');
    renameSync(join(legacy, SECOND), join(legacy, `${SECOND}.previous`));
    const originalManifest = readFileSync(join(legacy, FIRST, 'manifest.json'));
    const originalIndex = plantIndex(FIRST, 'Original');
    const savedReference = artifactPageUrl(FIRST, PAGE);

    createArtifactStore().rebuildIndexOnce();
    expect(existsSync(legacy)).toBe(false);
    expect(existsSync(join(canonical, `${SECOND}.previous`, PAGE))).toBe(true);

    resetArtifactIndexCache();
    const reopened = createArtifactStore();
    expect(await reopened.list()).toMatchObject([{ id: FIRST, title: 'Original', pagePath: PAGE }]);
    const response = await createArtifactRequestHandler(reopened)({ url: savedReference });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('<h1>Original</h1>');
    expect(readFileSync(join(canonical, FIRST, 'manifest.json'))).toEqual(originalManifest);
    expect(readFileSync(index, 'utf8')).toBe(originalIndex);
    const canonicalIndex = join(root, 'samples-index.json');
    expect(JSON.parse(readFileSync(canonicalIndex, 'utf8'))).toMatchObject({ version: 1, data: {
      samples: { [FIRST]: { title: 'Original', unknownRowField: true } }, unknownIndexField: { keep: true },
    } });
    const inode = lstatSync(canonicalIndex).ino;
    resetArtifactIndexCache();
    expect(await createArtifactStore().list()).toMatchObject([{ id: FIRST, title: 'Original' }]);
    expect(lstatSync(canonicalIndex).ino).toBe(inode);
    expect(await reopened.readPage(SECOND, PAGE)).toBe('<h1>Recoverable</h1>');
  });

  it('unites split stores without adopting loose media', async () => {
    plant(legacy, FIRST, 'From before');
    const backup = join(root, 'seed-backup');
    plant(backup, FIRST, 'Previous revision');
    renameSync(join(backup, FIRST), join(legacy, `${FIRST}.previous`));
    plant(canonical, SECOND, 'Already here');
    plantIndex(SECOND, 'Already here');
    writeFileSync(join(legacy, 'loose.png'), Buffer.from([0, 128, 255]));

    const store = createArtifactStore();
    expect(readFileSync(join(canonical, FIRST, PAGE), 'utf8')).toBe('<h1>From before</h1>');
    expect(readFileSync(join(canonical, `${FIRST}.previous`, PAGE), 'utf8')).toBe('<h1>Previous revision</h1>');
    expect(existsSync(join(legacy, FIRST))).toBe(false);
    expect(existsSync(join(canonical, 'loose.png'))).toBe(false);
    expect(readFileSync(join(legacy, 'loose.png'))).toEqual(Buffer.from([0, 128, 255]));
    renameSync(legacy, join(root, 'saved-loose-files'));
    resetArtifactIndexCache();
    expect((await createArtifactStore().list()).map((sample) => sample.id).sort()).toEqual([FIRST, SECOND]);
    expect(await store.readPage(FIRST, PAGE)).toBe('<h1>From before</h1>');
  });

  it('keeps an image as a dependency of its Sample page', async () => {
    const store = createArtifactStore({ mintId: () => NEW });
    const image = { path: 'assets/study.png', bytes: Buffer.from([0, 128, 255]) };
    expect(await store.create({ html: '', bundle: { pages: [], files: [image] } })).toMatchObject({ code: 'invalidFiles' });
    const html = '<img src="../assets/study.png" alt="Study">';
    expect(await store.create({ html, bundle: {
      pages: [{ path: PAGE, name: 'Study' }],
      files: [{ path: PAGE, bytes: Buffer.from(html) }, image],
    } })).toMatchObject({ id: NEW, pagePath: PAGE });
    expect(await store.readPage(NEW, PAGE)).toBe(html);
    expect((await store.list()).map((sample) => sample.id)).toEqual([NEW]);
  });

  it('reopens a profile whose directory already moved but whose index is still in the old format', async () => {
    plant(legacy, FIRST, 'Already moved');
    const originalIndex = plantIndex(FIRST, 'Already moved');
    renameSync(legacy, canonical);

    const store = createArtifactStore();
    expect(await store.list()).toMatchObject([{ id: FIRST, title: 'Already moved' }]);
    expect(await store.readPage(FIRST, PAGE)).toBe('<h1>Already moved</h1>');
    expect(readFileSync(index, 'utf8')).toBe(originalIndex);
  });

  it('lists both roots, keeps duplicates bound to legacy, and only creates in samples', async () => {
    plant(legacy, FIRST, 'Legacy duplicate');
    plant(canonical, FIRST, 'Canonical duplicate');
    plant(legacy, SECOND, 'Legacy only');
    plant(canonical, THIRD, 'Canonical only');
    const originalIndex = plantIndex(FIRST, 'Canonical duplicate');
    const store = createArtifactStore({ mintId: () => NEW });

    expect((await store.list()).sort((left, right) => left.id.localeCompare(right.id))).toMatchObject([
      { id: FIRST, title: 'Legacy duplicate', readOnly: false },
      { id: SECOND, title: 'Legacy only' },
      { id: THIRD, title: 'Canonical only' },
    ]);
    expect(await store.readPage(FIRST, PAGE)).toBe('<h1>Legacy duplicate</h1>');
    const exported = await store.readFiles(FIRST, 'export');
    if ('code' in exported) throw new Error(exported.reason);
    expect(exported.files).toContainEqual({ path: PAGE, bytes: Buffer.from('<h1>Legacy duplicate</h1>') });
    const html = await exportArtifact(store, FIRST);
    if (!html.ok) throw new Error(html.reason);
    expect(html.title).toBe('Legacy duplicate');
    expect(html.html).not.toContain('Canonical duplicate');
    expect(await store.rename(FIRST, 'Do not rename')).toMatchObject({ code: 'unavailable' });
    expect(await store.writePage(FIRST, 'Do not replace')).toMatchObject({ code: 'unavailable' });
    expect(await store.remove(FIRST)).toMatchObject({ code: 'unavailable' });
    expect(await createArtifactStore({ mintId: () => SECOND }).create({ html: 'replacement' })).toMatchObject({ code: 'unavailable' });
    expect(readFileSync(index, 'utf8')).toBe(originalIndex);
    expect(readFileSync(join(canonical, FIRST, PAGE), 'utf8')).toBe('<h1>Canonical duplicate</h1>');

    expect(await store.create({ html: '<p>New</p>' })).toMatchObject({ id: NEW });
    expect(existsSync(join(legacy, NEW))).toBe(false);
    expect(readFileSync(join(canonical, NEW, PAGE), 'utf8')).toBe('<p>New</p>');
    expect(await store.remove(SECOND)).toEqual({ ok: true });
    expect(existsSync(join(canonical, SECOND))).toBe(false);

    resetArtifactIndexCache();
    const reopened = createArtifactStore();
    expect(await reopened.readPage(FIRST, PAGE)).toBe('<h1>Legacy duplicate</h1>');
    expect(await reopened.readPage(THIRD, PAGE)).toBe('<h1>Canonical only</h1>');
  });

  it('opens a linked legacy root in place and puts new records in the canonical directory', async () => {
    const linked = join(root, 'linked-store');
    plant(linked, FIRST, 'Linked legacy');
    symlinkSync(linked, legacy, 'dir');
    const store = createArtifactStore({ mintId: () => NEW });

    expect(await store.list()).toMatchObject([{ id: FIRST, title: 'Linked legacy' }]);
    const response = await createArtifactRequestHandler(store)({ url: artifactPageUrl(FIRST, PAGE) });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('<h1>Linked legacy</h1>');
    expect(await store.create({ title: 'New', html: '<p>New</p>' })).toMatchObject({ id: NEW });
    expect(lstatSync(legacy).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(linked, FIRST, PAGE), 'utf8')).toBe('<h1>Linked legacy</h1>');
    expect(readFileSync(join(canonical, NEW, PAGE), 'utf8')).toBe('<p>New</p>');
    expect(existsSync(join(linked, NEW))).toBe(false);
  });

  it('does not mistake a legacy link to samples for a second copy', async () => {
    plant(canonical, FIRST, 'One record');
    symlinkSync(canonical, legacy, 'dir');
    const store = createArtifactStore();

    expect(await store.list()).toMatchObject([{ id: FIRST, title: 'One record' }]);
    expect(await store.rename(FIRST, 'Renamed')).toEqual({ ok: true });
    expect(lstatSync(legacy).isSymbolicLink()).toBe(true);
    expect(await store.readManifest(FIRST)).toMatchObject({ title: 'Renamed' });
  });

  it('counts unindexed titles from both roots only when choosing a default title', async () => {
    plant(legacy, FIRST, 'Sample 1');
    plant(canonical, SECOND, 'Sample 2');
    const store = createArtifactStore({ mintId: () => THIRD });

    expect(await createArtifactStore({ mintId: () => NEW }).create({ title: 'Chosen', html: 'named' })).toMatchObject({ title: 'Chosen' });
    expect(await store.create({ html: 'unnamed' })).toMatchObject({ title: 'Sample 3' });
  });

  it('leaves a blocked migration readable and retries after the destination is available', async () => {
    plant(legacy, FIRST, 'Not moved yet');
    const originalIndex = plantIndex(FIRST, 'Not moved yet');
    writeFileSync(canonical, 'do not replace');

    const store = createArtifactStore({ mintId: () => NEW });
    expect(await store.readPage(FIRST, PAGE)).toBe('<h1>Not moved yet</h1>');
    expect(await store.create({ html: 'not written' })).toMatchObject({ code: 'unavailable' });
    expect(readFileSync(canonical, 'utf8')).toBe('do not replace');
    expect(readFileSync(join(legacy, FIRST, PAGE), 'utf8')).toBe('<h1>Not moved yet</h1>');
    expect(readFileSync(index, 'utf8')).toBe(originalIndex);

    renameSync(canonical, join(root, 'preserved-blocker'));
    expect(await store.list()).toMatchObject([{ id: FIRST, title: 'Not moved yet' }]);
    expect(existsSync(legacy)).toBe(false);
    expect(readFileSync(join(canonical, FIRST, PAGE), 'utf8')).toBe('<h1>Not moved yet</h1>');
    expect(readFileSync(index, 'utf8')).toBe(originalIndex);
  });
});
