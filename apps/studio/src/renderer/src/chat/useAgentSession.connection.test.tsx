import '../testing/dom.js';
import { describe, expect, it } from 'bun:test';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { AgentConnection, AgentSnapshot, AgentSnapshotRequest, StudioBridge, StudioEvent, TabPresenceFacts } from '@studio/events';
import { deferred, installBridge } from '../testing/bridge.js';
import { useAgentSession, type AgentSessionHandle } from './useAgentSession.js';

function snapshot(sessionId: string, harness: 'claude' | 'codex'): AgentSnapshot {
  return { sessionId, cwd: '/project', events: [], isStreaming: false, midTurn: 'steer', lastSeq: 0, connection: { status: 'ok', harness } };
}

const presenceFacts = (isShown: boolean, isOnScreen = isShown): TabPresenceFacts => ({ isOnScreen, isShown });

async function mountSession(presenceRead: Promise<TabPresenceFacts> = Promise.resolve(presenceFacts(true))) {
  const initial = deferred<AgentSnapshot>();
  const probe = deferred<AgentConnection>();
  const reads: ReturnType<typeof deferred<AgentSnapshot>>[] = [];
  const requests: AgentSnapshotRequest[] = [];
  let announce!: Parameters<StudioBridge['onAgentSession']>[0];
  let connect!: Parameters<StudioBridge['onAgentConnection']>[0];
  let tell!: Parameters<StudioBridge['onAgentState']>[0];
  let emit!: Parameters<StudioBridge['onAgentEvent']>[0];
  let show!: Parameters<StudioBridge['onTabOnScreen']>[0];
  let handle!: AgentSessionHandle;
  installBridge({
    tabOnScreen: () => presenceRead,
    onTabOnScreen: (listen) => { show = listen; return () => {}; },
    onAgentEvent: (listen) => { emit = listen; return () => {}; },
    onAgentState: (listen) => { tell = listen; return () => {}; },
    onAgentSession: (listen) => { announce = listen; return () => {}; },
    onAgentConnection: (listen) => { connect = listen; return () => {}; },
    agentProbe: () => probe.promise,
    telemetryEvent: () => {},
    agentSnapshot: (request) => {
      requests.push(request ?? {});
      if (reads.length === 0) {
        reads.push(initial);
        return initial.promise;
      }
      const reply = deferred<AgentSnapshot>();
      reads.push(reply);
      return reply.promise;
    },
  });
  function Session() {
    handle = useAgentSession('/project');
    return null;
  }
  const root = createRoot(document.createElement('div'));
  await act(async () => root.render(<Session />));
  return { initial, probe, reads, requests, announce, connect, tell, emit, show, current: () => handle, close: () => act(async () => root.unmount()) };
}

function streamEvent(seq: number, delta = '', sessionId = 'session'): StudioEvent {
  const base = { sessionId, seq, eventId: `${sessionId}-${seq}`, ts: 1000 };
  return seq === 1 ? { ...base, type: 'text.start', blockId: 'reply' } : { ...base, type: 'text.delta', blockId: 'reply', delta };
}

it('hears a chat that failed to load from the first read or from main, for this Project only', async () => {
  const session = await mountSession();
  const state = { isStreaming: false, midTurn: 'steer' as const, cwd: '/project' };
  try {
    await act(async () => session.initial.settle({ ...snapshot('', 'claude'), sessionId: undefined, cwd: undefined, unloadedChatCwd: '/project' }));
    expect(session.current().isChatUnloaded).toBe(true);
    await act(async () => session.tell(state));
    expect(session.current().isChatUnloaded).toBe(false);
    await act(async () => session.tell({ ...state, unloadedChatCwd: '/project' }));
    expect(session.current().isChatUnloaded).toBe(true);
    await act(async () => session.tell({ ...state, cwd: '/other', unloadedChatCwd: '/other' }));
    expect(session.current().isChatUnloaded).toBe(false);
  } finally { await session.close(); }
});

