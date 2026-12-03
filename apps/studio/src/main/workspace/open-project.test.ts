import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it, jest, spyOn } from 'bun:test';
import { IPC_INVOKE, type OpenProjectRequest, type OpenProjectResult } from '@studio/events';
import { cleanupTempFixtures, makeWorkspaceRoot, restoreWorkspaceRoot } from '@studio/fixtures';
import * as canvas from '../canvas/index.js';
import * as platform from '../env/platform.js';
import * as distros from '../env/wsl-distros.js';
import * as bridge from '../ipc/bridge.js';
import * as removal from './remove-project.js';
import { registerWorkspaceHandlers } from './index.js';
import * as registry from './store.js';
import { projectAt, rememberProject, resetWorkspaceCache } from './store.js';

afterEach(() => {
  jest.restoreAllMocks();
  restoreWorkspaceRoot();
  resetWorkspaceCache();
});

afterAll(() => {
  cleanupTempFixtures();
});

function fixture(options: { registered?: boolean; present?: boolean } = {}) {
  const root = makeWorkspaceRoot({ name: 'open-project' });
  process.env['STUDIO_WORKSPACE_ROOT'] = root;
  resetWorkspaceCache();
  const workspacePath = join(root, 'repo', 'project');
  if (options.present !== false) mkdirSync(workspacePath, { recursive: true });
  if (options.registered !== false) {
    rememberProject({
      workspacePath,
      workspaceName: 'sample-project',
      branchName: 'fixture/sample-project',
      baseBranch: 'main',
      sourceRepoName: 'sample-app',
      sourcePath: join(root, 'source'),
      sourceRepoRoot: join(root, 'source'),
      repoIdentity: 'fixture/sample-app',
      copiedEnvFiles: [],
    });
  }

  const tabs = {
    focusOpen: jest.fn((_viewId: number, _workspacePath: string) => true),
    reserveOpen: jest.fn((_viewId: number, _workspacePath: string) => true),
    releaseOpen: jest.fn((_viewId: number, _workspacePath: string) => {}),
  };
  const presentation = { camera: { x: 12, y: 24, zoom: 0.75 } };
  const present = spyOn(canvas, 'canvasPresentationFor').mockResolvedValue(presentation);
  let handler: ((event: Electron.IpcMainInvokeEvent, request: OpenProjectRequest) => Promise<OpenProjectResult>) | undefined;
  spyOn(bridge, 'handle').mockImplementation((channel, ...handlers) => {
    if (channel === IPC_INVOKE.openProject) handler = handlers[0] as typeof handler;
  });
  registerWorkspaceHandlers(tabs);
  if (handler === undefined) throw new Error('openProject handler was not registered');
  const invoke = handler;
  const viewId = 42;
  const event = { sender: { id: viewId } } as Electron.IpcMainInvokeEvent;
  return {
    workspacePath,
    viewId,
    tabs,
    present,
    presentation,
    open: (request: Partial<OpenProjectRequest> = {}) => invoke(event, { workspacePath, ...request }),
  };
}

