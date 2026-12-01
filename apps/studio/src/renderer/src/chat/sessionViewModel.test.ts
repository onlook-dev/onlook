import { expect, it } from 'bun:test';
import { foldSessionState, type StudioEvent } from '@studio/events';
import { SessionViewModel } from './sessionViewModel.js';

const event = (seq: number, sessionId = 'session'): StudioEvent => ({
  type: 'text.delta', blockId: 'reply', delta: String(seq), sessionId, eventId: `${sessionId}-${seq}`, seq, ts: seq,
});

it('resyncs a gap before applying later events and deduplicates overlapping snapshots', () => {
  const model = new SessionViewModel();
  model.append([event(1)]);
  const request = model.append([event(3), event(4)]);
  expect(request?.sinceSeq).toBe(1);
  expect(model.state.lastSeq).toBe(1);
  expect(model.append([event(5)])).toBeUndefined();
  expect(model.finish(request!, 'session', [event(2), event(3)])).toBe(true);
  expect(model.state).toEqual(foldSessionState([1, 2, 3, 4, 5].map(seq => event(seq))));
  expect(model.append([event(5)])).toBeUndefined();
  expect(model.state.lastSeq).toBe(5);
});

it('holds live overlap while a first snapshot is in flight', () => {
  const model = new SessionViewModel();
  const request = model.read();
  model.append([event(4), event(5)]);
  expect(model.state.items).toEqual([]);
  model.finish(request, 'session', [1, 2, 3, 4].map(seq => event(seq)));
  expect(model.state).toEqual(foldSessionState([1, 2, 3, 4, 5].map(seq => event(seq))));
});

it('recovers a missing live prefix even if the session announcement arrives after the live suffix', () => {
  const model = new SessionViewModel();
  const request = model.append([event(4)])!;
  expect(request.sinceSeq).toBe(0);
  expect(model.state.items).toEqual([]);
  model.reset('session');
  expect(model.read()).toBe(request);
  model.finish(request, 'session', [1, 2, 3, 4].map(seq => event(seq)));
  expect(model.state).toEqual(foldSessionState([1, 2, 3, 4].map(seq => event(seq))));
});

it('accepts an authoritative partial snapshot without repeatedly asking for an unavailable prefix', () => {
  const model = new SessionViewModel();
  const request = model.append([event(4)])!;
  expect(model.finish(request, 'session', [event(4)])).toBe(true);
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
  expect(model.finish(first, 'session', [event(1)])).toBe(false);
  expect(model.finish(second, 'session', [event(2)])).toBe(true);
  expect(model.state).toEqual(foldSessionState([event(2)]));
});

it('an unavailable gap snapshot releases queued rows once without retrying an impossible hole', () => {
  const model = new SessionViewModel();
  model.append([event(1)]);
  const request = model.append([event(3)])!;
  model.finish(request, 'session', []);
  expect(model.state).toEqual(foldSessionState([event(1), event(3)]));
  expect(model.append([event(4)])).toBeUndefined();
});

it('keeps no raw event history and keeps old published snapshots unchanged', () => {
  const model = new SessionViewModel();
  model.append([event(1)]);
  const first = model.state;
  model.append(Array.from({ length: 1500 }, (_, index) => event(index + 2)));
  expect(first).toEqual(foldSessionState([event(1)]));
  expect(model.state.lastSeq).toBe(1501);
  expect(Object.keys(model)).not.toContain('events');
});

it('admits a new session within a batch and resets even while a gap read is pending', () => {
  const model = new SessionViewModel();
  model.append([event(1), event(2), event(1, 'next'), event(2, 'next')]);
  expect(model.state).toEqual(foldSessionState([event(1, 'next'), event(2, 'next')]));
  const request = model.append([event(4, 'next')])!;
  model.append([event(1, 'last')]);
  expect(model.finish(request, 'next', [event(3, 'next')])).toBe(false);
  expect(model.state).toEqual(foldSessionState([event(1, 'last')]));
  model.reset(undefined);
  expect(model.state.items).toEqual([]);
  expect(model.state.lastSeq).toBe(0);
});
