import { describe, expect, it } from 'bun:test';
import { emptyState, foldSessionState, type PenView, type StudioEvent } from '@studio/events';
import { isForeignSession, samePause, withLiveFacts } from './useAgentSession.js';

describe('session facts', () => {
  it('keeps the announced project foreign until its cwd catches up', () => {
    expect(isForeignSession({ expectedCwd: '/project/second', sessionCwd: '/project/first' })).toBe(true);
    expect(isForeignSession({ expectedCwd: '/project/first', sessionCwd: '/project/first' })).toBe(false);
    expect(isForeignSession({ expectedCwd: '/project/first' })).toBe(false);
    expect(isForeignSession({ sessionCwd: '/project/first' })).toBe(false);
    expect(isForeignSession({})).toBe(false);
  });

  it('keeps pause identity when host facts do not change', () => {
    const idle = { turnWaitedMs: 0 };
    expect(samePause(idle, {})).toBe(idle);
    const parked = { questionParkedSince: 1000, turnWaitedMs: 0 };
    expect(samePause(parked, { questionParkedSince: 1000 })).toBe(parked);
    expect(samePause(idle, parked)).toEqual(parked);
    expect(samePause(parked, { turnWaitedMs: 9000 })).toEqual({ questionParkedSince: undefined, turnWaitedMs: 9000 });
    expect(samePause({ turnWaitedMs: 9000 }, {})).toEqual({ questionParkedSince: undefined, turnWaitedMs: 0 });
  });

  it('overlays the host pen and pause, but never exposes either for another project', () => {
    const pen: PenView = { penId: 2, text: 'Widen the gutters' };
    const pause = { questionParkedSince: 1000, turnWaitedMs: 4000 };
    const facts = { isStreaming: true, midTurn: 'steer' as const, pen, pause, isForeign: false };
    expect(withLiveFacts(emptyState, facts)).toMatchObject({ pen, ...pause, isStreaming: true });
    const foreign = withLiveFacts(emptyState, { ...facts, isForeign: true });
    expect(foreign.pen).toBeUndefined();
    expect(foreign.questionParkedSince).toBeUndefined();
    expect(foreign.isStreaming).toBe(false);
    const idle = withLiveFacts(emptyState, { isStreaming: false, midTurn: 'refuse', isForeign: false });
    expect(idle.midTurn).toBe('refuse');
    expect(idle.pen).toBeUndefined();
  });

  it('retains a timer anchor across primitive completion only while the host remains busy', () => {
    const events: StudioEvent[] = [
      { sessionId: 'session', eventId: 'start', seq: 1, ts: 1000, type: 'turn.started', turnId: 'turn' },
      { sessionId: 'session', eventId: 'end', seq: 2, ts: 2000, type: 'turn.ended', turnId: 'turn' },
    ];
    const state = foldSessionState(events);
    expect(state.turnStartedAt).toBeUndefined();
    expect(withLiveFacts(state, { isStreaming: true, midTurn: 'steer', isForeign: false, latestPromptAt: 1000 }).turnStartedAt).toBe(1000);
    expect(withLiveFacts(state, { isStreaming: false, midTurn: 'steer', isForeign: false, latestPromptAt: 1000 }).turnStartedAt).toBeUndefined();
    expect(withLiveFacts(state, { isStreaming: true, midTurn: 'steer', isForeign: true, latestPromptAt: 1000 }).turnStartedAt).toBeUndefined();
    events.push({ sessionId: 'session', eventId: 'next', seq: 3, ts: 3000, type: 'message.user', turnId: 'next', text: 'Continue' });
    expect(withLiveFacts(foldSessionState(events), { isStreaming: true, midTurn: 'steer', isForeign: false, latestPromptAt: 3000 }).turnStartedAt).toBe(3000);
  });
});
