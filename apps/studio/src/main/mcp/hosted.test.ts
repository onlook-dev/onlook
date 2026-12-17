import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'bun:test';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { OutsideAgentName } from '@studio/events';
import type { AgentRelayCall } from '../cloud/client.js';
import type { ClientKind } from './clients.js';
import { hostedExecutor } from './hosted.js';

type Built = { kind: ClientKind; from: OutsideAgentName; seat: string };

function serverWith(built: Built[], handler: () => Promise<{ content: ({ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string })[] }>) {
  return (kind: ClientKind, from: OutsideAgentName, seat: string) => {
    built.push({ kind, from, seat });
    const server = new McpServer({ name: 'onlook', version: '0' });
    server.registerTool('list_projects', { description: 'list' }, handler);
    return server;
  };
}

const answer = async () => ({ content: [{ type: 'text' as const, text: 'done' }] });
const call = (kind: string, agentName: string): AgentRelayCall => ({ seat: 'claude-code.claude-code.hosted-x', kind: kind as AgentRelayCall['kind'], agentName, tool: 'list_projects', args: {} });

describe('hostedExecutor', () => {
  it('builds the tool server for the kind and agent the cloud names, under its seat', async () => {
    const built: Built[] = [];
    const executor = hostedExecutor(serverWith(built, answer));
    expect(await executor.call(call('gemini', 'antigravity'))).toMatchObject({ content: [{ type: 'text', text: 'done' }] });
    expect(built).toEqual([{ kind: 'gemini', from: 'antigravity', seat: 'claude-code.claude-code.hosted-x' }]);
  });

  it('a kind or agent name this build does not know is served as other', async () => {
    const built: Built[] = [];
    const executor = hostedExecutor(serverWith(built, answer));
    await executor.call(call('claude-desktop-folder', 'someone-new'));
    await executor.call(call('opencode', 'claude'));
    expect(built.map(({ kind, from }) => [kind, from])).toEqual([['other', 'other'], ['other', 'claude']]);
  });

  it('a screenshot goes back byte for byte, with its text as written', async () => {
    const png = randomBytes(64 * 1024).toString('base64');
    const shot = { content: [{ type: 'image' as const, data: png, mimeType: 'image/png' }, { type: 'text' as const, text: `Screenshot of frame f1 (PNG, ${String(png.length)} base64 chars).` }] };
    const executor = hostedExecutor(serverWith([], async () => shot));
    expect(await executor.call(call('claude-code', 'claude-code'))).toEqual(shot);
  });

  it('a call that outlasts the timeout answers that it may still happen', async () => {
    const executor = hostedExecutor(serverWith([], () => new Promise(() => {})), 20);
    expect(await executor.call(call('codex', 'codex'))).toEqual({
      content: [{ type: 'text', text: "list_projects is still running in Onlook and didn't finish in time, so it may still happen. Check before trying it again." }],
      isError: true,
    });
  });
});