describe('the registered openProject handler', () => {
  it('focuses an existing foreground project and releases its reservation without reading presentation', async () => {
    const flow = fixture();

    expect(await flow.open()).toEqual({ ok: true, focused: true });

    expect(flow.tabs.reserveOpen).toHaveBeenCalledTimes(1);
    expect(flow.tabs.reserveOpen).toHaveBeenCalledWith(flow.viewId, flow.workspacePath);
    expect(flow.tabs.focusOpen).toHaveBeenCalledTimes(1);
    expect(flow.tabs.focusOpen).toHaveBeenCalledWith(flow.viewId, flow.workspacePath);
    expect(flow.tabs.releaseOpen).toHaveBeenCalledTimes(1);
    expect(flow.tabs.releaseOpen).toHaveBeenCalledWith(flow.viewId, flow.workspacePath);
    expect(flow.present).not.toHaveBeenCalled();
  });

  it('bypasses focus for a background open and keeps the reservation for presentation', async () => {
    const flow = fixture();
    const resolved = projectAt(flow.workspacePath);
    if (!resolved.ok) throw new Error('fixture project was not registered');

    expect(await flow.open({ background: true })).toEqual({
      ok: true,
      workspace: resolved.workspace,
      ...flow.presentation,
    });

    expect(flow.tabs.reserveOpen).toHaveBeenCalledTimes(1);
    expect(flow.tabs.reserveOpen).toHaveBeenCalledWith(flow.viewId, flow.workspacePath);
    expect(flow.tabs.focusOpen).not.toHaveBeenCalled();
    expect(flow.present).toHaveBeenCalledTimes(1);
    expect(flow.present).toHaveBeenCalledWith(flow.workspacePath);
    expect(flow.tabs.releaseOpen).not.toHaveBeenCalled();
  });

  it('recovers a registered WSL project before focusing it and refuses an unavailable distro', async () => {
    const flow = fixture();
    const resolved = projectAt(flow.workspacePath);
    if (!resolved.ok) throw new Error('fixture project was not registered');
    const wslPath = '\\\\wsl.localhost\\Ubuntu\\home\\me\\project';
    spyOn(platform, 'hostPlatform').mockReturnValue('win32');
    spyOn(registry, 'registeredProject').mockReturnValue({ ...resolved.workspace, workspacePath: wslPath });
    const order: string[] = [];
    const recover = spyOn(distros, 'prepareWslProjectOpen').mockImplementation(async path => {
      order.push(path);
      return true;
    });
    flow.tabs.focusOpen.mockImplementation(() => { order.push('focus'); return true; });

    expect(await flow.open()).toEqual({ ok: true, focused: true });
    expect(order).toEqual([wslPath, 'focus']);

    recover.mockImplementation(async path => { order.push(path); return false; });
    order.length = 0;
    expect(await flow.open()).toEqual({ ok: false, reason: 'wsl-unavailable' });
    expect(order).toEqual([wslPath]);
    expect(flow.present).not.toHaveBeenCalled();
  });

  for (const reason of ['removing', 'unknown-project', 'workspace-missing'] as const) {
    it(`refuses ${reason} before focusing and releases its reservation`, async () => {
      const flow = fixture({ registered: reason !== 'unknown-project', present: reason !== 'workspace-missing' });
      if (reason === 'removing') spyOn(removal, 'isRemovingProject').mockReturnValue(true);

      expect(await flow.open()).toEqual({ ok: false, reason });

      expect(flow.tabs.reserveOpen).toHaveBeenCalledTimes(1);
      expect(flow.tabs.reserveOpen).toHaveBeenCalledWith(flow.viewId, flow.workspacePath);
      expect(flow.tabs.focusOpen).not.toHaveBeenCalled();
      expect(flow.present).not.toHaveBeenCalled();
      expect(flow.tabs.releaseOpen).toHaveBeenCalledTimes(1);
      expect(flow.tabs.releaseOpen).toHaveBeenCalledWith(flow.viewId, flow.workspacePath);
    });
  }

  it('releases its reservation and preserves a thrown presentation error', async () => {
    const flow = fixture();
    flow.tabs.focusOpen.mockReturnValue(false);
    const error = new Error('presentation unavailable');
    flow.present.mockRejectedValue(error);

    await expect(flow.open()).rejects.toBe(error);

    expect(flow.tabs.reserveOpen).toHaveBeenCalledTimes(1);
    expect(flow.tabs.reserveOpen).toHaveBeenCalledWith(flow.viewId, flow.workspacePath);
    expect(flow.tabs.focusOpen).toHaveBeenCalledTimes(1);
    expect(flow.tabs.focusOpen).toHaveBeenCalledWith(flow.viewId, flow.workspacePath);
    expect(flow.present).toHaveBeenCalledTimes(1);
    expect(flow.present).toHaveBeenCalledWith(flow.workspacePath);
    expect(flow.tabs.releaseOpen).toHaveBeenCalledTimes(1);
    expect(flow.tabs.releaseOpen).toHaveBeenCalledWith(flow.viewId, flow.workspacePath);
  });
});
