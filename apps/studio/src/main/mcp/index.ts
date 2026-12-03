import { join } from 'node:path';
import { app } from 'electron';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { devSwitches } from '../env/dev-switches.js';
import { userEnv } from '../env/shell-env.js';
import { flagOn } from '../flags/index.js';
import { capture } from '../telemetry/index.js';
import { log } from '../log/index.js';
import { stateRoot } from '../state/root.js';
import { outsideAgentNameOf } from '@studio/events';
import { agentNameOfSession, kindOf, kindOfSession, sessionIdFor, telemetryKind } from './clients.js';
import { mcpPortFor, startMcpServer } from './server.js';
import { primerFor } from './primer.js';
import { publishStdioBridge } from './stdio.js';
import { registerTools } from './tools.js';

const logger = log('mcp');
const bridgeSources = import.meta.glob<string>('./bridge.mjs', { query: '?raw', import: 'default', eager: true });

export async function startOutsideAgentServer(): Promise<void> {
  const port = mcpPortFor({ enabled: flagOn('local-mcp-server'), packaged: app.isPackaged, switches: devSwitches });
  if (port === undefined) return;
  const connectionFile = join(stateRoot(), 'mcp.json');
  const running = await startMcpServer({
    port,
    connectionFile,
    build: (sessionId) => {
      const clientKind = kindOfSession(sessionId);
      const server = new McpServer({ name: 'onlook', title: 'Onlook', version: app.getVersion(), websiteUrl: 'https://onlook.dev' }, { instructions: primerFor(clientKind) });
      registerTools(server, clientKind, { called: (tool, outcome) => capture('outside_agent_tool_called', { client_kind: telemetryKind(clientKind), tool, outcome }) }, agentNameOfSession(sessionId));
      return server;
    },
    sessionIdFor: (client) => sessionIdFor(kindOf(client.name), outsideAgentNameOf(client.name)),
    onConnect: (client) => {
      logger.info('mcp client connected', { client: client.name, version: client.version ?? 'none' });
      capture('outside_agent_connected', { client_kind: telemetryKind(kindOf(client.name)) });
    },
  });
  if (running === undefined) return;
  const bridgeSource = bridgeSources['./bridge.mjs'];
  if (bridgeSource === undefined) {
    logger.warn('mcp bridge missing from the build');
    return;
  }
  await publishStdioBridge({ connectionFile, connection: running.connection, bridgeSource, env: userEnv });
}
