import { join } from 'node:path';
import { app, dialog } from 'electron';
import { t } from '@studio/i18n';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { devSwitches } from '../env/dev-switches.js';
import { resolvedUserEnv, userEnv } from '../env/shell-env.js';
import { flagOn, whenFlagOn } from '../flags/index.js';
import { capture } from '../telemetry/index.js';
import { log } from '../log/index.js';
import { stateRoot } from '../state/root.js';
import type { OutsideAgentName } from '@studio/events';
import { noteLocalSignIns, offerLocalServer, reportAgentAppActivity } from './agent-app-host.js';
import { agentNameOfSession, appOf, kindOf, kindOfSession, sessionPolicy, telemetryKind, type ClientKind, type Via } from './clients.js';
import { mcpPortFor, startMcpServer } from './server.js';
import { primerFor } from './primer.js';
import { shownFingerprint } from './shown.js';
import { publishStdioBridge } from './stdio.js';
import { endAgentSession, hearFollowChanges } from './cursor-tools.js';
import { registerTools, revealProject } from './tools.js';
import { hostedExecutor } from './hosted.js';
import { offerAgentRelay } from '../cloud/index.js';
import { dialogParent } from '../window/host.js';
import { appOfClient, createLocalAuth, type SignInAnswer } from './local-auth.js';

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

let asking: Promise<unknown> = Promise.resolve();

/** One dialog at a time, in front of everything: the person is in their agent app, waiting on this answer. */
function askToConnect(request: { label: string; isSelfNamed: boolean; process: string }, signal: AbortSignal): Promise<boolean> {
  const turn = asking.then(async () => {
    if (signal.aborted) return false;
    app.focus({ steal: true });
    const parent = dialogParent();
    parent?.show();
    parent?.focus();
    const options: Electron.MessageBoxOptions = {
      type: 'question',
      title: t('app.name'),
      message: t(request.isSelfNamed ? 'onboarding.agentApps.approve.messageSelfNamed' : 'onboarding.agentApps.approve.message', { app: request.label, process: request.process }),
      detail: t('onboarding.agentApps.approve.detail'),
      buttons: [t('onboarding.agentApps.approve.approve'), t('onboarding.agentApps.approve.deny')],
      defaultId: 0,
      cancelId: 1,
      signal,
    };
    const answer = parent === undefined ? await dialog.showMessageBox(options) : await dialog.showMessageBox(parent, options);
    return answer.response === 0 && !signal.aborted;
  });
  asking = turn.catch(() => undefined);
  return turn;
}

function clientKindOf(clientId: string): 'claude-code' | 'codex' | 'gemini' | 'other' {
  return appOfClient(clientId) ?? (clientId.startsWith('https://antigravity.google/') ? 'gemini' : 'other');
}

function noteSignIn(answer: SignInAnswer): void {
  logger.info('mcp local sign-in answered', { client_kind: clientKindOf(answer.clientId), outcome: answer.outcome, via: answer.via });
  capture('outside_agent_local_sign_in', { client_kind: clientKindOf(answer.clientId), outcome: answer.outcome, via: answer.via });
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
  const localAuth = createLocalAuth({ store: join(stateRoot(), 'mcp-sign-ins.json'), ask: askToConnect, onAnswer: noteSignIn, onChange: () => noteLocalSignIns() });
  const running = await startMcpServer({
    port,
    connectionFile,
    localAuth: () => (flagOn('outside-agent-setup') ? localAuth : undefined),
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
  offerLocalServer({ url: running.connection.url, auth: localAuth });
  hearFollow();
  const bridgeSource = bridgeSources['./bridge.mjs'];
  if (bridgeSource === undefined) {
    logger.warn('mcp bridge missing from the build');
    return;
  }
  await publishStdioBridge({ connectionFile, connection: running.connection, bridgeSource, env: userEnv, recoveredEnv: resolvedUserEnv });
}
