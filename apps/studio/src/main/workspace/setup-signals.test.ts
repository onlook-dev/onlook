import { beforeEach, describe, expect, it } from 'bun:test';
import type { CanvasNode, PreviewClaim, ProjectSetupResult } from '@studio/events';
import { createCancelToken } from './cancel.js';
import { EventLog } from '../agent-host/event-log.js';
import { handleSdkMessage } from '../agent-host/reduce.js';
import {
  awaitSessionIdle,
  awaitStartOutcome,
  hasSetupRecord,
  isSessionStreaming,
  noteSetupParked,
  noteSetupEvent,
  noteSetupReport,
  noteSetupStreaming,
  noteSetupTabClosed,
  noteSetupTurnStopped,
  observeSetupCommand,
  resetSetupSignals,
  type FirstFrameAnswer,
  type FirstFramePlacer,
} from './setup-signals.js';

const A = '/ws/a';
const B = '/ws/b';
const GRACE_MS = 10;
const NOT_PLACED: FirstFrameAnswer = { kind: 'not-placed', reason: 'nothing to place in this test' };
const place = async (): Promise<FirstFrameAnswer> => NOT_PLACED;
const setupFailure = {
  ok: false, reason: 'Install failed.', snapshot: { saved: null, verified: null, failure: null, state: 'failed' },
} satisfies ProjectSetupResult;

const pastGrace = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, GRACE_MS * 4));

function endTurn(stopReason = 'success', cwd = A, isError = false): void {
  noteSetupEvent({ type: 'turn.ended', turnId: 'turn-1', stopReason, isError, cwd, sessionId: 'session-1', eventId: 'ended', seq: 1, ts: 0 });
}

beforeEach(() => {
  resetSetupSignals();
});

async function settled<T>(promise: Promise<T>): Promise<{ done: true; value: T } | { done: false }> {
  const pending = Symbol('pending');
  const result = await Promise.race([promise, new Promise<typeof pending>((r) => setTimeout(() => r(pending), 0))]);
  return result === pending ? { done: false } : { done: true, value: result as T };
}

