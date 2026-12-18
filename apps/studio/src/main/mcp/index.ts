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
import { capabilities } from '../cloud/capabilities.js';
import { SHOW_ONLOOK_URL } from '../telemetry/attribution-links.js';
import type { OutsideAgentName } from '@studio/events';
import type { OutsideAgentClientApp, OutsideAgentGuideReader } from '../telemetry/events.js';
import { noteLocalSignIns, offerLocalStartup, reportAgentAppActivity } from './agent-app-host.js';
import { agentNameOfSession, appOf, appOfSession, clientVersionOf, guideReaderOf, kindOf, kindOfSession, macFor, sessionPolicy, telemetryCallId, telemetryKind, telemetrySessionId, type ClientKind, type Via } from './clients.js';
import { mcpPortFor, startMcpServer } from './server.js';
import { primerFor } from './primer.js';
import { shownFingerprint } from './shown.js';
import { bridgeSource } from './bridge-source.js';
import { publishStdioBridge } from './stdio.js';
import { endAgentSession, hearFollowChanges } from './cursor-tools.js';
import { registerTools, revealProject } from './tools.js';
import { endAgentVisits } from './visit-telemetry.js';
import { hostedExecutor } from './hosted.js';
import { offerAgentRelay } from '../cloud/index.js';
import { dialogParent } from '../window/host.js';
import { alertMessage, appOfClient, createLocalAuth, type AskRequest, type SignInAnswer } from './local-auth.js';
import { appKeyOf, appKeyOfApproval, appKeyOfClient, connectedAppsIn, createFirstReplies, type Arrival, type FirstReplies } from './first-connection.js';
import { outsideAgentDisplayName } from '@studio/events';
import { frontNow } from './tools.js';
import { setupGuide } from './setup-guide.js';
import { readOnboardingState } from '../onboarding/state.js';

const logger = log('mcp');

let firstReplies: FirstReplies | undefined;

function firstReplyIn(seat: string | undefined, via: Via): (() => string | undefined) | undefined {
  if (seat === undefined) return undefined;
  return () => firstReplies?.firstReply(seat, macFor(via));
}

const IS_FIRST_ON_MAC: Record<Arrival, { is_first_on_mac?: boolean }> = { new: { is_first_on_mac: true }, returning: { is_first_on_mac: false }, unrecorded: {} };

const appField = (app: OutsideAgentClientApp | undefined): { client_app?: OutsideAgentClientApp } => (app === undefined ? {} : { client_app: app });

function sessionField(sessionId: string | undefined): { mcp_session_id?: string } {
  const id = telemetrySessionId(sessionId);
  return id === undefined ? {} : { mcp_session_id: id };
}

function callField(sessionId: string | undefined, requestId: string | number | undefined): { call_id?: string } {
  const id = telemetryCallId(sessionId, requestId);
  return id === undefined ? {} : { call_id: id };
}

/** @parked ONL-2765 */
export function serverFor(clientKind: ClientKind, from: OutsideAgentName, via: Via, seat?: string, appName?: string): McpServer {
  if (via === 'cloud' && seat !== undefined) firstReplies?.seated(seat, { key: appKeyOf(clientKind, appName), label: outsideAgentDisplayName(from) ?? undefined });
  const server = new McpServer({ name: 'onlook', title: 'Onlook', version: app.getVersion(), websiteUrl: 'https://onlook.dev' }, { instructions: primerFor(clientKind) });
  const clientApp = via === 'local' ? appOfSession(seat) : appOf(appName);
  registerTools(
    server,
    clientKind,
    {
      called: (tool, ended, durationMs, requestId) => {
        const from = via === 'local' ? { ...appField(clientApp), ...sessionField(seat), ...callField(seat, requestId) } : appField(clientApp);
        capture('outside_agent_tool_called', { client_kind: telemetryKind(clientKind), ...from, tool, ...ended, via, duration_ms: durationMs });
        reportAgentAppActivity(clientKind, 'called', via);
      },
      firstReply: firstReplyIn(seat, via),
      ...(clientApp === undefined ? {} : { app: clientApp }),
    },
    from,
    seat,
    via,
  );
  return server;
}

let asking: Promise<unknown> = Promise.resolve();

