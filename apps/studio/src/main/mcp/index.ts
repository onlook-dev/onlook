import { join } from 'node:path';
import { app } from 'electron';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { devSwitches } from '../env/dev-switches.js';
import { resolvedUserEnv, userEnv } from '../env/shell-env.js';
import { flagOn, whenFlagOn } from '../flags/index.js';
import { capture } from '../telemetry/index.js';
import { log } from '../log/index.js';
import { stateRoot } from '../state/root.js';
import type { OutsideAgentName } from '@studio/events';
import { reportAgentAppActivity } from './agent-app-host.js';
import { agentNameOfSession, appOf, kindOf, kindOfSession, sessionPolicy, telemetryKind, type ClientKind, type Via } from './clients.js';
import { mcpPortFor, startMcpServer } from './server.js';
import { primerFor } from './primer.js';
import { shownFingerprint } from './shown.js';
import { publishStdioBridge } from './stdio.js';
import { endAgentSession, hearFollowChanges } from './cursor-tools.js';
import { registerTools, revealProject } from './tools.js';
import { hostedExecutor } from './hosted.js';
import { offerAgentRelay } from '../cloud/index.js';

const logger = log('mcp');
const bridgeSources = import.meta.glob<string>('./bridge.mjs', { query: '?raw', import: 'default', eager: true });

/** @parked ONL-2765 */
export function serverFor(clientKind: ClientKind, from: OutsideAgentName, via: Via, seat?: string): McpServer {
  const server = new McpServer({ name: 'onlook', title: 'Onlook', version: app.getVersion(), websiteUrl: 'https://onlook.dev' }, { instructions: primerFor(clientKind) });
  registerTools(
    server,
    clientKind,
    {
      called: (tool, outcome) => {
        capture('outside_agent_tool_called', { client_kind: telemetryKind(clientKind), tool, outcome, via });
        reportAgentAppActivity(clientKind, 'called', via);
      },
    },
    from,
    seat,
    via,
  );
  return server;
}

export async function startOutsideAgentServer(): Promise<void> {
  let isFollowHeard = false;
  const hearFollow = (): void => {
    if (isFollowHeard) return;
    isFollowHeard = true;
    hearFollowChanges(revealProject);
  };
  whenFlagOn('cloud-mcp', () => {
    hearFollow();
    offerAgentRelay(hostedExecutor((kind, from, seat) => serverFor(kind, from, 'cloud', seat)), { appVersion: app.getVersion() });
  });
  const port = mcpPortFor({ enabled: flagOn('local-mcp-server'), packaged: app.isPackaged, switches: devSwitches });
  if (port === undefined) return;
  const connectionFile = join(stateRoot(), 'mcp.json');
  const shown = new Map<ClientKind, Promise<string>>();
  const shownTo = (clientKind: ClientKind): Promise<string> => {
    let fingerprint = shown.get(clientKind);
    if (fingerprint === undefined) {
      fingerprint = shownFingerprint(serverFor(clientKind, 'other', 'local')).catch((error: unknown) => {
        logger.warn('mcp tool list not fingerprinted', { kind: clientKind, error: error instanceof Error ? error.message : 'unknown' });
        return 'unknown';
      });
      shown.set(clientKind, fingerprint);
    }
    return fingerprint;
  };
  const running = await startMcpServer({
    port,
    connectionFile,
    build: (sessionId) => serverFor(kindOfSession(sessionId), agentNameOfSession(sessionId), 'local', sessionId),
    ...sessionPolicy(shownTo),
    onSessionEnd: endAgentSession,
    onConnect: (client) => {
      logger.info('mcp client connected', { client: client.name, version: client.version ?? 'none' });
      const clientApp = appOf(client.name);
      capture('outside_agent_connected', { client_kind: telemetryKind(kindOf(client.name)), ...(clientApp === undefined ? {} : { client_app: clientApp }) });
      reportAgentAppActivity(kindOf(client.name), 'connected', 'local');
    },
  });
  if (running === undefined) return;
  hearFollow();
  const bridgeSource = bridgeSources['./bridge.mjs'];
  if (bridgeSource === undefined) {
    logger.warn('mcp bridge missing from the build');
    return;
  }
  await publishStdioBridge({ connectionFile, connection: running.connection, bridgeSource, env: userEnv, recoveredEnv: resolvedUserEnv });
}
