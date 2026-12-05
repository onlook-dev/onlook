import { expect, it } from 'bun:test';
import { outsideAgentDisplayName, outsideAgentNameOf } from './outside-agent-names.js';

it('names an outside agent from the name its client connects with', () => {
  expect(outsideAgentNameOf('claude-code')).toBe('claude-code');
  expect(outsideAgentNameOf('codex-mcp-client')).toBe('codex');
  expect(outsideAgentNameOf('claude-ai')).toBe('claude');
  expect(outsideAgentNameOf('local-agent-mode-onlook')).toBe('claude');
  expect(outsideAgentNameOf('my-agent')).toBe('other');
  expect(outsideAgentNameOf(undefined)).toBe('other');
});

it('tells Antigravity from the Gemini CLI, which share a client kind', () => {
  expect(outsideAgentNameOf('antigravity-client')).toBe('antigravity');
  expect(outsideAgentNameOf('gemini-cli')).toBe('gemini-cli');
  expect(outsideAgentNameOf('gemini-desktop')).toBe('gemini');
});

it('leaves an agent it has no name for to be worded in the person’s language', () => {
  expect(outsideAgentDisplayName('claude-code')).toBe('Claude Code');
  expect(outsideAgentDisplayName('other')).toBeNull();
});
