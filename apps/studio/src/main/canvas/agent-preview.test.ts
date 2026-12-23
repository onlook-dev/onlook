import { join } from 'node:path';
import { mkdirSync } from 'node:fs';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'bun:test';
import type { ServerAttribution } from '@studio/events';
import { cleanupTempFixtures, makeStateRoot, makeWorkspaceRoot, restoreWorkspaceRoot } from '@studio/fixtures';
import { initializeProjectSetup, projectSetupService, resetProjectSetupForTesting } from '../project-setup/service.js';
import { setupState } from '../project-setup/state.js';
import { createServerEntry, recordPortMeasurement, resetServerBookCache } from '../server/book.js';
import { noteServerStart, noteServerStop, SERVER_STOPPED } from '../server/user-stop.js';
import { applyAgentCreateFrame, captureAgentFrame, evaluateInAgentFrame, flushCanvas, frameShownOver, frameShowsPage, listAgentFrames, openCanvasForProject } from './index.js';
import { noteFramesForTesting, resetFrameMirrorForTesting } from './mirror.js';
import { canvasDocIdFor, resetCanvasRegistryCache } from './registry.js';

const previousStateRoot = process.env['STUDIO_STATE_ROOT'];

beforeEach(() => {
  process.env['STUDIO_STATE_ROOT'] = makeStateRoot({ name: 'agent-preview' });
  process.env['STUDIO_WORKSPACE_ROOT'] = makeWorkspaceRoot({ name: 'agent-preview' });
  resetCanvasRegistryCache();
  resetServerBookCache();
  resetFrameMirrorForTesting();
  setupState.reset();
  resetProjectSetupForTesting();
  initializeProjectSetup({ env: async () => ({}), report: async () => undefined });
});

afterEach(async () => {
  await flushCanvas();
  resetFrameMirrorForTesting();
  resetServerBookCache();
  setupState.reset();
  resetProjectSetupForTesting();
  if (previousStateRoot === undefined) delete process.env['STUDIO_STATE_ROOT'];
  else process.env['STUDIO_STATE_ROOT'] = previousStateRoot;
  restoreWorkspaceRoot();
});

afterAll(cleanupTempFixtures);

async function previewFrames(ownership: ServerAttribution) {
  const cwd = join(process.env['STUDIO_WORKSPACE_ROOT']!, 'project');
  mkdirSync(cwd, { recursive: true });
  await openCanvasForProject(cwd);
  expect(projectSetupService().save(cwd, {
    prepare: '', install: { script: '', inputs: [], outputs: [] },
    servers: [{ id: 'web', cwd: '.', start: 'bun dev', port: 4317, previewUrl: 'https://web.localhost/design?theme=dark#canvas' }],
  }, null).ok).toBe(true);
  const entry = createServerEntry(cwd, { folder: cwd, port: 4317, ownership });
  const urls = [
    'https://web.localhost/products?sort=new#details',
    'http://localhost:4317/products?sort=new#details',
    'https://unrelated.localhost/products',
    'http://unrelated.localhost:4317/products',
  ];
  const frames = [];
  for (const url of urls) {
    const made = await applyAgentCreateFrame(cwd, { url });
    if (!made.ok) throw new Error('expected a fixture Frame');
    frames.push(made.node);
  }
  noteFramesForTesting(101, {
    docId: canvasDocIdFor(cwd),
    frames: frames.map((node, index) => ({ id: node.id, currentUrl: urls[index]!, health: 'live', title: '', webContentsId: index + 11 })),
  });
  return { cwd, entry, frames };
}

