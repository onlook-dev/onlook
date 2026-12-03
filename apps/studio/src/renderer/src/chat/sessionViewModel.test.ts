import { expect, it } from 'bun:test';
import { foldSessionState, type StudioEvent } from '@studio/events';
import { SessionViewModel } from './sessionViewModel.js';

const event = (seq: number, sessionId = 'session'): StudioEvent => ({
  type: 'text.delta', blockId: 'reply', delta: String(seq), sessionId, eventId: `${sessionId}-${seq}`, seq, ts: seq,
});

const snapshot = (events: StudioEvent[], sessionId = 'session') => ({ sessionId, events, lastSeq: events.at(-1)?.seq ?? 0 });

/** Main can answer for a session that rotated before its announcement arrived; that answers nothing, so the read completes without it rather than holding the rows (ONL-3440). */
it('releases held rows in one call when the snapshot names another session', () => {
  const model = new SessionViewModel();
  model.append([event(1)]);
  const request = model.append([event(3)])!;
  expect(request.sessionId).toBe('session');
  model.append([event(4)]);
  expect(model.finish(request, snapshot([event(9, 'rotated')], 'rotated'))).toEqual({ phase: 'ready' });
  expect(model.state).toEqual(foldSessionState([event(1), event(3), event(4)]));
  expect(model.append([event(5)])).toBeUndefined();
  expect(model.state.lastSeq).toBe(5);
});

it('resyncs a gap before applying later events and deduplicates overlapping snapshots', () => {
  const model = new SessionViewModel();
  model.append([event(1)]);
  const request = model.append([event(3), event(4)]);
  expect(request?.sinceSeq).toBe(1);
  expect(model.state.lastSeq).toBe(1);
  expect(model.append([event(5)])).toBeUndefined();
  expect(model.finish(request!, snapshot([event(2), event(3)]))).toEqual({ phase: 'ready' });
  expect(model.state).toEqual(foldSessionState([1, 2, 3, 4, 5].map(seq => event(seq))));
  expect(model.append([event(5)])).toBeUndefined();
  expect(model.state.lastSeq).toBe(5);
});

it('holds live overlap while a first snapshot is in flight', () => {
  const model = new SessionViewModel();
  const request = model.read();
  model.append([event(4), event(5)]);
  expect(model.state.items).toEqual([]);
  model.finish(request, snapshot([1, 2, 3, 4].map(seq => event(seq))));
  expect(model.state).toEqual(foldSessionState([1, 2, 3, 4, 5].map(seq => event(seq))));
});

it('recovers a missing live prefix even if the session announcement arrives after the live suffix', () => {
  const model = new SessionViewModel();
  const request = model.append([event(4)])!;
  expect(request.sinceSeq).toBe(0);
  expect(model.state.items).toEqual([]);
  model.reset('session');
  expect(model.read()).toBe(request);
  model.finish(request, snapshot([1, 2, 3, 4].map(seq => event(seq))));
  expect(model.state).toEqual(foldSessionState([1, 2, 3, 4].map(seq => event(seq))));
});

it('accepts an authoritative partial snapshot without repeatedly asking for an unavailable prefix', () => {
  const model = new SessionViewModel();
  const request = model.append([event(4)])!;
  expect(model.finish(request, snapshot([event(4)]))).toEqual({ phase: 'ready' });
  expect(model.state.lastSeq).toBe(4);
  expect(model.append([event(5)])).toBeUndefined();
  expect(model.state).toEqual(foldSessionState([event(4), event(5)]));
});

it('ignores a superseded snapshot after a reset and a second read of the same session', () => {
  const model = new SessionViewModel();
  model.reset('session');
  const first = model.read();
  model.reset('other');
  model.reset('session');
  const second = model.read();
  expect(model.finish(first, snapshot([event(1)]))).toEqual({ phase: 'stale' });
  expect(model.finish(second, snapshot([event(2)]))).toEqual({ phase: 'ready' });
  expect(model.state).toEqual(foldSessionState([event(2)]));
});