describe('awaitStartOutcome', () => {
  it('keeps a failed setup command while a question is open and prefers a later server report', async () => {
    const outcome = awaitStartOutcome(A, createCancelToken(), place);
    await observeSetupCommand(A, async () => setupFailure);
    noteSetupParked(A, 1);
    endTurn();
    expect(await settled(outcome)).toEqual({ done: false });
    noteSetupParked(A, -1);
    await noteSetupReport(A, { kind: 'port', port: 5173 });
    expect(await outcome).toEqual({ kind: 'reported', preview: { kind: 'port', port: 5173 }, frame: NOT_PLACED });
  });

  it('keeps the setup failure when the turn ends without a report', async () => {
    const outcome = awaitStartOutcome(A, createCancelToken(), place);
    await observeSetupCommand(A, async () => setupFailure);
    endTurn();
    expect(await outcome).toEqual({ kind: 'setup-failed', result: setupFailure });
  });

  it('keeps an explicit turn error ahead of earlier setup failures', async () => {
    const outcome = awaitStartOutcome(A, createCancelToken(), place);
    await observeSetupCommand(A, async () => setupFailure);
    endTurn('failed', A, true);
    expect(await outcome).toEqual({ kind: 'turn-failed' });
  });

  it('does not let a canceled setup command attribute its result to a new start', async () => {
    const token = createCancelToken();
    const first = awaitStartOutcome(A, token, place);
    const result = Promise.withResolvers<ProjectSetupResult>();
    const command = observeSetupCommand(A, () => result.promise);
    token.cancel();
    const retry = awaitStartOutcome(A, createCancelToken(), place);
    result.resolve(setupFailure);
    await command;
    endTurn();
    expect(await first).toEqual({ kind: 'canceled' });
    expect(await retry).toEqual({ kind: 'turn-ended' });
  });

  it('aborts frame placement when the start is canceled', async () => {
    const token = createCancelToken();
    const answer = Promise.withResolvers<FirstFrameAnswer>();
    let placementSignal: AbortSignal | undefined;
    const outcome = awaitStartOutcome(A, token, (_port, signal) => {
      placementSignal = signal;
      return answer.promise;
    });
    const reporting = noteSetupReport(A, { kind: 'port', port: 5173 });
    token.cancel();
    expect(await outcome).toEqual({ kind: 'canceled' });
    expect(placementSignal?.aborted).toBe(true);
    const retry = awaitStartOutcome(A, createCancelToken(), place);
    answer.resolve(NOT_PLACED);
    await reporting;
    endTurn();
    expect(await retry).toEqual({ kind: 'turn-ended' });
  });

  it('answers the first report with its port, and only for the reported worktree', async () => {
    const a = awaitStartOutcome(A, createCancelToken(), place);
    const b = awaitStartOutcome(B, createCancelToken(), place);
    noteSetupReport(A, { kind: 'port', port: 5173 });
    expect(await settled(a)).toEqual({ done: true, value: { kind: 'reported', preview: { kind: 'port', port: 5173 }, frame: NOT_PLACED } });
    expect(await settled(b)).toEqual({ done: false });
  });

  it('waits through idle until the actual turn outcome arrives', async () => {
    const a = awaitStartOutcome(A, createCancelToken(), place);
    noteSetupStreaming(A, true);
    expect(await settled(a)).toEqual({ done: false });
    noteSetupStreaming(A, false);
    expect(await settled(a)).toEqual({ done: false });
    endTurn();
    expect(await settled(a)).toEqual({ done: true, value: { kind: 'turn-ended' } });
  });

  it.each(['failed', 'api_error', 'provider_error', 'error_during_execution', 'error', 'refused'])(
    'answers turn-failed for %s even if streaming fell first', async (reason) => {
      const outcome = awaitStartOutcome(A, createCancelToken(), place);
      noteSetupStreaming(A, true);
      noteSetupStreaming(A, false);
      endTurn(reason, A, true);
      expect(await outcome).toEqual({ kind: 'turn-failed' });
    },
  );

  it('ignores nonterminal session errors while the Start turn can still report', async () => {
    const outcome = awaitStartOutcome(A, createCancelToken(), place);
    const other = awaitStartOutcome(B, createCancelToken(), place);
    noteSetupEvent({ type: 'session.error', cwd: A, message: 'Service unavailable', code: 'api_error', sessionId: 'session-1', eventId: 'error', seq: 1, ts: 0 });
    expect(await settled(outcome)).toEqual({ done: false });
    expect(await settled(other)).toEqual({ done: false });
    await noteSetupReport(A, { kind: 'port', port: 5173 });
    expect(await outcome).toEqual({ kind: 'reported', preview: { kind: 'port', port: 5173 }, frame: NOT_PLACED });
    const retry = awaitStartOutcome(A, createCancelToken(), place);
    endTurn();
    expect(await retry).toEqual({ kind: 'turn-ended' });
  });

  it('a failed turn settles even with a parked request', async () => {
    const outcome = awaitStartOutcome(A, createCancelToken(), place);
    noteSetupParked(A, 1);
    endTurn('failed', A, true);
    expect(await outcome).toEqual({ kind: 'turn-failed' });
  });

  it('a report already being placed wins over a later turn failure', async () => {
    const outcome = awaitStartOutcome(A, createCancelToken(), place);
    const reporting = noteSetupReport(A, { kind: 'port', port: 5173 });
    endTurn('failed', A, true);
    await reporting;
    expect(await outcome).toEqual({ kind: 'reported', preview: { kind: 'port', port: 5173 }, frame: NOT_PLACED });
  });

  it.each(['blocking_limit', 'budget_exhausted'])(
    'uses Claude’s failure verdict for %s before its session error arrives', async (reason) => {
      const outcome = awaitStartOutcome(A, createCancelToken(), place);
      const log = new EventLog({ sessionId: 'session-1', cwd: A, emit: noteSetupEvent });
      log.beginTurn();
      handleSdkMessage(log, { type: 'result', subtype: 'success', is_error: true, terminal_reason: reason });
      expect(await outcome).toEqual({ kind: 'turn-failed' });
    },
  );

  it('keeps an interrupted Claude result out of the agent-failure class', async () => {
    const outcome = awaitStartOutcome(A, createCancelToken(), place);
    const log = new EventLog({ sessionId: 'session-1', cwd: A, emit: noteSetupEvent });
    log.beginTurn();
    handleSdkMessage(log, { type: 'result', subtype: 'success', is_error: true, terminal_reason: 'aborted_streaming' });
    expect(await outcome).toEqual({ kind: 'turn-ended' });
  });

  it('keeps waiting through an idle transition while a question is parked — the agent may still report', async () => {
    const a = awaitStartOutcome(A, createCancelToken(), place);
    noteSetupStreaming(A, true);
    noteSetupParked(A, 1);
    noteSetupStreaming(A, false);
    endTurn();
    expect(await settled(a)).toEqual({ done: false });
    noteSetupParked(A, -1);
    noteSetupStreaming(A, true);
    noteSetupReport(A, { kind: 'port', port: 3000 });
    expect(await settled(a)).toEqual({ done: true, value: { kind: 'reported', preview: { kind: 'port', port: 3000 }, frame: NOT_PLACED } });
  });

  it('settles once the turn is over and no verdict follows it, so the setup is never left pending (ONL-3343)', async () => {
    const a = awaitStartOutcome(A, createCancelToken(), place, GRACE_MS);
    noteSetupStreaming(A, true);
    noteSetupStreaming(A, false);
    expect(await settled(a)).toEqual({ done: false });
    expect(await a).toEqual({ kind: 'turn-stopped' });
  });

  it('a verdict that lands inside the grace still names the failure', async () => {
    const a = awaitStartOutcome(A, createCancelToken(), place, GRACE_MS);
    noteSetupStreaming(A, true);
    noteSetupStreaming(A, false);
    endTurn('api_error', A, true);
    expect(await a).toEqual({ kind: 'turn-failed' });
  });

  it('a turn that streams again before the grace is out is still waited on', async () => {
    const a = awaitStartOutcome(A, createCancelToken(), place, GRACE_MS);
    noteSetupStreaming(A, true);
    noteSetupStreaming(A, false);
    noteSetupStreaming(A, true);
    await pastGrace();
    expect(await settled(a)).toEqual({ done: false });
    noteSetupReport(A, { kind: 'port', port: 5173 });
    expect(await a).toEqual({ kind: 'reported', preview: { kind: 'port', port: 5173 }, frame: NOT_PLACED });
  });

  it('a parked question outlives the grace: the agent may still report once it is answered', async () => {
    const a = awaitStartOutcome(A, createCancelToken(), place, GRACE_MS);
    noteSetupStreaming(A, true);
    noteSetupParked(A, 1);
    noteSetupStreaming(A, false);
    await pastGrace();
    expect(await settled(a)).toEqual({ done: false });
  });

  it('a turn stopped mid-stream settles the wait at once, without waiting out the grace (ONL-3343)', async () => {
    const a = awaitStartOutcome(A, createCancelToken(), place, GRACE_MS);
    noteSetupStreaming(A, true);
    noteSetupTurnStopped(A);
    expect(await settled(a)).toEqual({ done: true, value: { kind: 'turn-stopped' } });
    expect(() => noteSetupTurnStopped('/ws/never')).not.toThrow();
    expect(hasSetupRecord('/ws/never')).toBe(false);
  });

  // The Retry the failure row offers waits for the session to be idle first, and a stopped codex
  // turn never reports the falling edge that would say so (ONL-3343).
  it('a stopped turn leaves the session idle, so a Retry is not left waiting on it', async () => {
    void awaitStartOutcome(A, createCancelToken(), place, GRACE_MS);
    noteSetupStreaming(A, true);
    const idle = awaitSessionIdle(A, createCancelToken());
    expect(await settled(idle)).toEqual({ done: false });
    noteSetupTurnStopped(A);
    expect(await settled(idle)).toEqual({ done: true, value: 'idle' });
    expect(isSessionStreaming(A)).toBe(false);
    expect(await awaitSessionIdle(A, createCancelToken())).toBe('idle');
  });

  it('answering the question the grace waited on gives the wait its deadline back (ONL-3343)', async () => {
    const a = awaitStartOutcome(A, createCancelToken(), place, GRACE_MS);
    noteSetupStreaming(A, true);
    noteSetupParked(A, 1);
    noteSetupStreaming(A, false);
    await pastGrace();
    expect(await settled(a)).toEqual({ done: false });
    noteSetupParked(A, -1);
    expect(await a).toEqual({ kind: 'turn-stopped' });
  });

  it('a report leaves no grace behind that could settle the next wait', async () => {
    const first = awaitStartOutcome(A, createCancelToken(), place, GRACE_MS);
    noteSetupStreaming(A, true);
    noteSetupStreaming(A, false);
    await noteSetupReport(A, { kind: 'port', port: 5173 });
    expect(await first).toEqual({ kind: 'reported', preview: { kind: 'port', port: 5173 }, frame: NOT_PLACED });
    const retry = awaitStartOutcome(A, createCancelToken(), place, GRACE_MS);
    await pastGrace();
    expect(await settled(retry)).toEqual({ done: false });
  });

  it('a parked count never goes negative, so one stray resolve cannot un-park a later question', async () => {
    noteSetupParked(A, -1);
    noteSetupParked(A, 1);
    const a = awaitStartOutcome(A, createCancelToken(), place);
    noteSetupStreaming(A, true);
    noteSetupStreaming(A, false);
    expect(await settled(a)).toEqual({ done: false });
  });

  it('answers canceled at once when the token fires', async () => {
    const token = createCancelToken();
    const a = awaitStartOutcome(A, token, place);
    token.cancel();
    expect(await settled(a)).toEqual({ done: true, value: { kind: 'canceled' } });
  });

  it('reaches one record through both spellings of a worktree', async () => {
    const a = awaitStartOutcome('/ws/a/', createCancelToken(), place);
    noteSetupReport(A, { kind: 'port', port: 4000 });
    expect(await settled(a)).toEqual({ done: true, value: { kind: 'reported', preview: { kind: 'port', port: 4000 }, frame: NOT_PLACED } });
  });
});

