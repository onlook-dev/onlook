import { afterAll, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CanvasDoc, CanvasPage } from '@studio/events';
import { nextCurrentPage } from '@studio/events';
import { cleanupTempFixtures, makeStateRoot } from '@studio/fixtures';
import {
  forgetCanvasCamera,
  readCanvasCamera,
  readCanvasPageCameras,
  readStoredCurrentPage,
  resetCanvasCameraCache,
  resolveCurrentPage,
  writeCanvasCamera,
  writeCurrentPage,
} from './camera.js';
import { emptyCanvasDoc, firstCanvasPageId } from './document.js';

const savedStateRoot = process.env['STUDIO_STATE_ROOT'];
let stateRoot: string;

const relaunch = resetCanvasCameraCache;

const quarantined = (): string[] =>
  readdirSync(stateRoot).filter((name) => name.includes('.corrupt-'));

const plantV1 = (byDoc: Record<string, unknown>): void => {
  writeFileSync(join(stateRoot, 'canvas-camera.json'), JSON.stringify({ version: 1, data: { byDoc } }));
};

const docWithPages = (docId: string, ...pages: CanvasPage[]): CanvasDoc => ({
  ...emptyCanvasDoc(docId),
  pages: Object.fromEntries(pages.map((page) => [page.id, page])),
});

beforeEach(async () => {
  await resetCanvasCameraCache();
  stateRoot = makeStateRoot({ name: 'canvas-camera' });
  process.env['STUDIO_STATE_ROOT'] = stateRoot;
});

afterAll(async () => {
  await resetCanvasCameraCache();
  if (savedStateRoot === undefined) delete process.env['STUDIO_STATE_ROOT'];
  else process.env['STUDIO_STATE_ROOT'] = savedStateRoot;
  cleanupTempFixtures();
});

