import { expect, it } from 'bun:test';
import { agentNameOfSession, kindOf, kindOfSession, sessionIdFor, telemetryKind } from './clients.js';

it('names the kind of client from the name it introduced itself with, and any other as other', () => {
  expect(kindOf('claude-code')).toBe('claude-code');
  expect(kindOf('codex-mcp-client')).toBe('codex');
  expect(kindOf('claude-ai')).toBe('claude-desktop');
  expect(kindOf('local-agent-mode-onlook')).toBe('claude-desktop-folder');
  expect(kindOf('antigravity-client')).toBe('gemini');
  expect(kindOf('my-agent')).toBe('other');
  expect(kindOf(undefined)).toBe('other');
});

it('reads the kind of client back from its session id, which outlives a restart, and an id it cannot read as other', () => {
  expect(kindOfSession(sessionIdFor('codex'))).toBe('codex');
  expect(kindOfSession(sessionIdFor('claude-code'))).toBe('claude-code');
  expect(kindOfSession(sessionIdFor('claude-desktop-folder'))).toBe('claude-desktop-folder');
  expect(kindOfSession('3f2a-not-ours')).toBe('other');
  expect(kindOfSession(undefined)).toBe('other');
});

it('reads which agent is calling back from its session id, and from the kind for an id made before names were kept', () => {
  expect(agentNameOfSession(sessionIdFor('gemini', 'antigravity'))).toBe('antigravity');
  expect(agentNameOfSession(sessionIdFor('gemini', 'gemini-cli'))).toBe('gemini-cli');
  expect(kindOfSession(sessionIdFor('gemini', 'antigravity'))).toBe('gemini');
  expect(agentNameOfSession('gemini.3f2a-old-id')).toBe('gemini');
  expect(agentNameOfSession('claude-desktop-folder.3f2a-old-id')).toBe('claude');
  expect(agentNameOfSession(undefined)).toBe('other');
});

it("reports Claude Desktop's folder mode to telemetry as Claude Desktop", () => {
  expect(telemetryKind('claude-desktop-folder')).toBe('claude-desktop');
  expect(telemetryKind('codex')).toBe('codex');
});