describe('awaitSessionIdle', () => {
  it('answers idle at once for a session between turns', async () => {
    expect(await awaitSessionIdle(A, createCancelToken())).toBe('idle');
    expect(isSessionStreaming(A)).toBe(false);
  });

  it('waits out a running turn and answers on the transition', async () => {
    noteSetupStreaming(A, true);
    expect(isSessionStreaming(A)).toBe(true);
    const idle = awaitSessionIdle(A, createCancelToken());
    expect(await settled(idle)).toEqual({ done: false });
    noteSetupStreaming(A, false);
    expect(await settled(idle)).toEqual({ done: true, value: 'idle' });
  });

  it('answers canceled when the token fires first', async () => {
    noteSetupStreaming(A, true);
    const token = createCancelToken();
    const idle = awaitSessionIdle(A, token);
    token.cancel();
    expect(await settled(idle)).toEqual({ done: true, value: 'canceled' });
  });
});

describe('noteSetupTabClosed', () => {
  it('evicts an idle record, through either spelling, and leaves the other worktree alone', () => {
    noteSetupStreaming(A, true);
    noteSetupStreaming(B, true);
    noteSetupTabClosed('/ws/a/');
    expect(hasSetupRecord(A)).toBe(false);
    expect(hasSetupRecord(B)).toBe(true);
    expect(isSessionStreaming(A)).toBe(false);
    expect(() => noteSetupTabClosed('/ws/never')).not.toThrow();
  });

  it('keeps a record a start waiter is pending on, and that waiter still hears the outcome', async () => {
    const a = awaitStartOutcome(A, createCancelToken(), place);
    noteSetupTabClosed(A);
    expect(hasSetupRecord(A)).toBe(true);
    noteSetupStreaming(A, true);
    noteSetupStreaming(A, false);
    endTurn();
    expect(await settled(a)).toEqual({ done: true, value: { kind: 'turn-ended' } });
  });

  it('keeps a record an idle waiter is pending on', async () => {
    noteSetupStreaming(A, true);
    const idle = awaitSessionIdle(A, createCancelToken());
    noteSetupTabClosed(A);
    expect(hasSetupRecord(A)).toBe(true);
    noteSetupStreaming(A, false);
    expect(await settled(idle)).toEqual({ done: true, value: 'idle' });
  });
});

