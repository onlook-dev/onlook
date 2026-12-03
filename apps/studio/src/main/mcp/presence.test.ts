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