describe('main and the agent consume resolved preview ownership', () => {
  for (const [first, last, expected] of [
    ['dead', 'stranger', 'stranger'],
    ['stranger', 'dead', 'dead'],
    ['dead', 'unverified', 'unverified'],
    ['live', 'dead', 'live'],
    ['dead', 'live', 'live'],
    ['live', 'stranger', 'live'],
    ['stranger', 'live', 'live'],
  ] as const) {
    it(`reports loopback claims in main order: ${first} then ${last} yields ${expected}`, async () => {
      const { cwd, entry, frames } = await previewFrames('agent-started');
      recordPortMeasurement(cwd, entry.id, 4317, first);
      const later = createServerEntry(cwd, { folder: cwd, port: 4317, ownership: 'agent-started' });
      recordPortMeasurement(cwd, later.id, 4317, last);
      const listed = await listAgentFrames(cwd, undefined, { readPage: async () => ({ read: true, reading: {} }) });
      expect(listed.find((frame) => frame.id === frames[1]!.id)?.server).toBe(expected);
    });
  }

  it.each(['agent-started', 'studio-started', 'users-own'] as const)('reports named preview live, dead and stranger facts for %s', async (ownership) => {
    const { cwd, entry, frames } = await previewFrames(ownership);
    for (const measured of ['live', 'dead', 'stranger'] as const) {
      recordPortMeasurement(cwd, entry.id, 4317, measured);
      const listed = await listAgentFrames(cwd, undefined, { readPage: async () => ({ read: true, reading: {} }) });
      expect(listed.map((frame) => frame.server)).toEqual([measured, measured, undefined, undefined]);
      const cover = measured === 'live' ? undefined : measured === 'stranger' ? 'occupied' : ownership === 'users-own' ? 'users-own' : 'dead';
      for (const frame of frames.slice(0, 2)) {
        expect(frameShowsPage(cwd, frame.id)).toBe(measured === 'live');
        expect(frameShownOver(cwd, frame.id)).toEqual(cover === undefined ? { kind: 'page' } : { kind: 'cover', cover });
      }
      for (const frame of frames.slice(2)) expect(frameShownOver(cwd, frame.id)).toEqual({ kind: 'page' });
    }
  });

  it('keeps another server’s live preview separate from a dead preview', async () => {
    const { cwd, entry, frames } = await previewFrames('agent-started');
    mkdirSync(join(cwd, 'other'));
    const saved = projectSetupService().read(cwd).saved!;
    expect(projectSetupService().save(cwd, {
      ...saved.definition,
      servers: [...saved.definition.servers, { id: 'other', cwd: 'other', start: 'bun dev', port: 4318, previewUrl: 'https://other.localhost/' }],
    }, saved.revision).ok).toBe(true);
    recordPortMeasurement(cwd, entry.id, 4317, 'live');
    recordPortMeasurement(cwd, entry.id, 4317, 'dead');
    const live = createServerEntry(cwd, { folder: join(cwd, 'other'), port: 4318, ownership: 'agent-started' });
    recordPortMeasurement(cwd, live.id, 4318, 'live');
    const listed = await listAgentFrames(cwd, undefined, { readPage: async () => ({ read: true, reading: {} }) });
    expect(listed[0]?.server).toBe('dead');
    expect(frameShownOver(cwd, frames[0]!.id)).toEqual({ kind: 'cover', cover: 'dead' });
  });
});

describe('the agent hears why a Frame shows no page', () => {
  const PORT = 4319;

  async function coveredFrame(ownership: ServerAttribution = 'studio-started') {
    const cwd = join(process.env['STUDIO_WORKSPACE_ROOT']!, 'project');
    mkdirSync(cwd, { recursive: true });
    await openCanvasForProject(cwd);
    const made = await applyAgentCreateFrame(cwd, { url: `http://localhost:${String(PORT)}` });
    if (!made.ok || made.node.kind !== 'browser') throw new Error('expected a fixture Frame');
    const frameId = made.node.id;
    const homeUrl = made.node.content.homeUrl;
    const entry = createServerEntry(cwd, { folder: cwd, port: PORT, ownership });
    recordPortMeasurement(cwd, entry.id, PORT, 'live');
    // The guest leaves with the cover that replaces it, so after one the page health main last heard is stale.
    const push = (webContentsId?: number) =>
      noteFramesForTesting(101, {
        docId: canvasDocIdFor(cwd),
        frames: [{ id: frameId, currentUrl: homeUrl, health: 'live', title: 'Shop', ...(webContentsId === undefined ? {} : { webContentsId }) }],
      });
    push(11);
    const listOnce = async () => (await listAgentFrames(cwd, undefined, { readPage: async () => ({ read: true, reading: {} }) }))[0];
    return { cwd, frameId, entry, push, listOnce };
  }

  it('reads a Frame as unreachable and names the stop once the person presses Stop (ONL-3763)', async () => {
    const { cwd, frameId, entry, push, listOnce } = await coveredFrame();
    try {
      expect(await listOnce()).toMatchObject({ health: 'live', server: 'live' });

      noteServerStop(cwd);
      recordPortMeasurement(cwd, entry.id, PORT, 'dead');
      push();

      expect(await listOnce()).toMatchObject({ health: 'unreachable', server: 'dead', serverStopped: true });
      const refused = await evaluateInAgentFrame(cwd, frameId, 'document.title');
      expect(refused.ok).toBe(false);
      expect(refused.ok ? '' : refused.reason).toContain(SERVER_STOPPED);

      const shot = await captureAgentFrame(cwd, frameId);
      expect(shot.ok ? '' : shot.reason).toContain(SERVER_STOPPED);
      // The refusal carries the words, so nothing beside it says them to the agent twice.
      expect(shot.shown).toBeUndefined();
    } finally {
      noteServerStart(cwd);
    }
  });

  it('names a server that went down on its own without claiming the person stopped it', async () => {
    const { cwd, frameId, entry, push, listOnce } = await coveredFrame();
    recordPortMeasurement(cwd, entry.id, PORT, 'dead');
    push();

    const listed = await listOnce();
    expect(listed).toMatchObject({ health: 'unreachable', server: 'dead' });
    expect(listed).not.toHaveProperty('serverStopped');
    const refused = await evaluateInAgentFrame(cwd, frameId, 'document.title');
    expect(refused.ok ? '' : refused.reason).toContain('its dev server stopped. Start it to bring the page back.');
    expect(refused.ok ? '' : refused.reason).not.toContain(SERVER_STOPPED);
  });
});