describe('a report answers with the first frame the setup placed (ONL-2424)', () => {
  const node: CanvasNode = {
    id: 'frame-1',
    name: 'localhost:5173',
    pageId: 'page-1',
    kind: 'browser',
    content: { homeUrl: 'http://localhost:5173' },
    x: 0,
    y: 0,
    width: 1280,
    height: 800,
    order: 0,
  };

  it('places once for every waiting start, and the report and the waiters hear the same frame', async () => {
    const ports: number[] = [];
    const placing: FirstFramePlacer = async (preview) => {
      ports.push(preview.port);
      return { kind: 'placed', node };
    };
    const first = awaitStartOutcome(A, createCancelToken(), placing);
    const retry = awaitStartOutcome(A, createCancelToken(), placing);
    expect(await noteSetupReport(A, { kind: 'port', port: 5173 })).toEqual({ kind: 'placed', node });
    expect(ports).toEqual([5173]);
    for (const waiter of [first, retry]) {
      expect(await waiter).toEqual({ kind: 'reported', preview: { kind: 'port', port: 5173 }, frame: { kind: 'placed', node } });
    }
  });

  it('carries the same resolved claim and abort ownership into the waiting placer', async () => {
    const preview: PreviewClaim = { kind: 'detected', port: 5173, url: 'https://web.localhost/design?theme=dark#canvas' };
    const controller = new AbortController();
    let calls = 0;
    const start = awaitStartOutcome(A, createCancelToken(), async (claim, signal) => {
      expect(claim).toBe(preview);
      expect(signal?.aborted).toBe(false);
      calls += 1;
      return { kind: 'placed', node };
    });
    const canceled = new AbortController();
    canceled.abort();
    expect((await noteSetupReport(A, preview, canceled.signal)).kind).toBe('not-placed');
    expect(calls).toBe(0);
    expect(await settled(start)).toEqual({ done: false });
    expect(await noteSetupReport(A, preview, controller.signal)).toEqual({ kind: 'placed', node });
    const outcome = await start;
    expect(outcome.kind).toBe('reported');
    if (outcome.kind === 'reported') expect(outcome.preview).toBe(preview);
    expect(calls).toBe(1);
  });

  it('a placement that throws still answers, as not placed, and still wakes the setup', async () => {
    const start = awaitStartOutcome(A, createCancelToken(), () => Promise.reject(new Error('canvas gone')));
    const answer = await noteSetupReport(A, { kind: 'port', port: 3000 });
    expect(answer.kind).toBe('not-placed');
    expect(await settled(start)).toEqual({ done: true, value: { kind: 'reported', preview: { kind: 'port', port: 3000 }, frame: answer } });
  });

  it('discards a named preview placement when its report is canceled mid-flight', async () => {
    const preview: PreviewClaim = { kind: 'manual', port: 5173, url: 'https://web.localhost/' };
    const controller = new AbortController();
    const placement = Promise.withResolvers<FirstFrameAnswer>();
    let placementSignal: AbortSignal | undefined;
    const outcome = awaitStartOutcome(A, createCancelToken(), (claim, signal) => {
      expect(claim).toBe(preview);
      placementSignal = signal;
      return placement.promise;
    });
    const reporting = noteSetupReport(A, preview, controller.signal);
    controller.abort();
    expect(placementSignal?.aborted).toBe(true);
    placement.resolve({ kind: 'placed', node });
    const frame = await reporting;
    expect(frame.kind).toBe('not-placed');
    expect(await outcome).toEqual({ kind: 'reported', preview, frame });
  });

  it('a canceled setup answers no-setup at once and places nothing', async () => {
    let placed = false;
    const token = createCancelToken();
    void awaitStartOutcome(A, token, async () => {
      placed = true;
      return { kind: 'placed', node };
    });
    token.cancel();
    await token.whenCanceled;
    expect(await settled(noteSetupReport(A, { kind: 'port', port: 3000 }))).toEqual({ done: true, value: { kind: 'no-setup' } });
    expect(placed).toBe(false);
  });
});
