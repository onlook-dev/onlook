import { afterEach, beforeEach, describe, expect, jest, test } from 'bun:test';
import type { OutsideAgentPresence } from '@studio/events';
import { createPresences, IDLE_PARK_MS, LEAVE_MS, LINE_MS } from './presence.js';

function recorded() {
  const sent: (OutsideAgentPresence | null)[] = [];
  const presences = createPresences((_cwd, presence) => sent.push(presence));
  return { presences, sent, last: () => sent.at(-1) };
}

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

describe('the outside agent cursor', () => {
  test('a move to an object is a new move, even to the same object', () => {
    const { presences } = recorded();
    const first = presences.update('/p', 'codex', { nodeId: 'f1' });
    const again = presences.update('/p', 'codex', { nodeId: 'f1' });
    expect(again.move).toBeGreaterThan(first.move);
    expect(again.target).toEqual({ nodeId: 'f1' });
  });

  test('an element named on a move rides that move only', () => {
    const { presences } = recorded();
    expect(presences.update('/p', null, { nodeId: 'f1', selector: 'h1' }).target).toEqual({ nodeId: 'f1', selector: 'h1' });
    expect(presences.update('/p', null, { say: 'Looking at the title' }).target).toEqual({ nodeId: 'f1', selector: 'h1' });
    expect(presences.update('/p', null, { nodeId: 'f1' }).target).toEqual({ nodeId: 'f1' });
  });

  test('an element found once the view reached its page joins the move already made, without moving the cursor again', () => {
    const { presences } = recorded();
    const moved = presences.update('/p', null, { nodeId: 'f2' });
    const outlined = presences.update('/p', null, { selector: '#buy' });
    expect(outlined.move).toBe(moved.move);
    expect(outlined.target).toEqual({ nodeId: 'f2', selector: '#buy' });
  });

  test('a blank line shows no line at all', () => {
    const { presences } = recorded();
    expect(presences.update('/p', null, { nodeId: 'f1', say: '   \n ' }).say).toBeNull();
    expect(presences.update('/p', null, { say: '  Trying a  warmer palette ' }).say).toBe('Trying a warmer palette');
  });

  test('a working flag never outlives its line', () => {
    const { presences } = recorded();
    expect(presences.update('/p', null, { nodeId: 'f1', say: null, working: true }).working).toBe(false);
  });

  test('a plain line clears after a while, and a working line keeps shimmering until the agent replaces it', () => {
    const { presences, last } = recorded();
    presences.update('/p', null, { nodeId: 'f1', say: 'That reads better now' });
    jest.advanceTimersByTime(LINE_MS + 1);
    expect(last()?.say).toBeNull();
    presences.update('/p', null, { say: 'Rewriting the hero', working: true });
    jest.advanceTimersByTime(LEAVE_MS - 1);
    expect(last()).toMatchObject({ say: 'Rewriting the hero', working: true, parked: false });
  });

  test('parking takes the line from the work with it, shimmering or not', () => {
    const { presences, last } = recorded();
    presences.update('/p', null, { nodeId: 'f1', say: 'Rewriting the hero', working: true });
    expect(presences.update('/p', null, { parked: true })).toMatchObject({ parked: true, say: null, working: false });
    presences.update('/p', null, { nodeId: 'f1', say: 'That reads better now' });
    expect(presences.update('/p', null, { parked: true }).say).toBeNull();
    jest.advanceTimersByTime(LINE_MS + 1);
    expect(last()).toMatchObject({ parked: true, say: null, working: false });
  });

  test('a line the park brings shows plainly beside it and clears itself', () => {
    const { presences, last } = recorded();
    presences.update('/p', null, { nodeId: 'f1', say: 'Rewriting the hero', working: true });
    expect(presences.update('/p', null, { parked: true, say: 'Which palette do you want?' })).toMatchObject({ say: 'Which palette do you want?', working: false });
    jest.advanceTimersByTime(LINE_MS + 1);
    expect(last()?.say).toBeNull();
  });

  test('a line the park brings starts its own clock, rather than finishing the one before it', () => {
    const { presences, last } = recorded();
    presences.update('/p', null, { nodeId: 'f1', say: 'That reads better now' });
    jest.advanceTimersByTime(LINE_MS - 1);
    presences.update('/p', null, { parked: true, say: 'Which palette do you want?' });
    jest.advanceTimersByTime(2);
    expect(last()?.say).toBe('Which palette do you want?');
    jest.advanceTimersByTime(LINE_MS);
    expect(last()?.say).toBeNull();
  });

  test("a cursor that left takes its clocks with it, so none of them reaches the next cursor's line", () => {
    const { presences, last } = recorded();
    presences.update('/p', null, { nodeId: 'f1', say: 'That reads better now' });
    jest.advanceTimersByTime(LINE_MS - 1);
    presences.leave('/p');
    expect(last()).toBeNull();
    presences.update('/p', 'codex', { nodeId: 'f2', say: 'Starting on the footer', working: true });
    jest.advanceTimersByTime(IDLE_PARK_MS + 1);
    expect(last()).toMatchObject({ say: 'Starting on the footer', working: true, parked: false });
  });

  test('a move leaves a plain line on the clock it was said on', () => {
    const { presences, last } = recorded();
    presences.update('/p', null, { nodeId: 'f1', say: 'That reads better now' });
    jest.advanceTimersByTime(LINE_MS - 1);
    presences.update('/p', null, { nodeId: 'f2' });
    jest.advanceTimersByTime(2);
    expect(last()?.say).toBeNull();
  });

  test('a working flag with no new words keeps the line, and takes it off the clock', () => {
    const { presences, last } = recorded();
    presences.update('/p', null, { nodeId: 'f1', say: 'That reads better now' });
    jest.advanceTimersByTime(LINE_MS - 1);
    expect(presences.update('/p', null, { working: true })).toMatchObject({ say: 'That reads better now', working: true });
    jest.advanceTimersByTime(LINE_MS + 1);
    expect(last()).toMatchObject({ say: 'That reads better now', working: true });
  });

  test('the park a quiet agent falls into shows no line either', () => {
    const { presences, last } = recorded();
    presences.update('/p', null, { nodeId: 'f1', say: 'That reads better now' });
    jest.advanceTimersByTime(IDLE_PARK_MS + 1);
    expect(last()).toMatchObject({ parked: true, say: null, working: false });
  });

  test('a quiet agent is parked, then leaves', () => {
    const { presences, last } = recorded();
    presences.update('/p', null, { nodeId: 'f1' });
    jest.advanceTimersByTime(IDLE_PARK_MS + 1);
    expect(last()?.parked).toBe(true);
    jest.advanceTimersByTime(LEAVE_MS - IDLE_PARK_MS);
    expect(last()).toBeNull();
    expect(presences.presenceOf('/p')).toBeUndefined();
  });

  test('any call keeps the cursor, and a new move unparks it', () => {
    const { presences, last } = recorded();
    presences.update('/p', null, { nodeId: 'f1', parked: true });
    jest.advanceTimersByTime(LEAVE_MS - 1);
    presences.noteCall('/p');
    jest.advanceTimersByTime(LEAVE_MS - 1);
    expect(last()?.parked).toBe(true);
    expect(presences.update('/p', null, { nodeId: 'f2' }).parked).toBe(false);
  });
});
