import { describe, expect, it } from 'bun:test';
import { createTabIdle } from './idle.js';

function rig() {
  const calls: string[] = [];
  const state = { eligible: true, refuses: false, refusesDiscard: false, refusesReload: false, refusesThaw: false };
  const idle = createTabIdle({
    canSleep: () => state.eligible,
    frames: async (discarded) => {
      calls.push(discarded ? 'discard' : 'reload');
      if (discarded ? state.refusesDiscard : state.refusesReload) throw new Error('Frames refused');
    },
    lifecycle: async (value) => {
      calls.push(value);
      if (state.refuses && value === 'frozen') throw new Error('CDP refused');
      if (state.refusesThaw && value === 'active') throw new Error('Thaw refused');
    },
    fallback: () => { calls.push('teardown'); },
  });
  return { idle, calls, state };
}

function deferred() {
  let resolve = (): void => {};
  let reject = (_error: Error): void => {};
  const promise = new Promise<void>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve: () => { resolve(); }, reject: (error: Error) => { reject(error); } };
}

describe('idle project shell (ONL-2894)', () => {
  it('discards guests before freezing and resumes before remounting them', async () => {
    const subject = rig();
    await subject.idle.sleep();
    expect(subject.calls).toEqual(['discard', 'frozen']);
    await subject.idle.wake();
    expect(subject.calls).toEqual(['discard', 'frozen', 'active', 'reload']);
  });

  it('falls back to teardown when CDP refuses a quiet tab', async () => {
    const subject = rig();
    subject.state.refuses = true;
    await subject.idle.sleep();
    expect(subject.calls).toEqual(['discard', 'frozen', 'teardown']);
  });

  it('refuses all work on a busy, active, or closed tab', async () => {
    const subject = rig();
    subject.state.eligible = false;
    await subject.idle.sleep();
    expect(subject.calls).toEqual([]);
  });

  it('cancels a freeze when activation overtakes guest discard', async () => {
    let acknowledge!: () => void;
    const calls: string[] = [];
    const idle = createTabIdle({
      canSleep: () => true,
      frames: (discarded) => {
        calls.push(discarded ? 'discard' : 'reload');
        return discarded ? new Promise<void>(resolve => { acknowledge = resolve; }) : Promise.resolve();
      },
      lifecycle: async (value) => { calls.push(value); },
      fallback: () => { calls.push('teardown'); },
    });
    const sleeping = idle.sleep();
    await Promise.resolve();
    const waking = idle.wake();
    acknowledge();
    await Promise.all([sleeping, waking]);
    expect(calls).toEqual(['discard', 'reload']);
  });

  it('thaws a freeze already in flight before activation completes', async () => {
    let freeze!: () => void;
    const calls: string[] = [];
    const idle = createTabIdle({
      canSleep: () => true,
      frames: async (discarded) => { calls.push(discarded ? 'discard' : 'reload'); },
      lifecycle: async (value) => {
        calls.push(value);
        if (value === 'frozen') await new Promise<void>(resolve => { freeze = resolve; });
      },
      fallback: () => { calls.push('teardown'); },
    });
    const sleeping = idle.sleep();
    await Promise.resolve();
    await Promise.resolve();
    const waking = idle.wake();
    freeze();
    await Promise.all([sleeping, waking]);
    expect(calls).toEqual(['discard', 'frozen', 'active', 'reload']);
  });

  it('never takes the destructive fallback after the tab becomes busy', async () => {
    const subject = rig();
    subject.state.refuses = true;
    const sleeping = subject.idle.sleep();
    await Promise.resolve();
    subject.state.eligible = false;
    await sleeping;
    expect(subject.calls).not.toContain('teardown');
    expect(subject.calls.at(-1)).toBe('reload');
  });

  it('cancels queued sleeps synchronously when wake takes ownership', async () => {
    const { idle, calls } = rig();
    const first = idle.sleep();
    const second = idle.sleep();
    const waking = idle.wake();
    await Promise.all([first, second, waking]);
    await idle.sleep();
    expect(calls).toEqual([]);
  });

  it('coalesces repeated sleep requests for the same operation owner', async () => {
    const { idle, calls } = rig();
    await Promise.all([idle.sleep(), idle.sleep()]);
    await idle.sleep();
    expect(calls).toEqual(['discard', 'frozen']);
    await idle.wake();
    expect(calls).toEqual(['discard', 'frozen', 'active', 'reload']);
  });

  it('remounts without freezing when eligibility is lost during discard', async () => {
    const discarding = deferred();
    const discarded = deferred();
    const calls: string[] = [];
    let eligible = true;
    const idle = createTabIdle({
      canSleep: () => eligible,
      frames: async (discard) => {
        calls.push(discard ? 'discard' : 'reload');
        if (discard) {
          discarding.resolve();
          await discarded.promise;
        }
      },
      lifecycle: async (phase) => { calls.push(phase); },
      fallback: () => { calls.push('teardown'); },
    });
    const sleeping = idle.sleep();
    await discarding.promise;
    eligible = false;
    discarded.resolve();
    await sleeping;
    expect(calls).toEqual(['discard', 'reload']);
  });

  it.each(['discard', 'freeze'] as const)('recovers a failed %s after wake takes ownership instead of falling back', async (failure) => {
    const started = deferred();
    const failed = deferred();
    const calls: string[] = [];
    const idle = createTabIdle({
      canSleep: () => true,
      frames: async (discard) => {
        calls.push(discard ? 'discard' : 'reload');
        if (discard && failure === 'discard') {
          started.resolve();
          await failed.promise;
        }
      },
      lifecycle: async (phase) => {
        calls.push(phase);
        if (phase === 'frozen' && failure === 'freeze') {
          started.resolve();
          await failed.promise;
        }
      },
      fallback: () => { calls.push('teardown'); },
    });
    const sleeping = idle.sleep();
    await started.promise;
    const waking = idle.wake();
    failed.reject(new Error('Operation refused'));
    await Promise.all([sleeping, waking]);
    expect(calls).toEqual(failure === 'discard' ? ['discard', 'active', 'reload'] : ['discard', 'frozen', 'active', 'reload']);
  });

  it('shares a serialized thaw and remount across rapid wake requests', async () => {
    const activating = deferred();
    const active = deferred();
    const calls: string[] = [];
    const idle = createTabIdle({
      canSleep: () => true,
      frames: async (discard) => { calls.push(discard ? 'discard' : 'reload'); },
      lifecycle: async (phase) => {
        calls.push(phase);
        if (phase === 'active') {
          activating.resolve();
          await active.promise;
        }
      },
      fallback: () => { calls.push('teardown'); },
    });
    await idle.sleep();
    const first = idle.wake();
    await activating.promise;
    const second = idle.wake();
    const third = idle.wake();
    expect(calls).toEqual(['discard', 'frozen', 'active']);
    active.resolve();
    await Promise.all([first, second, third]);
    expect(calls).toEqual(['discard', 'frozen', 'active', 'reload']);
  });

  it('retries a failed thaw before remounting on the next wake', async () => {
    const { idle, state, calls } = rig();
    await idle.sleep();
    state.refusesThaw = true;
    await expect(idle.wake()).rejects.toThrow('Thaw refused');
    expect(calls).toEqual(['discard', 'frozen', 'active']);
    state.refusesThaw = false;
    await idle.wake();
    expect(calls).toEqual(['discard', 'frozen', 'active', 'active', 'reload']);
  });

  it('runs later sleeps after a thaw error instead of inheriting its rejection', async () => {
    const { idle, state, calls } = rig();
    await idle.sleep();
    state.refusesThaw = true;
    const waking = idle.wake();
    const laterSleep = idle.sleep();
    await expect(waking).rejects.toThrow('Thaw refused');
    await laterSleep;
    await idle.sleep();
    expect(calls).toEqual(['discard', 'frozen', 'active']);
    state.refusesThaw = false;
    await idle.wake();
    expect(calls).toEqual(['discard', 'frozen', 'active', 'active', 'reload']);
  });

  it('retries a failed remount without repeating the completed thaw', async () => {
    const { idle, state, calls } = rig();
    await idle.sleep();
    state.refusesReload = true;
    await expect(idle.wake()).rejects.toThrow('Frames refused');
    state.refusesReload = false;
    await idle.wake();
    expect(calls).toEqual(['discard', 'frozen', 'active', 'reload', 'reload']);
  });

  it.each(['discard', 'freeze'] as const)('retires after an eligible %s failure and never restarts or thaws the retired owner', async (failure) => {
    const { idle, state, calls } = rig();
    state.refusesDiscard = failure === 'discard';
    state.refuses = failure === 'freeze';
    await idle.sleep();
    state.refusesDiscard = false;
    state.refuses = false;
    await idle.sleep();
    await idle.wake();
    await idle.wake();
    expect(calls).toEqual(failure === 'discard' ? ['discard', 'teardown'] : ['discard', 'frozen', 'teardown']);
  });
});