describe('owned transcript reads', () => {
  it('shares initial-prefix recovery with a same-session announcement', async () => {
    const session = await mountSession();
    try {
      await act(async () => session.initial.settle(snapshot('session', 'codex')));
      await act(async () => session.emit(streamEvent(4, 'C')));
      await act(async () => session.announce({ sessionId: 'session', cwd: '/project' }));
      await act(async () => session.emit(streamEvent(5, 'D')));
      expect(session.requests).toEqual([{ sinceSeq: 0 }, { sinceSeq: 0 }]);
      expect(session.current().state.lastSeq).toBe(0);
      expect(session.current().state.items).toEqual([]);
      await act(async () => session.reads[1]!.settle({ ...snapshot('session', 'codex'), events: [streamEvent(1), streamEvent(2, 'A'), streamEvent(3, 'B'), streamEvent(4, 'C')], lastSeq: 4 }));
      expect(session.current().state.items[0]).toMatchObject({ text: 'ABCD' });
      expect(session.current().state.lastSeq).toBe(5);
      expect(session.requests.length).toBe(2);
    } finally { await session.close(); }
  });

  it('repairs a gap before a live overlapping suffix reaches the transcript', async () => {
    const session = await mountSession();
    try {
      await act(async () => session.initial.settle({ ...snapshot('session', 'codex'), events: [streamEvent(1)], lastSeq: 1 }));
      await act(async () => { session.emit(streamEvent(3, 'B')); session.emit(streamEvent(4, 'C')); });
      expect(session.requests).toEqual([{ sinceSeq: 0 }, { sinceSeq: 1 }]);
      expect(session.current().state.lastSeq).toBe(1);
      await act(async () => session.emit(streamEvent(5, 'D')));
      await act(async () => session.reads[1]!.settle({ ...snapshot('session', 'codex'), events: [streamEvent(2, 'A'), streamEvent(3, 'B')], lastSeq: 3 }));
      expect(session.current().state.items[0]).toMatchObject({ text: 'ABCD' });
      expect(session.current().state.lastSeq).toBe(5);
      expect(session.requests.length).toBe(2);
    } finally { await session.close(); }
  });

  it('reads again when another live gap arrives beyond the snapshot watermark', async () => {
    const session = await mountSession();
    try {
      await act(async () => session.initial.settle({ ...snapshot('session', 'codex'), events: [streamEvent(1)], lastSeq: 1 }));
      await act(async () => session.emit(streamEvent(3, 'B')));
      await act(async () => session.emit(streamEvent(5, 'D')));
      await act(async () => session.reads[1]!.settle({ ...snapshot('session', 'codex'), events: [streamEvent(2, 'A'), streamEvent(3, 'B')], lastSeq: 3 }));
      expect(session.requests).toEqual([{ sinceSeq: 0 }, { sinceSeq: 1 }, { sinceSeq: 3 }]);
      expect(session.current().state.items[0]).toMatchObject({ text: 'AB' });
      await act(async () => session.emit(streamEvent(4, 'C')));
      await act(async () => session.reads[2]!.settle({ ...snapshot('session', 'codex'), events: [streamEvent(4, 'C'), streamEvent(5, 'D')], lastSeq: 5 }));
      expect(session.current().state.items[0]).toMatchObject({ text: 'ABCD' });
      expect(session.current().state.lastSeq).toBe(5);
      expect(session.requests.length).toBe(3);
    } finally { await session.close(); }
  });

  it('releases a rejected gap read and ignores a delayed answer after a reset', async () => {
    const session = await mountSession();
    try {
      await act(async () => session.initial.settle({ ...snapshot('session', 'codex'), events: [streamEvent(1)], lastSeq: 1 }));
      await act(async () => session.emit(streamEvent(3, 'B')));
      await act(async () => session.reads[1]!.refuse(new Error('Snapshot unavailable')));
      await act(async () => session.emit(streamEvent(4, 'C')));
      expect(session.current().state.items[0]).toMatchObject({ text: 'BC' });
      expect(session.requests.length).toBe(2);
      await act(async () => session.emit(streamEvent(6, 'E')));
      await act(async () => session.announce({ sessionId: 'new', cwd: '/project' }));
      await act(async () => session.reads[2]!.settle({ ...snapshot('session', 'codex'), events: [streamEvent(5, 'D'), streamEvent(6, 'E')], lastSeq: 6 }));
      await act(async () => session.reads[3]!.settle({ ...snapshot('new', 'claude'), events: [streamEvent(1, '', 'new'), streamEvent(2, 'New reply', 'new')], lastSeq: 2 }));
      expect(session.current().announcedSessionId).toBe('new');
      expect(session.current().state.items[0]).toMatchObject({ text: 'New reply' });
    } finally { await session.close(); }
  });
});

