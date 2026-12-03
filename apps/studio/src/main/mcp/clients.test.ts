import { expect, it } from 'bun:test';
import { kindOf, kindOfSession, sessionIdFor } from './clients.js';

it('names the kind of client from the name it introduced itself with, and any other as other', () => {
  expect(kindOf('claude-code')).toBe('claude-code');
  expect(kindOf('codex-mcp-client')).toBe('codex');
  expect(kindOf('local-agent-mode-onlook')).toBe('claude-desktop');
  expect(kindOf('antigravity-client')).toBe('gemini');
  expect(kindOf('my-agent')).toBe('other');
  expect(kindOf(undefined)).toBe('other');
});

it('reads the kind of client back from its session id, which outlives a restart, and an id it cannot read as other', () => {
  expect(kindOfSession(sessionIdFor('codex'))).toBe('codex');
  expect(kindOfSession(sessionIdFor('claude-code'))).toBe('claude-code');
  expect(kindOfSession('3f2a-not-ours')).toBe('other');
  expect(kindOfSession(undefined)).toBe('other');
});