describe('canvas camera persistence', () => {
  it('does not reset persistence work for an unchanged camera', () => {
    const timer = spyOn(globalThis, 'setTimeout');
    try {
      writeCanvasCamera('doc', 'page', { x: 3, y: 7, zoom: 0.6 });
      const calls = timer.mock.calls.length;
      expect(calls).toBeGreaterThan(0);
      writeCanvasCamera('doc', 'page', { x: 3, y: 7, zoom: 0.6 });
      expect(timer.mock.calls.length).toBe(calls);
      writeCanvasCamera('doc', 'page', { x: 4, y: 7, zoom: 0.6 });
      expect(timer.mock.calls.length).toBe(calls + 1);
    } finally {
      timer.mockRestore();
    }
  });
  it('does not schedule another save for an unchanged camera after reloading persisted state', async () => {
    const camera = { x: 3, y: 7, zoom: 0.6 };
    writeCanvasCamera('doc', 'page', camera);
    await relaunch();
    expect(readCanvasCamera('doc', 'page')).toEqual(camera);
    const timer = spyOn(globalThis, 'setTimeout');
    try {
      writeCanvasCamera('doc', 'page', camera);
      expect(timer).not.toHaveBeenCalled();
      writeCanvasCamera('doc', 'page', { ...camera, zoom: 0.8 });
      expect(timer).toHaveBeenCalledTimes(1);
    } finally {
      timer.mockRestore();
    }
    await relaunch();
    expect(readCanvasCamera('doc', 'page')).toEqual({ ...camera, zoom: 0.8 });
  });
  it('brings back each page of each document independently, and no camera for a page never left', async () => {
    writeCanvasCamera('doc_a', 'page_1', { x: -120, y: 48, zoom: 0.5 });
    writeCanvasCamera('doc_a', 'page_2', { x: 300, y: -20, zoom: 1.25 });
    writeCanvasCamera('doc_b', 'page_1', { x: 7, y: 7, zoom: 2 });
    writeCanvasCamera('doc_a', 'page_1', { x: -240, y: 96, zoom: 0.75 });

    await relaunch();

    expect(readCanvasCamera('doc_a', 'page_1')).toEqual({ x: -240, y: 96, zoom: 0.75 });
    expect(readCanvasCamera('doc_a', 'page_2')).toEqual({ x: 300, y: -20, zoom: 1.25 });
    expect(readCanvasCamera('doc_b', 'page_1')).toEqual({ x: 7, y: 7, zoom: 2 });
    expect(readCanvasCamera('doc_a', 'page_3')).toBeUndefined();
    expect(readCanvasCamera('doc_c', 'page_1')).toBeUndefined();
  });

  it("carries a viewport written before pages onto that document's first page, and keeps it", async () => {
    plantV1({ doc_a: { x: -240, y: 96, zoom: 0.75 }, doc_b: { x: 12, y: 0, zoom: 2 } });

    expect(readCanvasCamera('doc_a', firstCanvasPageId('doc_a'))).toEqual({ x: -240, y: 96, zoom: 0.75 });
    // The salvaged value is written straight back over the file; a second read proves what landed.
    await relaunch();
    expect(readCanvasCamera('doc_a', firstCanvasPageId('doc_a'))).toEqual({ x: -240, y: 96, zoom: 0.75 });
    expect(readCanvasCamera('doc_b', firstCanvasPageId('doc_b'))).toEqual({ x: 12, y: 0, zoom: 2 });
    expect(readCanvasCamera('doc_a', 'page_other')).toBeUndefined();
    expect(quarantined()).toEqual([]);
  });

  it('leaves a file from a newer version in place without reading or changing it', () => {
    const bytes = JSON.stringify({ version: 99, data: { byDoc: { doc_a: { byPage: {} } } } });
    writeFileSync(
      join(stateRoot, 'canvas-camera.json'),
      bytes,
    );

    expect(readCanvasCamera('doc_a', 'page_1')).toBeUndefined();
    expect(quarantined()).toHaveLength(0);
    writeCanvasCamera('doc_a', 'page_1', { x: 10, y: 10, zoom: 1 });
    expect(readFileSync(join(stateRoot, 'canvas-camera.json'), 'utf8')).toBe(bytes);
  });

  it('never saves a camera the canvas cannot be panned back from, nor restores one found on disk', async () => {
    writeCanvasCamera('doc_a', 'page_1', { x: 10, y: 20, zoom: 1 });
    for (const zoom of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      writeCanvasCamera('doc_a', 'page_1', { x: 0, y: 0, zoom });
    }
    writeCanvasCamera('doc_a', 'page_1', { x: Number.NaN, y: 0, zoom: 1 });
    expect(readCanvasCamera('doc_a', 'page_1')).toEqual({ x: 10, y: 20, zoom: 1 });

    await relaunch();
    writeFileSync(
      join(stateRoot, 'canvas-camera.json'),
      JSON.stringify({
        version: 2,
        data: {
          byDoc: {
            doc_a: {
              byPage: { page_1: { x: 0, y: 0, zoom: 0 }, page_2: { x: -5, y: 5, zoom: 1 } },
            },
            doc_b: { byPage: { page_1: { x: null, y: 0, zoom: 1 } } },
          },
        },
      }),
    );
    await relaunch();

    // Refused per page: one unreadable viewport never costs the page beside it.
    expect(readCanvasCamera('doc_a', 'page_1')).toBeUndefined();
    expect(readCanvasCamera('doc_a', 'page_2')).toEqual({ x: -5, y: 5, zoom: 1 });
    expect(readCanvasCamera('doc_b', 'page_1')).toBeUndefined();
  });

  it('forgets every page of a document at once', async () => {
    writeCanvasCamera('doc_a', 'page_1', { x: 1, y: 1, zoom: 1 });
    writeCanvasCamera('doc_a', 'page_2', { x: 2, y: 2, zoom: 1 });
    writeCurrentPage('doc_a', 'page_2');
    writeCanvasCamera('doc_b', 'page_1', { x: 3, y: 3, zoom: 1 });

    forgetCanvasCamera('doc_a');
    await relaunch();

    expect(readCanvasCamera('doc_a', 'page_1')).toBeUndefined();
    expect(readCanvasCamera('doc_a', 'page_2')).toBeUndefined();
    expect(readStoredCurrentPage('doc_a')).toBeUndefined();
    expect(readCanvasCamera('doc_b', 'page_1')).toEqual({ x: 3, y: 3, zoom: 1 });
  });

  it('hands the renderer every page it has a camera for, and invents none for the rest', async () => {
    writeCanvasCamera('doc_a', 'page_1', { x: -240, y: 96, zoom: 0.75 });
    writeCanvasCamera('doc_a', 'page_2', { x: 300, y: -20, zoom: 1.25 });
    writeCanvasCamera('doc_b', 'page_1', { x: 7, y: 7, zoom: 2 });

    await relaunch();

    expect(readCanvasPageCameras('doc_a')).toEqual({
      page_1: { x: -240, y: 96, zoom: 0.75 },
      page_2: { x: 300, y: -20, zoom: 1.25 },
    });
    expect(readCanvasPageCameras('doc_c')).toEqual({});
  });

  it('leaves out a page whose stored camera the canvas cannot be panned back from', async () => {
    writeFileSync(
      join(stateRoot, 'canvas-camera.json'),
      JSON.stringify({
        version: 2,
        data: {
          byDoc: {
            doc_a: { byPage: { page_1: { x: 0, y: 0, zoom: 0 }, page_2: { x: -5, y: 5, zoom: 1 } } },
          },
        },
      }),
    );
    await relaunch();

    expect(readCanvasPageCameras('doc_a')).toEqual({ page_2: { x: -5, y: 5, zoom: 1 } });
  });

  it("brings back the page the user left, and keeps it beside that page's camera", async () => {
    writeCanvasCamera('doc_a', 'page_2', { x: 4, y: 4, zoom: 1 });
    writeCurrentPage('doc_a', 'page_2');

    await relaunch();

    expect(readStoredCurrentPage('doc_a')).toBe('page_2');
    expect(readCanvasCamera('doc_a', 'page_2')).toEqual({ x: 4, y: 4, zoom: 1 });
    expect(readStoredCurrentPage('doc_b')).toBeUndefined();
  });
});