it.each(['document', 'host'] as const)('defers a %s-hidden transcript and catches up in order once shown', async (signal) => {
  let hidden = signal === 'document';
  let reads = 0;
  let nextFrame = 0;
  const frames = new Map<number, FrameRequestCallback>();
  const ownHidden = Object.getOwnPropertyDescriptor(document, 'hidden');
  const originalFrame = globalThis.requestAnimationFrame;
  const originalCancel = globalThis.cancelAnimationFrame;
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
  globalThis.requestAnimationFrame = callback => { frames.set(++nextFrame, callback); return nextFrame; };
  globalThis.cancelAnimationFrame = id => { frames.delete(id); };
  const session = await mountSession(Promise.resolve(presenceFacts(signal !== 'host')));
  try {
    const first = { type: 'text.start' as const, blockId: 'reply', sessionId: 'session', seq: 1, eventId: 'start', ts: 1000 };
    await act(async () => session.initial.settle({ ...snapshot('session', 'codex'), events: [first], lastSeq: 1 }));
    await act(async () => {
      for (let seq = 2; seq <= 1201; seq += 1) {
        session.emit({ ...first, type: 'text.delta', seq, eventId: `delta-${seq}`, get delta() { reads += 1; return 'word '; } });
      }
    });
    expect(reads).toBe(0);
    expect(frames.size).toBe(0);
    expect(session.current().state.items).toEqual([]);
    hidden = false;
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      session.show(presenceFacts(true));
      for (const callback of [...frames.values()]) callback(0);
    });
    expect(reads).toBe(1200);
    expect(session.current().state.lastSeq).toBe(1201);
    expect(session.current().state.items[0]).toMatchObject({ kind: 'assistant-text', text: 'word '.repeat(1200) });
  } finally {
    await session.close();
    if (ownHidden) Object.defineProperty(document, 'hidden', ownHidden);
    else Reflect.deleteProperty(document, 'hidden');
    globalThis.requestAnimationFrame = originalFrame;
    globalThis.cancelAnimationFrame = originalCancel;
  }
});

it('keeps a host-hidden tab paused when an older shown read answers, then ignores a late event after cleanup', async () => {
  const presence = deferred<TabPresenceFacts>();
  const session = await mountSession(presence.promise);
  let reads = 0;
  const event = { ...streamEvent(2), get delta() { reads += 1; return 'Held'; } };
  try {
    await act(async () => session.show(presenceFacts(false)));
    await act(async () => session.initial.settle({ ...snapshot('session', 'codex'), events: [streamEvent(1)], lastSeq: 1 }));
    await act(async () => session.emit(event));
    expect(reads).toBe(0);
    await act(async () => presence.settle(presenceFacts(true)));
    expect(reads).toBe(0);
    expect(session.current().state.items).toEqual([]);
    await act(async () => session.show(presenceFacts(true)));
    expect(session.current().state.items[0]).toMatchObject({ text: 'Held' });
  } finally { await session.close(); }
  const before = reads;
  await act(async () => session.show(presenceFacts(true)));
  expect(reads).toBe(before);
});

