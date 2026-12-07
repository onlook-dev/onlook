import { join } from 'node:path';
import { mkdirSync } from 'node:fs';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'bun:test';
import type { ServerAttribution } from '@studio/events';
import { cleanupTempFixtures, makeStateRoot, makeWorkspaceRoot, restoreWorkspaceRoot } from '@studio/fixtures';
import { initializeProjectSetup, resetProjectSetupForTesting } from '../project-setup/service.js';
import { emptyRecord, setupState, versionDefinition } from '../project-setup/state.js';
import { createServerEntry, recordPortMeasurement, resetServerBookCache } from '../server/book.js';
import { applyAgentCreateFrame, flushCanvas, frameShownOver, frameShowsPage, listAgentFrames, openCanvasForProject } from './index.js';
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
  setupState.write(cwd, { ...emptyRecord(), saved: versionDefinition({
    prepare: '', install: { script: '', inputs: [], outputs: [] },
    servers: [{ id: 'web', cwd: '.', start: 'bun dev', port: 4317, previewUrl: 'https://web.localhost/design?theme=dark#canvas' }],
  }) });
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
    const saved = setupState.read(cwd).saved!;
    setupState.write(cwd, { ...emptyRecord(), saved: versionDefinition({
      ...saved.definition,
      servers: [...saved.definition.servers, { id: 'other', cwd: 'other', start: 'bun dev', port: 4318, previewUrl: 'https://other.localhost/' }],
    }) });
    recordPortMeasurement(cwd, entry.id, 4317, 'live');
    recordPortMeasurement(cwd, entry.id, 4317, 'dead');
    const live = createServerEntry(cwd, { folder: join(cwd, 'other'), port: 4318, ownership: 'agent-started' });
    recordPortMeasurement(cwd, live.id, 4318, 'live');
    const listed = await listAgentFrames(cwd, undefined, { readPage: async () => ({ read: true, reading: {} }) });
    expect(listed[0]?.server).toBe('dead');
    expect(frameShownOver(cwd, frames[0]!.id)).toEqual({ kind: 'cover', cover: 'dead' });
  });
});
