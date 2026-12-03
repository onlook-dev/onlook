import { join } from 'node:path';
import { app } from 'electron';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { devSwitches } from '../env/dev-switches.js';
import { flagOn } from '../flags/index.js';
import { capture } from '../telemetry/index.js';
import { log } from '../log/index.js';
import { stateRoot } from '../state/root.js';
import { kindOf, kindOfSession, sessionIdFor } from './clients.js';
import { mcpPortFor, startMcpServer } from './server.js';
import { primerFor } from './primer.js';
import { registerTools } from './tools.js';

const logger = log('mcp');

export async function startOutsideAgentServer(): Promise<void> {
  const port = mcpPortFor({ enabled: flagOn('local-mcp-server'), packaged: app.isPackaged, switches: devSwitches });
  if (port === undefined) return;
  await startMcpServer({
    port,
    connectionFile: join(stateRoot(), 'mcp.json'),
    build: (sessionId) => {
      const clientKind = kindOfSession(sessionId);
      const server = new McpServer({ name: 'onlook', title: 'Onlook', version: app.getVersion(), websiteUrl: 'https://onlook.dev' }, { instructions: primerFor(clientKind) });
      registerTools(server, clientKind, { called: (tool, outcome) => capture('outside_agent_tool_called', { client_kind: clientKind, tool, outcome }) });
      return server;
    },
    sessionIdFor: (client) => sessionIdFor(kindOf(client.name)),
    onConnect: (client) => {
      logger.info('mcp client connected', { client: client.name, version: client.version ?? 'none' });
      capture('outside_agent_connected', { client_kind: kindOf(client.name) });
    },
  });
}