it('ignores a shown presence answer after cleanup', async () => {
  const presence = deferred<TabPresenceFacts>();
  const session = await mountSession(presence.promise);
  let reads = 0;
  await act(async () => session.show(presenceFacts(false)));
  await act(async () => session.initial.settle({ ...snapshot('session', 'codex'), events: [streamEvent(1), { ...streamEvent(2), get delta() { reads += 1; return 'Late'; } }], lastSeq: 2 }));
  await session.close();
  await act(async () => presence.settle(presenceFacts(true)));
  expect(reads).toBe(0);
});

it('keeps streaming into a Tab its window still draws while another app holds focus (ONL-3440)', async () => {
  const session = await mountSession(Promise.resolve(presenceFacts(true)));
  try {
    await act(async () => session.initial.settle({ ...snapshot('session', 'codex'), events: [streamEvent(1)], lastSeq: 1 }));
    await act(async () => session.show({ isOnScreen: false, isShown: true }));
    await act(async () => session.emit(streamEvent(2, 'Watched')));
    expect(session.current().state.items[0]).toMatchObject({ text: 'Watched' });
  } finally { await session.close(); }
});

it('cancels a pending visible flush on a host tab switch and ignores its stale callbacks', async () => {
  let nextFrame = 0;
  let nextTimer = 0;
  let reads = 0;
  const frames = new Map<number, FrameRequestCallback>();
  const timers = new Map<ReturnType<typeof setTimeout>, () => void>();
  const originalFrame = globalThis.requestAnimationFrame;
  const originalCancel = globalThis.cancelAnimationFrame;
  const originalTimeout = globalThis.setTimeout;
  const originalClear = globalThis.clearTimeout;
  globalThis.requestAnimationFrame = callback => { frames.set(++nextFrame, callback); return nextFrame; };
  globalThis.cancelAnimationFrame = id => { frames.delete(id); };
  globalThis.setTimeout = ((callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
    if (delay !== 50) return originalTimeout(callback, delay, ...args);
    const id = --nextTimer as unknown as ReturnType<typeof setTimeout>;
    timers.set(id, () => callback(...args));
    return id;
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((id: Parameters<typeof clearTimeout>[0]) => {
    if (!timers.delete(id as unknown as ReturnType<typeof setTimeout>)) originalClear(id);
  }) as typeof clearTimeout;
  let mounted: Awaited<ReturnType<typeof mountSession>> | undefined;
  try {
    const session = await mountSession();
    mounted = session;
    await act(async () => session.initial.settle({ ...snapshot('session', 'codex'), events: [streamEvent(1)], lastSeq: 1 }));
    await act(async () => [...frames.values()].forEach(callback => callback(0)));
    await act(async () => session.emit({ ...streamEvent(2), get delta() { reads += 1; return 'Held'; } }));
    const stale = [...frames.values()];
    const staleTimers = [...timers.values()];
    const scheduled = { frames: [...frames.keys()], timers: [...timers.keys()] };
    await act(async () => session.show(presenceFacts(true)));
    expect({ frames: [...frames.keys()], timers: [...timers.keys()] }).toEqual(scheduled);
    await act(async () => session.show(presenceFacts(false)));
    await act(async () => { stale.forEach(callback => callback(0)); staleTimers.forEach(callback => callback()); });
    expect(reads).toBe(0);
    expect(frames.size).toBe(0);
    expect(timers.size).toBe(0);
    await act(async () => {
      session.show(presenceFacts(true));
      stale.forEach(callback => callback(0));
      staleTimers.forEach(callback => callback());
    });
    expect(reads).toBe(0);
    await act(async () => [...timers.values()].forEach(callback => callback()));
    expect(reads).toBe(1);
    expect(frames.size).toBe(0);
    expect(timers.size).toBe(0);
    expect(session.current().state.items[0]).toMatchObject({ text: 'Held' });
  } finally {
    try { await mounted?.close(); }
    finally {
      globalThis.requestAnimationFrame = originalFrame;
      globalThis.cancelAnimationFrame = originalCancel;
      globalThis.setTimeout = originalTimeout;
      globalThis.clearTimeout = originalClear;
    }
  }
});

/** Rows wait behind a transcript read, so an unanswered one must not hold them: past its bound the read completes with nothing (ONL-3440). */
it('releases rows held behind a transcript read that is never answered', async () => {
  const originalTimeout = globalThis.setTimeout;
  let release: (() => void) | undefined;
  globalThis.setTimeout = ((callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
    if (delay !== 2_000) return originalTimeout(callback, delay, ...args);
    release = () => callback(...args);
    return -1 as unknown as ReturnType<typeof setTimeout>;
  }) as typeof setTimeout;
  let session: Awaited<ReturnType<typeof mountSession>> | undefined;
  try {
    session = await mountSession(Promise.resolve(presenceFacts(true)));
    await act(async () => session!.initial.settle({ ...snapshot('session', 'codex'), events: [streamEvent(1)], lastSeq: 1 }));
    // The announced session's own read is never answered, so its rows wait behind it.
    await act(async () => session!.announce({ sessionId: 'next', cwd: '/project' }));
    await act(async () => session!.emit(streamEvent(2, 'Waiting', 'next')));
    expect(session.current().state.items).toEqual([]);
    expect(release).toBeDefined();
    await act(async () => {
      release?.();
      await new Promise<void>(settle => { originalTimeout(settle, 80); });
    });
    expect(session.current().state.lastSeq).toBe(2);
  } finally {
    globalThis.setTimeout = originalTimeout;
    await session?.close();
  }
});

/** A refusal must leave the transcript flushing: a held one would freeze Project Chat on a signal nobody can see (ONL-3440). */
it('keeps the transcript live when the presence read is refused, and still pauses on a later hidden push', async () => {
  const presence = deferred<TabPresenceFacts>();
  const session = await mountSession(presence.promise);
  let reads = 0;
  try {
    await act(async () => presence.refuse(new Error('Presence unavailable')));
    await act(async () => session.initial.settle({ ...snapshot('session', 'codex'), events: [streamEvent(1), streamEvent(2, 'Ready')], lastSeq: 2 }));
    expect(session.current().state.items[0]).toMatchObject({ text: 'Ready' });
    await act(async () => session.show(presenceFacts(false)));
    await act(async () => session.emit({ ...streamEvent(3), get delta() { reads += 1; return 'Held'; } }));
    expect(reads).toBe(0);
    await act(async () => session.show(presenceFacts(true)));
    expect(session.current().state.items[0]).toMatchObject({ text: 'ReadyHeld' });
  } finally { await session.close(); }
});

describe('announced session connection', () => {
  it('shares an in-flight snapshot across repeated announcements of the same session', async () => {
    const session = await mountSession();
    try {
      await act(async () => session.announce({ sessionId: 'new', cwd: '/project' }));
      await act(async () => session.announce({ sessionId: 'new', cwd: '/project' }));
      expect(session.reads.length).toBe(2);
      await act(async () => session.reads[1]!.settle(snapshot('new', 'claude')));
      expect(session.current().connection).toEqual({ status: 'ok', harness: 'claude' });
    } finally { await session.close(); }
  });

  it('uses the new agent snapshot before its first turn without a connection broadcast', async () => {
    const session = await mountSession();
    try {
      await act(async () => session.initial.settle(snapshot('old', 'codex')));
      await act(async () => session.announce({ cwd: '/project' }));
      await act(async () => session.announce({ sessionId: 'new', cwd: '/project' }));
      await act(async () => session.reads[1]!.settle(snapshot('new', 'claude')));
      expect(session.current().announcedSessionId).toBe('new');
      expect(session.current().state.harnessId).toBeUndefined();
      expect(session.current().connection).toEqual({ status: 'ok', harness: 'claude' });
    } finally { await session.close(); }
  });

  it('does not replace a newer connection broadcast with a delayed snapshot', async () => {
    const session = await mountSession();
    try {
      await act(async () => session.initial.settle(snapshot('old', 'codex')));
      await act(async () => session.announce({ sessionId: 'new', cwd: '/project' }));
      await act(async () => session.connect({ status: 'ok', harness: 'codex' }));
      await act(async () => session.reads[1]!.settle(snapshot('new', 'claude')));
      expect(session.current().connection).toEqual({ status: 'ok', harness: 'codex' });
    } finally { await session.close(); }
  });

  it('ignores an old announcement answer after another session or a stop', async () => {
    for (const destination of ['latest', undefined]) {
      const session = await mountSession();
      try {
        await act(async () => session.initial.settle(snapshot('old', 'codex')));
        await act(async () => session.announce({ sessionId: 'new', cwd: '/project' }));
        await act(async () => session.announce({ sessionId: destination, cwd: '/project' }));
        await act(async () => session.reads[1]!.settle(snapshot('new', 'claude')));
        expect(session.current().connection).toEqual({ status: 'ok', harness: 'codex' });
      } finally { await session.close(); }
    }
  });

  it('does not let an older mount snapshot or probe overwrite the new agent', async () => {
    const session = await mountSession();
    try {
      await act(async () => session.announce({ sessionId: 'new', cwd: '/project' }));
      await act(async () => session.reads[1]!.settle(snapshot('new', 'claude')));
      await act(async () => {
        session.initial.settle(snapshot('old', 'codex'));
        session.probe.settle({ status: 'ok', harness: 'codex' });
      });
      expect(session.current().connection).toEqual({ status: 'ok', harness: 'claude' });
    } finally { await session.close(); }
  });

  it('hands the mount snapshot and the probe back when a stop leaves no announced read to answer', async () => {
    for (const fallback of ['snapshot', 'probe'] as const) {
      for (const announced of [undefined, 'new'] as const) {
        const session = await mountSession();
        try {
          if (announced !== undefined) await act(async () => session.announce({ sessionId: announced, cwd: '/project' }));
          await act(async () => session.announce({ sessionId: undefined, cwd: '/project' }));
          await act(async () => {
            if (fallback === 'snapshot') session.initial.settle(snapshot('old', 'codex'));
            else session.probe.settle({ status: 'ok', harness: 'codex' });
          });
          expect(session.current().connection, `${fallback} after ${announced ?? 'no'} announcement`).toEqual({ status: 'ok', harness: 'codex' });
        } finally { await session.close(); }
      }
    }
  });

  it('holds both back while an announced read can still answer', async () => {
    const session = await mountSession();
    try {
      await act(async () => session.announce({ sessionId: 'new', cwd: '/project' }));
      await act(async () => {
        session.initial.settle(snapshot('old', 'codex'));
        session.probe.settle({ status: 'ok', harness: 'codex' });
      });
      expect(session.current().connection).toEqual({ status: 'unknown' });
      await act(async () => session.reads[1]!.settle(snapshot('new', 'claude')));
      expect(session.current().connection).toEqual({ status: 'ok', harness: 'claude' });
    } finally { await session.close(); }
  });

  it('does not take connection metadata from a different snapshot session', async () => {
    const session = await mountSession();
    try {
      await act(async () => session.initial.settle(snapshot('old', 'codex')));
      await act(async () => session.announce({ sessionId: 'new', cwd: '/project' }));
      await act(async () => session.reads[1]!.settle(snapshot('elsewhere', 'claude')));
      expect(session.current().connection).toEqual({ status: 'ok', harness: 'codex' });
    } finally { await session.close(); }
  });
});
