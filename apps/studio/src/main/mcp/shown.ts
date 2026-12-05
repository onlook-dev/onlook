import { createHash } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

export async function shownFingerprint(server: McpServer): Promise<string> {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'onlook-fingerprint', version: '0' });
  await server.connect(serverSide);
  try {
    await client.connect(clientSide);
    const { tools } = await client.listTools();
    const shown = JSON.stringify({ instructions: client.getInstructions() ?? '', tools });
    return createHash('sha256').update(shown).digest('base64url').slice(0, 12);
  } finally {
    await client.close();
    await server.close();
  }
}
