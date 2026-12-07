import { afterEach, expect, it, mock } from 'bun:test';
import { EventEmitter } from 'node:events';
import type { WebContents } from 'electron';
import type { CodeIdentifyRequest, EvaluateResult } from '@studio/events';
import type { GuestCommandDeps } from '../../canvas/cdp.js';
import { resetLanesForTests } from './lane.js';

let evaluations = 0;
const evaluated: GuestCommandDeps[] = [];
let evaluate = async (): Promise<EvaluateResult> => ({ ok: true, value: '{"ok":true,"boundaries":[]}' });
mock.module('../../canvas/cdp.js', () => ({
  evaluateInGuest: (deps: GuestCommandDeps) => { evaluations += 1; evaluated.push(deps); return evaluate(); },
}));

const { identifyComponent, readComponentMap } = await import('./identify.js');
const request: CodeIdentifyRequest = { docId: 'doc', frameId: 'frame', domPath: 'div', evidenceId: 'pick' };

function guest() {
  let phase: 'live' | 'destroyed' = 'live';
  const events = Object.assign(new EventEmitter(), { id: 1, isDestroyed: () => phase === 'destroyed' });
  return {
    events,
    contents: events as unknown as WebContents,
    close: () => { phase = 'destroyed'; events.emit('destroyed'); },
  };
}

function holdReading() {
  let finish!: () => void;
  let started!: () => void;
  const entered = new Promise<void>((resolve) => { started = resolve; });
  const answer = new Promise<EvaluateResult>((resolve) => {
    finish = () => resolve({ ok: true, value: '{"ok":true,"component":"Card","frames":[],"ownerFrames":[],"siblings":1,"siblingsComplete":true,"react":"development"}' });
  });
  evaluate = () => { started(); return answer; };
  return { entered, finish };
}

afterEach(() => {
  resetLanesForTests();
  evaluations = 0;
  evaluated.length = 0;
  evaluate = async () => ({ ok: true, value: '{"ok":true,"boundaries":[]}' });
});

it('keeps source identification and component maps behind the guest’s own-project gate', async () => {
  const frame = guest();
  const projectOwnsPage = (cwd: string, url: string): boolean => cwd === '/project-a' && new URL(url).origin === 'https://preview.example.test';
  const guests = () => frame.contents;
  const deps = { frameId: 'frame', webContentsId: 1, guests, projectOwnsPage };
  try {
    await identifyComponent(deps, request);
    await readComponentMap(deps, 'first:1');
    expect(evaluated).toHaveLength(2);
    for (const evaluation of evaluated) {
      expect(evaluation.localOnly).toBe(true);
      expect(evaluation.guests).toBe(guests);
      expect(evaluation.projectOwnsPage).toBe(projectOwnsPage);
    }
  } finally { frame.close(); }
});

it('component map wiring owns one load listener and removes it when its guest closes', async () => {
  const frame = guest();
  const deps = { frameId: 'frame', webContentsId: 1, guests: () => frame.contents };
  try {
    await readComponentMap(deps, 'first:1');
    await readComponentMap(deps, 'first:2');
    expect(evaluations).toBe(2);
    expect(frame.events.listenerCount('destroyed')).toBe(1);
    frame.close();
    expect(frame.events.listenerCount('destroyed')).toBe(0);
    expect(await readComponentMap(deps, 'second:1')).toEqual({ ok: false, decline: 'unaddressable' });
    expect(evaluations).toBe(2);
  } finally { frame.close(); }
});

it.each(['navigation', 'destruction'] as const)('component map wiring invalidates an in-flight reading on %s', async (event) => {
  let frame = guest();
  const deps = { frameId: 'frame', webContentsId: 1, guests: () => frame.contents };
  try {
    await readComponentMap(deps, 'first:1');
    const held = holdReading();
    const pending = identifyComponent(deps, request);
    await held.entered;
    let mapped: Promise<unknown> = Promise.resolve();
    if (event === 'navigation') mapped = readComponentMap(deps, 'second:1');
    else { frame.close(); frame = guest(); }
    expect(evaluations).toBe(2);
    held.finish();
    await pending;
    await mapped;
    const before = evaluations;
    expect((await identifyComponent(deps, request)).ok).toBe(true);
    expect(evaluations).toBe(before + 1);
    await identifyComponent(deps, request);
    expect(evaluations).toBe(before + 1);
  } finally { frame.close(); }
});