/** One dialog at a time, in front of everything: the person is in their agent app, waiting on this answer. */
function askToConnect(request: AskRequest, signal: AbortSignal): Promise<boolean> {
  const turn = asking.then(async () => {
    if (signal.aborted) return false;
    app.focus({ steal: true });
    const parent = dialogParent();
    parent?.show();
    parent?.focus();
    const options: Electron.MessageBoxOptions = {
      type: 'question',
      title: t('app.name'),
      message: alertMessage(request),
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

const guideReaders = new Set<OutsideAgentGuideReader>();

function noteGuideRead(userAgent: string | undefined): void {
  const reader = guideReaderOf(userAgent);
  if (guideReaders.has(reader) || !capture('outside_agent_setup_guide_read', { reader })) return;
  guideReaders.add(reader);
  logger.info('mcp setup guide read', { reader });
}

export async function startOutsideAgentServer(): Promise<void> {
  let isFollowHeard = false;
  const hearFollow = (): void => {
    if (isFollowHeard) return;
    isFollowHeard = true;
    hearFollowChanges(revealProject);
  };
  const connectionFile = join(stateRoot(), 'mcp.json');
  const localAuth = createLocalAuth({ store: join(stateRoot(), 'mcp-sign-ins.json'), ask: askToConnect, onAnswer: noteSignIn, onChange: () => noteLocalSignIns(), ...(capabilities().links ? { openOnlookUrl: SHOW_ONLOOK_URL } : {}) });
  firstReplies = createFirstReplies(connectedAppsIn({ root: stateRoot(), connectionFile }, { approvals: () => localAuth.approvals(), hasOnboarded: () => readOnboardingState().hasOnboarded }), { front: frontNow });
  whenFlagOn('cloud-mcp', () => {
    hearFollow();
    offerAgentRelay(hostedExecutor((kind, from, seat, appName) => serverFor(kind, from, 'cloud', seat, appName)), { appVersion: app.getVersion() });
  });
  const port = mcpPortFor({ enabled: flagOn('local-mcp-server'), packaged: app.isPackaged, switches: devSwitches });
  if (port === undefined) return;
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
  const startup = startMcpServer({
    port,
    connectionFile,
    localAuth,
    guide: (connection) => setupGuide({ url: connection.url, connectionFile }),
    onGuideRead: noteGuideRead,
    build: (sessionId) => serverFor(kindOfSession(sessionId), agentNameOfSession(sessionId), 'local', sessionId),
    ...sessionPolicy(shownTo),
    onSessionEnd: (sessionId) => {
      firstReplies?.ended(sessionId);
      endAgentSession(sessionId);
      void endAgentVisits(sessionId);
    },
    onConnect: (client, sessionId, authorization) => {
      const approval = localAuth.approvalFor(authorization);
      const kind = kindOf(client.name);
      const clientApp = appOf(client.name);
      const clientVersion = clientVersionOf(client.version);
      logger.info('mcp client connected', { client: clientApp ?? telemetryKind(kind), version: clientVersion ?? 'none' });
      const arrival = firstReplies?.connected(sessionId, { key: approval === undefined ? appKeyOfClient(client.name) : appKeyOfApproval(approval), label: approval?.label ?? outsideAgentDisplayName(agentNameOfSession(sessionId)) ?? undefined }) ?? 'returning';
      capture('outside_agent_connected', { client_kind: telemetryKind(kind), ...IS_FIRST_ON_MAC[arrival], ...appField(clientApp), ...(clientVersion === undefined ? {} : { client_version: clientVersion }), auth: approval === undefined ? 'connection_file' : 'sign_in', ...sessionField(sessionId) });
      reportAgentAppActivity(kind, 'connected', 'local');
    },
  });
  const local = startup.then((result) => {
    if (result.phase === 'failed') {
      capture('outside_agent_server_start_failed', { reason: result.failure.reason });
      return result;
    }
    return { phase: 'listening' as const, server: { url: result.connection.url, auth: localAuth } };
  });
  await offerLocalStartup(local);
  const running = await startup;
  if (running.phase === 'failed') return;
  hearFollow();
  if (bridgeSource === undefined) {
    logger.warn('mcp bridge missing from the build');
    return;
  }
  await publishStdioBridge({ connectionFile, connection: running.connection, bridgeSource, env: userEnv, recoveredEnv: resolvedUserEnv });
}
