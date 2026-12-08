import { createHash } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

interface Shown {
  instructions: string;
  tools: unknown[];
}

export async function connectInMemory<T>(server: McpServer, use: (client: Client) => Promise<T>, name = 'onlook-in-process'): Promise<T> {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name, version: '0' });
  await server.connect(serverSide);
  try {
    await client.connect(clientSide);
    return await use(client);
  } finally {
    await client.close();
    await server.close();
  }
}

/** @parked ONL-2765 */
export function shownBy(server: McpServer): Promise<Shown> {
  return connectInMemory(server, async (client) => ({ instructions: client.getInstructions() ?? '', tools: (await client.listTools()).tools }), 'onlook-fingerprint');
}

export async function shownFingerprint(server: McpServer): Promise<string> {
  const { instructions, tools } = await shownBy(server);
  return createHash('sha256').update(JSON.stringify({ instructions, tools })).digest('base64url').slice(0, 12);
}
