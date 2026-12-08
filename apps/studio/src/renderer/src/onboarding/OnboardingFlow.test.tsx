import '../testing/dom.js';
import { afterEach, expect, test } from 'bun:test';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { PickFolderResult } from '@studio/events';
import { takeComplaints } from '../testing/dom.js';
import { deferred, installBridge } from '../testing/bridge.js';
import { seedFlags } from '../flags/store.js';
import { OnboardingFlow } from './OnboardingFlow.js';
import { useMachineStore } from './machine-store.js';
import { useBlankCreateStore } from '../create/store.js';
import { useAgentAppsStore } from '../agent/agentApps.js';
import { useAgentSetupStore } from '../agent-setup/store.js';

const noop = (): void => undefined;
let root: Root | undefined;
let container: HTMLDivElement | undefined;

afterEach(async () => {
  await act(async () => { root?.unmount(); });
  container?.remove();
  root = undefined;
  container = undefined;
  seedFlags();
  useBlankCreateStore.setState({ status: { kind: 'idle' } });
  useMachineStore.setState({ snapshot: { checks: [], platform: 'mac', canChooseFolder: false }, checking: false, action: undefined, stalled: undefined, detail: undefined, notice: undefined });
  expect(takeComplaints()).toEqual([]);
});

/** The step a project is created from, where the checklist would stand in the way. */
async function renderFirstProject(onCreateBlank = noop, onAgentAppReady = noop): Promise<HTMLDivElement> {
  container = document.createElement('div');
  document.body.appendChild(container);
  await act(async () => {
    root = createRoot(container!);
    root.render(<OnboardingFlow startAt="import" onComplete={noop} onCreateBlank={onCreateBlank} onAgentAppReady={onAgentAppReady} />);
  });
  return container;
}

test('a failed check stands between the agents screen and the first project only with machine-check on (ONL-3111)', async () => {
  installBridge({ telemetryEvent: () => {}, machineCheck: async () => ({ checks: [{ id: 'git', status: 'failed', cause: 'developer_tools_missing' }], platform: 'mac', canChooseFolder: false }) });
  useMachineStore.setState({ snapshot: { checks: [{ id: 'git', status: 'failed', cause: 'developer_tools_missing' }], platform: 'mac', canChooseFolder: false } });

  const off = await renderFirstProject();
  expect(off.querySelector('[data-testid="onboarding-import"]')).not.toBeNull();
  expect(off.querySelector('[data-testid="onboarding-machine"]')).toBeNull();

  await act(async () => { seedFlags({ 'machine-check': true }); });
  expect(off.querySelector('[data-testid="onboarding-machine"]')).not.toBeNull();
  expect(off.querySelector('[data-testid="onboarding-import"]')).toBeNull();
});

for (const cause of ['git_not_found', 'developer_tools_missing'] as const) {
  test(`Add codebase stays blocked with ${cause} while New Draft remains available`, async () => {
    let planned = 0;
    let drafts = 0;
    seedFlags({ 'machine-check': true });
    installBridge({
      telemetryEvent: () => {},
      machineCheck: async () => ({ checks: [{ id: 'git', status: 'failed', cause }], platform: 'mac', canChooseFolder: false }),
      workspacePlan: async () => { planned++; throw new Error('blocked import must not plan a codebase'); },
    });
    const view = await renderFirstProject(() => { drafts++; });
    expect(view.querySelector('[data-testid="onboarding-import"]')).toBeNull();
    expect(view.querySelector('[data-testid="onboarding-machine"]')).not.toBeNull();
    expect(view.querySelector<HTMLButtonElement>('[data-testid="onboarding-continue"]')?.disabled).toBe(true);
    expect(view.querySelector('[data-testid="machine-action-git"]')?.textContent).toContain('Install');
    await act(async () => { view.querySelector<HTMLButtonElement>('[data-testid="onboarding-continue"]')?.click(); });
    expect(planned).toBe(0);
    expect(view.querySelector('[data-testid="onboarding-import"]')).toBeNull();
    await act(async () => { view.querySelector<HTMLButtonElement>('[data-testid="onboarding-import-blank"]')?.click(); });
    expect(drafts).toBe(1);
    expect(planned).toBe(0);
  });
}

test('New Draft cannot bypass a non-Git machine failure', async () => {
  let drafts = 0;
  seedFlags({ 'machine-check': true });
  installBridge({ telemetryEvent: () => {}, machineCheck: async () => ({ checks: [{ id: 'workspace', status: 'failed', cause: 'permission_denied' }], platform: 'mac', canChooseFolder: false }) });
  const view = await renderFirstProject(() => { drafts++; });
  expect(view.querySelector('[data-testid="onboarding-import-blank"]')).toBeNull();
  expect(view.querySelector<HTMLButtonElement>('[data-testid="onboarding-continue"]')?.disabled).toBe(true);
  expect(drafts).toBe(0);
});

test('New Draft is disabled while a blank project is already being created', async () => {
  let drafts = 0;
  seedFlags({ 'machine-check': true });
  installBridge({ telemetryEvent: () => {}, machineCheck: async () => ({ checks: [{ id: 'git', status: 'failed', cause: 'git_not_found' }], platform: 'mac', canChooseFolder: false }) });
  useBlankCreateStore.setState({ status: { kind: 'creating', stage: 'setting-up' } });
  const view = await renderFirstProject(() => { drafts++; });
  const button = view.querySelector<HTMLButtonElement>('[data-testid="onboarding-import-blank"]');
  expect(button?.disabled).toBe(true);
  await act(async () => { button?.click(); });
  expect(drafts).toBe(0);
});