describe('the current page a document can rest on', () => {
  const first: CanvasPage = { id: 'page_1', name: 'Home', order: 0 };
  const second: CanvasPage = { id: 'page_2', name: 'Settings', order: 1 };
  const divider: CanvasPage = { id: 'page_rule', name: '---', order: -1 };

  it('keeps a hint the document still holds', () => {
    expect(resolveCurrentPage(docWithPages('doc_a', first, second), 'page_2')).toBe('page_2');
  });

  it('falls back to the lowest-order page the document does hold', () => {
    expect(resolveCurrentPage(docWithPages('doc_a', second, first), 'page_gone')).toBe('page_1');
    expect(resolveCurrentPage(docWithPages('doc_a', second, first), undefined)).toBe('page_1');
  });

  it('never rests on a divider, whichever place it sits in', () => {
    const doc = docWithPages('doc_a', divider, first, second);
    expect(resolveCurrentPage(doc, 'page_rule')).toBe('page_1');
    expect(resolveCurrentPage(doc, undefined)).toBe('page_1');
  });

  // The renderer's `composedPageId` walks `nextCurrentPage` too; main answering anything else stamps agent frames onto a page nobody is watching (ONL-2488).
  it('leaves a divider hint through the rule the renderer reads: the first page below it, else above', () => {
    const doc = docWithPages(
      'doc_a',
      first,
      { id: 'page_rule', name: '---', order: 1 },
      { ...second, order: 2 },
    );

    expect(resolveCurrentPage(doc, 'page_rule')).toBe('page_2');
    expect(resolveCurrentPage(doc, 'page_rule')).toBe(nextCurrentPage(doc, 'page_rule')?.id);
  });

  it('answers nothing for a document holding no page it can rest on', () => {
    expect(resolveCurrentPage(emptyCanvasDoc('doc_a'), 'page_1')).toBeUndefined();
    expect(resolveCurrentPage(docWithPages('doc_a', divider), undefined)).toBeUndefined();
  });
});
