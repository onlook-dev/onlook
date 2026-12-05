import { describe, expect, it } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { registerTools } from './tools.js';

async function listed(): Promise<{ name: string; description?: string; inputSchema: { properties?: Record<string, unknown>; required?: string[] }; annotations?: { destructiveHint?: boolean } }[]> {
  const server = new McpServer({ name: 'onlook', version: '0' });
  registerTools(server, 'claude-code', { called: () => undefined }, 'claude-code');
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(clientSide);
  try {
    return (await client.listTools()).tools as never;
  } finally {
    await client.close();
    await server.close();
  }
}

describe('the tools an outside agent lists', () => {
  it('offers resize_frame by name, taking a Frame and its new size (ONL-3463)', async () => {
    const resize = (await listed()).find((tool) => tool.name === 'resize_frame');
    expect(resize?.description).toContain('move_frame');
    expect(Object.keys(resize?.inputSchema.properties ?? {}).sort()).toEqual(['frame_id', 'height', 'project', 'width']);
  });

  it('offers delete_project_file, marked destructive (ONL-3463)', async () => {
    const remove = (await listed()).find((tool) => tool.name === 'delete_project_file');
    expect(remove?.annotations?.destructiveHint).toBe(true);
    expect(Object.keys(remove?.inputSchema.properties ?? {}).sort()).toEqual(['path', 'project']);
  });
});