test('Windows onboarding can select WSL when only host Git is missing, and shows a refused plan', async () => {
  const path = '\\\\wsl.localhost\\ubuntu\\home\\me\\app';
  const requests: unknown[] = [];
  const planned: string[] = [];
  seedFlags({ 'machine-check': true });
  installBridge({
    telemetryEvent: () => {},
    machineCheck: async () => ({ checks: [{ id: 'git', status: 'failed', cause: 'git_not_found' }], platform: 'windows', canChooseFolder: false, canChooseWslFolder: true }),
    pickFolder: async request => {
      requests.push(request);
      return { canceled: false, folder: { path, name: 'app', runtime: 'wsl' } };
    },
    workspacePlan: async request => {
      planned.push(request.sourcePath);
      return { kind: 'refused', reason: 'runtime-unavailable' };
    },
  });
  const view = await renderFirstProject();
  expect(view.querySelector<HTMLButtonElement>('[data-testid="onboarding-continue"]')?.disabled).toBe(true);
  const wsl = view.querySelector<HTMLButtonElement>('[data-testid="onboarding-import-wsl"]');
  expect(wsl?.disabled).toBe(false);
  await act(async () => { wsl?.click(); });
  expect(requests).toEqual([expect.objectContaining({ location: 'wsl', creationSource: 'folder' })]);
  expect(planned).toEqual([path]);
  expect(document.querySelector('[data-testid="workspace-refused"]')).not.toBeNull();
});

test('WSL picker prevents concurrent picks and clears its busy state after rejection and cancellation', async () => {
  const first = deferred<PickFolderResult>();
  const second = deferred<PickFolderResult>();
  let picks = 0;
  seedFlags({ 'machine-check': true });
  installBridge({
    telemetryEvent: () => {},
    machineCheck: async () => ({ checks: [{ id: 'git', status: 'failed', cause: 'git_not_found' }], platform: 'windows', canChooseFolder: false, canChooseWslFolder: true }),
    pickFolder: () => {
      picks++;
      return picks === 1 ? first.promise : second.promise;
    },
  });
  const view = await renderFirstProject();
  const wsl = view.querySelector<HTMLButtonElement>('[data-testid="onboarding-import-wsl"]');
  const blank = view.querySelector<HTMLButtonElement>('[data-testid="onboarding-import-blank"]');
  await act(async () => { wsl?.click(); wsl?.click(); });
  expect(picks).toBe(1);
  expect(wsl?.disabled).toBe(true);
  expect(blank?.disabled).toBe(true);

  await act(async () => { first.refuse(new Error('folder chooser unavailable')); });
  expect(wsl?.disabled).toBe(false);
  expect(blank?.disabled).toBe(false);

  await act(async () => { wsl?.click(); });
  expect(picks).toBe(2);
  expect(wsl?.disabled).toBe(true);
  await act(async () => { second.settle({ canceled: true }); });
  expect(wsl?.disabled).toBe(false);
  expect(blank?.disabled).toBe(false);
});

test('WSL onboarding does not bypass other machine failures or disabled WSL support', async () => {
  seedFlags({ 'machine-check': true });
  installBridge({
    telemetryEvent: () => {},
    machineCheck: async () => ({ checks: [{ id: 'git', status: 'failed', cause: 'git_not_found' }, { id: 'workspace', status: 'failed', cause: 'permission_denied' }], platform: 'windows', canChooseFolder: false, canChooseWslFolder: true }),
  });
  const view = await renderFirstProject();
  expect(view.querySelector('[data-testid="onboarding-import-wsl"]')).toBeNull();
  await act(async () => {
    useMachineStore.setState({ snapshot: { checks: [{ id: 'git', status: 'failed', cause: 'git_not_found' }], platform: 'windows', canChooseFolder: false } });
  });
  expect(view.querySelector('[data-testid="onboarding-import-wsl"]')).toBeNull();
});

test('after "Ask your agent" was shown, signing in to a subscription still leads to a first project', async () => {
  let drafts = 0;
  let ready = 0;
  const row = { id: 'antigravity' as const, isInstalled: true, entry: 'current' as const };
  installBridge({ telemetryEvent: () => {}, agentAppsList: async () => ({ rows: [row], connectionFile: 'mcp.json' }) });
  useAgentAppsStore.setState({ rows: [row] });
  seedFlags({ outsideAgentSetup: true });
  const view = await renderFirstProject(() => { drafts++; }, () => { ready++; });
  expect(view.querySelector('[data-testid="onboarding-try-it"]')).not.toBeNull();
  expect(ready).toBe(1);
  const signedOut = useAgentSetupStore.getState().claude;
  await act(async () => { useAgentSetupStore.setState({ claude: { ...signedOut, status: 'signed-in' } as typeof signedOut }); });
  expect(view.querySelector('[data-testid="onboarding-try-it"]')).toBeNull();
  await act(async () => { view.querySelector<HTMLButtonElement>('[data-testid="onboarding-import-blank"]')?.click(); });
  expect(drafts).toBe(1);
  await act(async () => { useAgentSetupStore.setState({ claude: signedOut }); useAgentAppsStore.setState({ rows: [] }); });
});
