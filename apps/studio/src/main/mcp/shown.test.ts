import { expect, it } from 'bun:test';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { shownFingerprint } from './shown.js';

function server(description: string, instructions = 'Use ping.'): McpServer {
  const mcp = new McpServer({ name: 'onlook', version: '1' }, { instructions });
  mcp.registerTool('ping', { description }, () => Promise.resolve({ content: [{ type: 'text' as const, text: 'pong' }] }));
  return mcp;
}

it('is the same for the same tools and instructions, and changes when a description or the instructions do', async () => {
  const first = await shownFingerprint(server('Answers pong.'));
  expect(await shownFingerprint(server('Answers pong.'))).toBe(first);
  expect(await shownFingerprint(server('Answers pong, quickly.'))).not.toBe(first);
  expect(await shownFingerprint(server('Answers pong.', 'Use ping first.'))).not.toBe(first);
  expect(first).toMatch(/^[A-Za-z0-9_-]+$/);
});