it('an unavailable gap snapshot releases queued rows once without retrying an impossible hole', () => {
  const model = new SessionViewModel();
  model.append([event(1)]);
  const request = model.append([event(3)])!;
  model.finish(request);
  expect(model.state).toEqual(foldSessionState([event(1), event(3)]));
  expect(model.append([event(4)])).toBeUndefined();
});

it('keeps an already published snapshot unchanged when later events arrive', () => {
  const model = new SessionViewModel();
  model.append([event(1)]);
  const first = model.state;
  model.append(Array.from({ length: 1500 }, (_, index) => event(index + 2)));
  expect(first).toEqual(foldSessionState([event(1)]));
  expect(model.state.lastSeq).toBe(1501);
});

it('admits a new session within a batch and resets even while a gap read is pending', () => {
  const model = new SessionViewModel();
  model.append([event(1), event(2), event(1, 'next'), event(2, 'next')]);
  expect(model.state).toEqual(foldSessionState([event(1, 'next'), event(2, 'next')]));
  const request = model.append([event(4, 'next')])!;
  model.append([event(1, 'last')]);
  expect(model.finish(request, snapshot([event(3, 'next')], 'next'))).toEqual({ phase: 'stale' });
  expect(model.state).toEqual(foldSessionState([event(1, 'last')]));
  model.reset(undefined);
  expect(model.state.items).toEqual([]);
  expect(model.state.lastSeq).toBe(0);
});

it('starts another recovery for a gap beyond the successful snapshot watermark', () => {
  const model = new SessionViewModel();
  model.append([event(1)]);
  const first = model.append([event(3)])!;
  model.append([event(5)]);
  const completed = model.finish(first, snapshot([event(2), event(3)]));
  expect(completed.phase).toBe('reading');
  if (completed.phase !== 'reading') throw new Error('Expected another recovery');
  expect(completed.request.sinceSeq).toBe(3);
  expect(model.state).toEqual(foldSessionState([1, 2, 3].map(seq => event(seq))));
  model.append([event(4), event(6)]);
  expect(model.finish(first, snapshot([event(4), event(5)]))).toEqual({ phase: 'stale' });
  expect(model.finish(completed.request, snapshot([event(4), event(5)]))).toEqual({ phase: 'ready' });
  expect(model.state).toEqual(foldSessionState([1, 2, 3, 4, 5, 6].map(seq => event(seq))));
});

it('does not use another session snapshot to authorize a missing live prefix', () => {
  const model = new SessionViewModel();
  const first = model.read();
  model.append([event(4)]);
  const completed = model.finish(first, snapshot([event(8, 'previous')], 'previous'));
  expect(completed.phase).toBe('reading');
  if (completed.phase !== 'reading') throw new Error('Expected live-session recovery');
  expect(completed.request).toMatchObject({ sessionId: 'session', sinceSeq: 0 });
  expect(model.state.items).toEqual([]);
  model.finish(completed.request, snapshot([1, 2, 3, 4].map(seq => event(seq))));
  expect(model.state).toEqual(foldSessionState([1, 2, 3, 4].map(seq => event(seq))));
});

it('releases a failed second recovery once without retrying its missing event', () => {
  const model = new SessionViewModel();
  model.append([event(1)]);
  const first = model.append([event(3)])!;
  model.append([event(5)]);
  const completed = model.finish(first, snapshot([event(2), event(3)]));
  if (completed.phase !== 'reading') throw new Error('Expected another recovery');
  expect(model.finish(completed.request)).toEqual({ phase: 'ready' });
  expect(model.append([event(6)])).toBeUndefined();
  expect(model.state).toEqual(foldSessionState([1, 2, 3, 5, 6].map(seq => event(seq))));
});

it('ignores a second recovery after its session owner is superseded', () => {
  const model = new SessionViewModel();
  model.append([event(1)]);
  const first = model.append([event(3)])!;
  model.append([event(5)]);
  const completed = model.finish(first, snapshot([event(2), event(3)]));
  if (completed.phase !== 'reading') throw new Error('Expected another recovery');
  model.reset('next');
  model.append([event(1, 'next')]);
  expect(model.finish(completed.request, snapshot([event(4), event(5)]))).toEqual({ phase: 'stale' });
  expect(model.state).toEqual(foldSessionState([event(1, 'next')]));
});
