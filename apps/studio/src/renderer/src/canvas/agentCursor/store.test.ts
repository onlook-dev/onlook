import { beforeEach, describe, expect, it } from 'bun:test';
import type { OutsideAgentFollowChange, OutsideAgentPresence } from '@studio/events';
import { receivePresence, resetAgentCursor, startFollowing, stopFollowing, useAgentCursorStore } from './store.js';

const sent: OutsideAgentFollowChange[] = [];
Object.defineProperty(globalThis, 'window', {
  value: { studio: { outsideAgentFollow: (change: OutsideAgentFollowChange) => void sent.push(change) } },
  configurable: true,
  writable: true,
});

const presence = (move: number): OutsideAgentPresence => ({ agent: 'codex', move, target: { nodeId: 'f1' }, parked: false, say: null, working: false, fit: 0 });
const following = () => useAgentCursorStore.getState().following;

beforeEach(() => {
  sent.length = 0;
  resetAgentCursor();
});

describe("the person's own Follow press or stop", () => {
  it('a stop wins over a presence event main sent before it heard the stop', () => {
    receivePresence({ docId: 'd', presence: presence(1), following: true, intent: 4 });
    stopFollowing('pan');
    receivePresence({ docId: 'd', presence: presence(2), following: true, intent: 4 });
    expect(following()).toBe(false);
    expect(useAgentCursorStore.getState().presence?.move).toBe(2);
    expect(sent).toEqual([{ docId: 'd', intent: 5, following: false, why: 'pan' }]);
  });

  it("once main has heard the stop, its answer counts again, so the person's next Follow press can turn it back on", () => {
    receivePresence({ docId: 'd', presence: presence(1), following: true, intent: 0 });
    stopFollowing('click');
    receivePresence({ docId: 'd', presence: presence(1), following: false, intent: 1 });
    startFollowing();
    receivePresence({ docId: 'd', presence: presence(2), following: false, intent: 1 });
    expect(following()).toBe(true);
    receivePresence({ docId: 'd', presence: presence(2), following: true, intent: 2 });
    receivePresence({ docId: 'd', presence: presence(3), following: false, intent: 2 });
    expect(following()).toBe(false);
  });

  it('a stop reaches main even while no cursor shows', () => {
    receivePresence({ docId: 'd', presence: null, following: true, intent: 0 });
    stopFollowing('escape');
    expect(sent).toEqual([{ docId: 'd', intent: 1, following: false, why: 'escape' }]);
  });
});
