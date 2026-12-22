import { afterEach, beforeEach, describe, expect, it, jest } from 'bun:test';
import type { AgentAppRow } from '@studio/events';
import '../testing/dom.js';
import { mountHook } from '../testing/mountHook.js';
import { connectProgress } from '../agent-setup/ConnectStep.js';
import { agentAppsProgress, NOT_WORKING_AFTER_MS, useNotWorkingShown, type SetupProgress } from './notWorking.js';

describe('when the Not working link shows on a setup step', () => {
  beforeEach(() => { jest.useFakeTimers(); });
  afterEach(() => { jest.useRealTimers(); });

  const mount = (progress: SetupProgress) => mountHook((given: SetupProgress) => useNotWorkingShown(given), progress);

  it('stays hidden on a clean first view however long it lasts', async () => {
    const hook = await mount('clean');
    await hook.settle(() => { jest.advanceTimersByTime(NOT_WORKING_AFTER_MS * 2); });
    expect(hook.current).toBe(false);
    await hook.unmount();
  });

  it('shows as soon as a try fails, and stays once it worked after all', async () => {
    const hook = await mount('clean');
    await hook.rerender('failed');
    expect(hook.current).toBe(true);
    await hook.rerender('done');
    expect(hook.current).toBe(true);
    await hook.unmount();
  });

  it('shows once a try has gone unfinished for the wait, even if it reads clean again', async () => {
    const hook = await mount('clean');
    await hook.rerender('started');
    await hook.rerender('clean');
    await hook.settle(() => { jest.advanceTimersByTime(NOT_WORKING_AFTER_MS - 1); });
    expect(hook.current).toBe(false);
    await hook.settle(() => { jest.advanceTimersByTime(1); });
    expect(hook.current).toBe(true);
    await hook.unmount();
  });

  it('stays hidden when the try works inside the wait', async () => {
    const fresh = await mount('clean');
    await fresh.rerender('started');
    await fresh.rerender('done');
    await fresh.settle(() => { jest.advanceTimersByTime(NOT_WORKING_AFTER_MS * 2); });
    expect(fresh.current).toBe(false);
    await fresh.unmount();
  });

  it('shows at once on coming back to a step whose try is unfinished', async () => {
    const hook = await mount('started');
    expect(hook.current).toBe(true);
    await hook.unmount();
  });
});

describe('what each step counts as trying, failing and working', () => {
  it('reads the subscriptions from their tiles', () => {
    const tile = (state: 'idle' | 'signing-in' | 'not-signed-in' | 'signed-in' | 'cannot-connect') => ({ kind: 'harness' as const, harness: 'claude' as const, state });
    expect(connectProgress([tile('idle'), tile('idle')])).toBe('clean');
    expect(connectProgress([tile('signing-in'), tile('idle')])).toBe('started');
    expect(connectProgress([tile('not-signed-in'), tile('idle')])).toBe('started');
    expect(connectProgress([tile('cannot-connect'), tile('signed-in')])).toBe('failed');
    expect(connectProgress([tile('signed-in'), tile('idle')])).toBe('done');
  });

  it('reads the agent apps from their rows', () => {
    const row: AgentAppRow = { id: 'claude-code', isInstalled: true, entry: 'none' };
    const quiet = { rows: [row], isCloudOn: false, busy: [], failures: {}, signIns: {}, reached: [], arrived: [], connecting: [], copied: null, connectedHere: [], hasAnyCalled: false };
    expect(agentAppsProgress(quiet)).toBe('clean');
    expect(agentAppsProgress({ ...quiet, busy: ['claude-code'] })).toBe('started');
    expect(agentAppsProgress({ ...quiet, copied: 'codex' })).toBe('started');
    expect(agentAppsProgress({ ...quiet, failures: { 'claude-code': 'cli-failed' } })).toBe('failed');
    expect(agentAppsProgress({ ...quiet, arrived: ['claude-code'] })).toBe('done');
  });
});
