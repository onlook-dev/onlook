import { expect, test } from 'bun:test';
import type { OutsideAgentPresence } from '@studio/events';
import { agentOutlineFor } from './outline.js';

const at = (change: Partial<OutsideAgentPresence> = {}): OutsideAgentPresence => ({
  agent: 'claude-code',
  move: 4,
  target: { nodeId: 'hero', selector: 'h1.title' },
  parked: false,
  say: null,
  working: false,
  fit: 0,
  ...change,
});

test('the element the agent names is outlined once its cursor has landed on that Frame', () => {
  expect(agentOutlineFor(at(), 4, 'hero')).toBe('h1.title');
});

test('nothing is outlined while the cursor travels, in another Frame, without a selector, parked or gone', () => {
  expect(agentOutlineFor(at(), 3, 'hero')).toBeNull();
  expect(agentOutlineFor(at(), 4, 'other')).toBeNull();
  expect(agentOutlineFor(at({ target: { nodeId: 'hero' } }), 4, 'hero')).toBeNull();
  expect(agentOutlineFor(at({ parked: true }), 4, 'hero')).toBeNull();
  expect(agentOutlineFor(null, 4, 'hero')).toBeNull();
});
