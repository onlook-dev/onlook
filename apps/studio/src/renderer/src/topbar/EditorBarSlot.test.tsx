import '../testing/dom.js';
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { GIT_PILL_SHIPPED_DEFAULTS, type ChromeSlotAction, type ChromeSlotsPush } from '@studio/events';
import { useAgentStore } from '../agent/store.js';
import { useCanvasStore } from '../canvas/store.js';
import { useGitStatusStore } from '../git-status/store.js';
import { installBridge } from '../testing/bridge.js';
import { takeComplaints } from '../testing/dom.js';
import { useWorkspaceStore } from '../workspace/store.js';

const tabIdentity = { ...await import('../tabIdentity.js') };
mock.module('../tabIdentity.js', () => ({ ...tabIdentity, TAB_ID: 'editor-bar-tab', isTabView: true }));
const { EditorBarSlot } = await import('./EditorBarControls.js');
const { WindowBarPhaseContext } = await import('./slots.js');

const initial = {
  agent: useAgentStore.getState(),
  canvas: useCanvasStore.getState(),
  git: useGitStatusStore.getState(),
  workspace: useWorkspaceStore.getState(),
};
const PROJECT = { path: '/fixture/project', name: 'Project' };
const ignore = (): void => {};
let root: Root | undefined;
let container: HTMLDivElement | undefined;
let pushes: ChromeSlotsPush[];
let forward: (action: ChromeSlotAction) => void;

beforeEach(() => {
  takeComplaints();
  pushes = [];
  useCanvasStore.setState({ project: null, hiddenRails: { left: true, right: false }, previewRails: { left: false, right: false }, chromeHidden: false });
  useWorkspaceStore.setState({ workspace: null, session: { kind: 'none' } });
  useGitStatusStore.setState({ rows: {}, defaults: GIT_PILL_SHIPPED_DEFAULTS, working: {}, held: {}, failures: {} });
  useAgentStore.setState({ ...useAgentStore.getInitialState() });
  installBridge({
    chromeSlots: (push) => { pushes.push(push); },
    onChromeAction: (listener) => {
      forward = listener;
      return ignore;
    },
    onAgentSession: () => ignore,
    onAgentState: () => ignore,
    onAgentConnection: () => ignore,
    agentSnapshot: async () => ({ events: [], isStreaming: false, midTurn: 'steer', lastSeq: 0, connection: { status: 'ok' } }),
  });
});

afterEach(async () => {
  await act(async () => { root?.unmount(); });
  root = undefined;
  container?.remove();
  container = undefined;
  useAgentStore.setState(initial.agent);
  useCanvasStore.setState(initial.canvas);
  useGitStatusStore.setState(initial.git);
  useWorkspaceStore.setState(initial.workspace);
  expect(takeComplaints()).toEqual([]);
});

describe('editor bar publication on a live screen', () => {
  it('keeps a missing or switching Project provisional and settles without remounting', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    await act(async () => {
      root = createRoot(container!);
      root.render(<WindowBarPhaseContext value="live"><EditorBarSlot onExitToProjects={ignore} onConnectGithub={ignore} /></WindowBarPhaseContext>);
    });
    expect(pushes.length).toBeGreaterThan(0);
    expect(pushes.every((push) => push.phase === 'thawing')).toBe(true);
    expect(pushes.at(-1)).toEqual({
      tabId: 'editor-bar-tab',
      phase: 'thawing',
      slots: { showFolder: true, rails: { left: true, right: false }, git: { defaults: GIT_PILL_SHIPPED_DEFAULTS, isWorking: false, canSubmit: false } },
    });

    pushes.length = 0;
    await act(async () => {
      useCanvasStore.setState({ project: PROJECT });
      useWorkspaceStore.setState({ session: { kind: 'opening', covered: true, workspacePath: PROJECT.path } });
    });
    expect(pushes.length).toBeGreaterThan(0);
    expect(pushes.every((push) => push.phase === 'thawing')).toBe(true);
    expect(pushes.at(-1)).toMatchObject({ phase: 'thawing', slots: { showFolder: false } });

    pushes.length = 0;
    await act(async () => {
      useWorkspaceStore.setState({ session: { kind: 'open', workspacePath: PROJECT.path } });
    });
    expect(pushes.length).toBeGreaterThan(0);
    expect(pushes.every((push) => push.phase === 'live')).toBe(true);
    expect(pushes.at(-1)).toMatchObject({ phase: 'live', slots: { showFolder: true, rails: { left: true, right: false } } });

    pushes.length = 0;
    await act(async () => {
      useWorkspaceStore.setState({ session: { kind: 'opening', covered: true, workspacePath: '/fixture/next-project' } });
    });
    expect(pushes.length).toBeGreaterThan(0);
    expect(pushes.every((push) => push.phase === 'thawing')).toBe(true);
    expect(pushes.at(-1)).toMatchObject({ phase: 'thawing', slots: { showFolder: false } });
  });
});

describe("main's rail orders", () => {
  it('leaves an already-hidden rail hidden, where a press would show it (ONL-3492)', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    await act(async () => {
      root = createRoot(container!);
      root.render(<EditorBarSlot onExitToProjects={ignore} onConnectGithub={ignore} />);
    });
    await act(async () => {
      forward({ tabId: 'editor-bar-tab', slot: 'rail', side: 'left', hidden: true });
      forward({ tabId: 'editor-bar-tab', slot: 'rail', side: 'right', hidden: true });
    });
    expect(useCanvasStore.getState().hiddenRails).toEqual({ left: true, right: true });
  });
});
