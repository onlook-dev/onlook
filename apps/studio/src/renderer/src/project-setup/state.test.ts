import { describe, expect, it } from 'bun:test';
import type { ProjectSetupSnapshot } from '@studio/events';
import { setupFailure, setupHeader, setupSteps } from './state.js';
import { setupSnapshot, twoServerSetup } from './fixtures.test-support.js';

describe('the setup header', () => {
  it('gives an unverified script a tone only while it runs or once it fails, and invents no fourth ink', () => {
    const tones: Record<ProjectSetupSnapshot['state'], unknown> = {
      idle: null, preparing: 'working', installing: 'working', starting: 'working',
      running: null, stopping: null, failed: 'waiting',
    };
    for (const [state, tone] of Object.entries(tones)) {
      const snapshot = setupSnapshot(state as ProjectSetupSnapshot['state']);
      expect(setupHeader(snapshot, false).tone).toBe(tone as never);
    }
  });

  it('says the verified script works whether or not the project is running now', () => {
    for (const state of ['idle', 'running', 'stopping'] as const) {
      const snapshot = setupSnapshot(state);
      snapshot.verified = snapshot.saved;
      expect(setupHeader(snapshot, false)).toMatchObject({ headline: 'projectSetup.state.verified', tone: 'done', detail: null });
    }
  });

  it('separates a never-verified script from one whose previous revision was verified', () => {
    const never = setupSnapshot();
    expect(setupHeader(never, false).headline).toBe('projectSetup.state.unverified');
    expect(setupHeader(never, false).detail).toBe('projectSetup.unverified');

    const superseded = setupSnapshot();
    superseded.verified = { ...superseded.saved!, revision: 'older' };
    expect(setupHeader(superseded, false).detail).toBe('projectSetup.previousVerified');

    const current = setupSnapshot();
    current.verified = current.saved;
    expect(setupHeader(current, false).headline).toBe('projectSetup.state.verified');
    expect(setupHeader(current, false).detail).toBeNull();
  });

  it('reports the empty, loading and unreadable cases without a dot', () => {
    const empty = setupHeader({ saved: null, verified: null, state: 'idle', failure: null }, false);
    expect(empty).toEqual({ state: 'empty', tone: null, headline: 'projectSetup.noScript', detail: 'projectSetup.empty' });
    expect(setupHeader(null, false)).toEqual({ state: 'loading', tone: null, headline: 'projectSetup.loading', detail: null });
    expect(setupHeader(null, true)).toEqual({ state: 'unavailable', tone: null, headline: 'projectSetup.unavailable', detail: null });
  });

  it('publishes the snapshot state itself, so a walk never reads a sentence', () => {
    for (const state of ['idle', 'preparing', 'installing', 'starting', 'running', 'stopping', 'failed'] as const) {
      expect(setupHeader(setupSnapshot(state), false).state).toBe(state);
    }
  });
});

describe('which failure the surface believes', () => {
  it('drops a failure the current saved revision never produced', () => {
    const snapshot = setupSnapshot('failed');
    snapshot.failure!.revision = 'saved-0';
    expect(setupFailure(snapshot)).toBeNull();
    expect(setupSteps(snapshot).map((step) => step.tone)).toEqual([null, null, null]);
  });

  it('drops the previous run\'s failure while the next run is in flight', () => {
    for (const state of ['preparing', 'installing', 'starting', 'stopping'] as const) {
      const snapshot = setupSnapshot(state);
      snapshot.failure = setupSnapshot('failed').failure;
      expect(setupFailure(snapshot), state).toBeNull();
    }
    expect(setupFailure(setupSnapshot('failed'))).not.toBeNull();
  });
});

describe('the step sequence', () => {
  it('walks preparation, installation and every server in saved order', () => {
    expect(setupSteps(twoServerSetup()).map((step) => step.id)).toEqual(['prepare', 'install', 'web', 'api']);
  });

  it('marks what has passed, what is running and what has not been reached', () => {
    expect(setupSteps(twoServerSetup('installing')).map((step) => step.tone)).toEqual(['done', 'working', null, null]);
    expect(setupSteps(twoServerSetup('preparing')).map((step) => step.tone)).toEqual(['working', null, null, null]);
    expect(setupSteps(twoServerSetup('starting')).map((step) => step.tone)).toEqual(['done', 'done', 'working', 'working']);
    expect(setupSteps(twoServerSetup('running')).map((step) => step.tone)).toEqual(['done', 'done', 'done', 'done']);
    expect(setupSteps(twoServerSetup()).map((step) => step.tone)).toEqual([null, null, null, null]);
  });

  it('points a failure at the one server that failed, leaving its peer unreached', () => {
    const snapshot = twoServerSetup('failed');
    snapshot.failure = { revision: 'saved-1', stage: 'start', serverId: 'api', command: 'bun start', reason: 'port busy', outputTail: '', elapsedMs: 10 };
    expect(setupSteps(snapshot).map((step) => step.tone)).toEqual(['done', 'done', null, 'waiting']);
  });

  it('marks an install failure on installation, with preparation already passed', () => {
    expect(setupSteps(twoServerSetup('failed')).map((step) => step.tone)).toEqual(['done', 'waiting', null, null]);
  });

  it('marks a preparation failure on the first step, reaching nothing after it', () => {
    const snapshot = twoServerSetup('failed');
    snapshot.failure = { ...snapshot.failure!, stage: 'prepare', command: 'corepack enable' };
    expect(setupSteps(snapshot).map((step) => step.tone)).toEqual(['waiting', null, null, null]);
  });

  it('marks every server when the failure names none of them', () => {
    const snapshot = twoServerSetup('failed');
    snapshot.failure = { ...snapshot.failure!, stage: 'ready', serverId: 'renamed-since' };
    expect(setupSteps(snapshot).map((step) => step.tone)).toEqual(['done', 'done', 'waiting', 'waiting']);
  });

  it('keeps a partial start honest: the server that failed stays flagged while the project runs', () => {
    const snapshot = twoServerSetup('running');
    snapshot.failure = { revision: 'saved-1', stage: 'start', serverId: 'api', command: 'bun start', reason: 'port busy', outputTail: '', elapsedMs: 10 };
    expect(setupSteps(snapshot).map((step) => step.tone)).toEqual(['done', 'done', 'done', 'waiting']);
  });

  it('walks the same steps while stopping as while starting', () => {
    expect(setupSteps(twoServerSetup('stopping')).map((step) => step.tone)).toEqual(['done', 'done', 'working', 'working']);
  });

  it('carries each step its command and its own label', () => {
    const steps = setupSteps(twoServerSetup('running'));
    expect(steps[0]).toMatchObject({ id: 'prepare', script: 'corepack enable' });
    expect(steps[3]).toMatchObject({ id: 'api', script: 'bun start', server: { cwd: 'apps/api', port: 3001 } });
  });

  it('has no steps to walk when nothing is saved', () => {
    expect(setupSteps({ saved: null, verified: null, state: 'idle', failure: null })).toEqual([]);
  });
});
