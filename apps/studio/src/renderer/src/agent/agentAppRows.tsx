import { useEffect, useState } from 'react';
import { Icon, type IconType } from '@astryxdesign/core/Icon';
import { setupGuideUrl } from '@studio/events';
import type { AgentAccessGrant, AgentAccessKind, AgentAppConnectPlan, AgentAppId, AgentAppRow, AgentSignIn, OutsideAgentSetupEntryPoint } from '@studio/events';
import { t, type StringKey } from '@studio/i18n';
import type { AgentAppActionHover, AgentAppGroupLink, AgentAppPromptRowProps, AgentAppRowProps } from '@studio/onboarding-ui';
import { AiProvidersIcon, AntigravityMarkIcon, CircleCheckIcon, ClaudeCodeMarkIcon, ClaudeMarkIcon, CopyIcon, OpenAiCodexMarkIcon, OpenAiMarkIcon, OpenExternalIcon, OtherAgentAppsIcon } from '../icons/glyphs.js';
import { openAccountLink } from '../agents/accountLinks.js';
import { useFlag } from '../flags/store.js';
import {
  agentAppView,
  connectAgentApp,
  enterAgentSetup,
  noteCopied,
  notePress,
  removeAgentApp,
  removeLocalSignIn,
  reportSetupStep,
  shownAgentApps,
  signInAgentApp,
  signOutAgent,
  subscribeToAgentApps,
  useAgentAppsStore,
  type AgentAppAction,
  type AgentAppPlace,
  type AgentAppStatus,
  type AgentAppView,
  type AgentAppsState,
  isLocalApp,
  placeOf,
} from './agentApps.js';
import { agentAppOf, lastUsedText, useAgentAccessStore, watchAgentAccess } from './agentAccess.js';

const MARK: Record<AgentAppId, IconType> = {
  'claude-code': ClaudeCodeMarkIcon,
  codex: OpenAiCodexMarkIcon,
  'claude-desktop': ClaudeMarkIcon,
  antigravity: AntigravityMarkIcon,
};

export function agentAppGlyph(id: AgentAppId): React.ReactNode {
  return <Icon icon={MARK[id]} size="md" color="inherit" />;
}

const NAME: Record<AgentAppId, StringKey> = {
  'claude-code': 'onboarding.agentApps.name.claude-code',
  codex: 'onboarding.agentApps.name.codex',
  'claude-desktop': 'onboarding.agentApps.name.claude-desktop',
  antigravity: 'onboarding.agentApps.name.antigravity',
};

export function agentAppName(id: AgentAppId): string {
  return t(NAME[id]);
}

const STATUS: Record<Exclude<AgentAppStatus, 'installed' | 'unchecked' | 'no-server' | 'signed-out' | 'signing-in' | 'sign-in-failed' | 'scope-conflict'>, StringKey> = {
  checking: 'settings.readiness.checking',
  connected: 'onboarding.tile.connected',
  working: 'onboarding.agentApps.status.working',
  stale: 'onboarding.agentApps.status.stale',
  'not-installed': 'onboarding.agentApps.status.notInstalled',
  leftover: 'onboarding.agentApps.status.leftover',
  'access-kept': 'onboarding.agentApps.status.accessKept',
  failed: 'onboarding.agentApps.status.failed',
  taken: 'onboarding.agentApps.status.taken',
};

/** A row set up but not signed in gives its app's own way to sign in: /mcp in Claude Code, the browser for the rest. */
function signInLine(row: Pick<AgentAppRow, 'id'>, status: 'signed-out' | 'signing-in' | 'sign-in-failed'): StringKey {
  const isClaudeCode = row.id === 'claude-code';
  switch (status) {
    case 'signed-out':
      return isClaudeCode ? 'onboarding.agentApps.status.signedOut.claude-code' : 'onboarding.agentApps.status.signedOut.browser';
    case 'signing-in':
      return 'onboarding.tile.signingIn';
    case 'sign-in-failed':
      return isClaudeCode ? 'onboarding.agentApps.status.signInFailed.claude-code' : 'onboarding.agentApps.status.signInFailed.browser';
  }
}

/** Before its button is pressed, a row says what the button will do; a row Onlook can't connect never reads idle. */
const IDLE: Record<AgentAppId, StringKey> = {
  'claude-code': 'onboarding.agentApps.idle.claude-code',
  codex: 'onboarding.agentApps.idle.codex',
  'claude-desktop': 'onboarding.agentApps.idle.claude-desktop',
  antigravity: 'onboarding.agentApps.status.leftover',
};

const ACTION: Record<AgentAppAction, StringKey> = {
  connect: 'onboarding.agentApps.connect',
  remove: 'onboarding.agentApps.remove',
  reconnect: 'onboarding.agentApps.reconnect',
  retry: 'onboarding.action.retry',
  replace: 'onboarding.agentApps.replace',
  'sign-in': 'onboarding.action.signIn',
  'sign-in-again': 'onboarding.action.signInAgain',
  get: 'onboarding.agentApps.get',
  'copy-prompt': 'onboarding.agentApps.copyPrompt',
  help: 'onboarding.agentApps.help',
};

const AGENT_APPS_HELP = 'https://docs.onlook.com/setup/agent-apps';

/** Each app's own download or install page: Claude Code and Codex install from the command line, so theirs is the install docs. */
const GET_PAGE: Record<AgentAppId, string> = {
  'claude-code': 'https://code.claude.com/docs/en/quickstart',
  codex: 'https://developers.openai.com/codex/cli',
  'claude-desktop': 'https://claude.com/download',
  antigravity: 'https://antigravity.google/download',
};

function actionLabel(id: AgentAppId, action: AgentAppAction): string {
  return action === 'get' ? t('onboarding.agentApps.get', { app: agentAppName(id) }) : t(ACTION[action]);
}

function startAgentAppAction(id: AgentAppId, action: AgentAppAction): Promise<void> | undefined {
  switch (action) {
    case 'connect':
    case 'reconnect':
    case 'retry':
      return connectAgentApp(id);
    case 'replace':
      return connectAgentApp(id, { replace: true });
    case 'remove':
      return removeAgentApp(id);
    case 'sign-in':
    case 'sign-in-again':
      return signInAgentApp(id);
    case 'get':
      openAccountLink(GET_PAGE[id]);
      return undefined;
    case 'copy-prompt':
      return copyRowPrompt(id);
    case 'help':
      reportSetupStep('help_opened', { id });
      openAccountLink(AGENT_APPS_HELP);
      return undefined;
  }
}

async function copyRowPrompt(id: AgentAppId): Promise<void> {
  const { localUrl, connectionFile } = useAgentAppsStore.getState();
  if (localUrl === undefined) return;
  try {
    await navigator.clipboard.writeText(otherAgentsPrompt({ localUrl, connectionFile }));
  } catch {
    return;
  }
  noteCopied(id, COPIED_FOR_MS);
}

function runAgentAppAction(id: AgentAppId, action: AgentAppAction, from: 'action' | 'secondary' = 'action'): void {
  notePress(id, from);
  void startAgentAppAction(id, action);
}

/** Claude's changes happen on claude.ai, so its row names what opens rather than saying "Adding" or "sign-in". */
function opensElsewhere(id: AgentAppId, running: AgentAppAction): string | undefined {
  if (id === 'claude-desktop' && running !== 'remove' && running !== 'get') return t('onboarding.agentApps.busy.opening', { app: 'claude.ai' });
  return undefined;
}

/** What a busy row is doing, in place of its status line; the change running is the one its pressed button started. */
function busyLine(id: AgentAppId, running: AgentAppAction): string | undefined {
  const opening = opensElsewhere(id, running);
  if (opening !== undefined) return opening;
  switch (running) {
    case 'connect':
    case 'retry':
      return t('onboarding.agentApps.busy.adding');
    case 'reconnect':
      return t('onboarding.agentApps.busy.updating');
    case 'replace':
      return t('onboarding.agentApps.busy.replacing');
    case 'remove':
      return t('onboarding.agentApps.busy.removing');
    case 'sign-in':
    case 'sign-in-again':
      return t('onboarding.tile.signingIn');
    case 'get':
    case 'copy-prompt':
    case 'help':
      return undefined;
  }
}

/** With no server the list says so once, above it; a row keeps only what is its own, so an old entry still reads out of date beside its Remove (not "Updates its old Onlook address": Reconnect can't run). */
function statusLine(row: Pick<AgentAppRow, 'id' | 'canSignIn' | 'scopeConflictFolder'>, view: AgentAppView): string {
  if (view.status === 'no-server') return view.action === 'remove' ? t('onboarding.tile.outdated') : '';
  if (view.isCopied === true) return t('onboarding.agentApps.status.copied', { app: agentAppName(row.id) });
  const { status } = view;
  if (status === 'scope-conflict') return t('onboarding.agentApps.status.scopeConflict', { folder: row.scopeConflictFolder ?? '' });
  if (status === 'unchecked') return '';
  const line = status === 'installed' ? IDLE[row.id] : status === 'signed-out' || status === 'signing-in' || status === 'sign-in-failed' ? signInLine(row, status) : STATUS[status];
  return t(line, { app: agentAppName(row.id) });
}

const AFTER: Record<NonNullable<AgentAppConnectPlan['after']>, StringKey> = {
  'signs-in': 'onboarding.agentApps.does.signsIn',
  'opens-browser': 'onboarding.agentApps.does.opensBrowser',
};

/** Connect's command, the file it changes besides and what follows, word for word from main's own plan. */
function connectHover(id: AgentAppId, plan: AgentAppConnectPlan): AgentAppActionHover {
  return {
    label: t('onboarding.agentApps.does.runs'),
    ...(plan.command === undefined ? {} : { command: plan.command }),
    notes: plan.files.map((file) => ({ template: t('onboarding.agentApps.does.alsoChanges'), file })),
    ...(plan.after === undefined ? {} : { after: t(AFTER[plan.after], { app: agentAppName(id) }) }),
  };
}

export function agentAppRowProps(row: Pick<AgentAppRow, 'id' | 'canSignIn' | 'connects' | 'scopeConflictFolder'>, view: AgentAppView, pressed?: 'secondary'): AgentAppRowProps {
  const { action, secondary } = view;
  const hover = action === 'connect' && row.connects?.command !== undefined ? connectHover(row.id, row.connects) : undefined;
  const isConnected = view.status === 'connected' || view.status === 'working';
  const running = pressed === 'secondary' && secondary !== undefined ? secondary : action;
  const busy = view.isBusy && running !== undefined ? busyLine(view.id, running) : undefined;
  return {
    id: view.id,
    name: agentAppName(view.id),
    glyph: agentAppGlyph(view.id),
    status: statusLine(row, view),
    ...(busy === undefined ? {} : { busyStatus: busy }),
    isLive: isConnected && !view.isBusy && (view.tone === 'live' || view.tone === 'done'),
    isMuted: view.status === 'not-installed' || view.status === 'leftover' || view.status === 'no-server',
    isWaiting: view.status === 'signing-in',
    isBusy: view.isBusy,
    ...(view.isBusy && pressed !== undefined && secondary !== undefined ? { busyAction: pressed } : {}),
    ...(action === undefined ? {} : { action: { label: actionLabel(view.id, action), ...(action === 'get' || action === 'help' ? { icon: <OpenExternalIcon /> } : {}), ...(hover === undefined ? {} : { hover }), onPress: () => runAgentAppAction(view.id, action) } }),
    ...(secondary === undefined ? {} : { secondaryAction: { label: actionLabel(view.id, secondary), onPress: () => runAgentAppAction(view.id, secondary, 'secondary') } }),
  };
}

const LIST_ORDER: readonly AgentAppId[] = ['claude-code', 'codex', 'claude-desktop', 'antigravity'];

type RowFacts = Parameters<typeof agentAppView>[1];

/**
 * With no server, an app that isn't installed reads like the rest: name only, no Get. Installing it would still leave
 * nothing to connect to, so a live Get would be the one path the list seems to offer around its own notice.
 */
const quietWithoutServer = ({ action: _get, ...props }: AgentAppRowProps): AgentAppRowProps => ({ ...props, status: '' });

export function agentAppList(rows: readonly AgentAppRow[], facts: RowFacts & { pressed?: AgentAppsState['pressed']; localUrl?: string | undefined; isCloudOn?: boolean; place?: AgentAppPlace }): AgentAppRowProps[] {
  const shown = shownAgentApps(rows, facts.isCloudOn === true);
  const serverMissing = 'localUrl' in facts && isServerMissing(shown, { ...facts, localUrl: facts.localUrl });
  return shown
    .filter((row) => facts.place === undefined || placeOf(row.id) === facts.place)
    .sort((a, b) => LIST_ORDER.indexOf(a.id) - LIST_ORDER.indexOf(b.id))
    .map((row) => {
      const view = agentAppView(row, facts);
      const props = agentAppRowProps(row, view, facts.pressed?.[row.id]);
      return serverMissing && view.status === 'not-installed' ? quietWithoutServer(props) : props;
    });
}

/** Onlook MCP is out of reach for the whole list: the local server isn't listening, or a change just refused for want of it. */
export function isServerMissing(rows: readonly AgentAppRow[], facts: RowFacts & { localUrl: string | undefined }): boolean {
  if (rows.length === 0) return false;
  return facts.localUrl === undefined || rows.some((row) => isLocalApp(row.id) && agentAppView(row, facts).status === 'no-server');
}

export function useServerMissing(): boolean {
  return useAgentAppsStore((state) => isServerMissing(state.rows, state));
}

export function useLocalServerFailureNotice(): string | undefined {
  const failure = useAgentAppsStore((state) => state.localServerFailure);
  if (failure === undefined) return undefined;
  const { port, reason } = failure;
  switch (reason) {
    case 'port-in-use': return t('onboarding.agentApps.portInUse', { port });
    case 'port-blocked': return t('onboarding.agentApps.portBlocked', { port });
    case 'other': return t('onboarding.agentApps.serverStartFailed', { port });
  }
}

export function useAgentAppRows(place: AgentAppPlace): AgentAppRowProps[] {
  const rows = useAgentAppsStore((state) => state.rows);
  const busy = useAgentAppsStore((state) => state.busy);
  const connecting = useAgentAppsStore((state) => state.connecting);
  const checking = useAgentAppsStore((state) => state.checking);
  const pressed = useAgentAppsStore((state) => state.pressed);
  const failures = useAgentAppsStore((state) => state.failures);
  const reached = useAgentAppsStore((state) => state.reached);
  const arrived = useAgentAppsStore((state) => state.arrived);
  const signIns = useAgentAppsStore((state) => state.signIns);
  const claudeChatGrant = useAgentAppsStore((state) => state.claudeChatGrant);
  const isClaudeChatRevokeFailed = useAgentAppsStore((state) => state.isClaudeChatRevokeFailed);
  const localUrl = useAgentAppsStore((state) => state.localUrl);
  const copied = useAgentAppsStore((state) => state.copied);
  const isCloudOn = useFlag('cloudMcp');
  return agentAppList(rows, { busy, connecting, checking, pressed, failures, signIns, reached, arrived, claudeChatGrant, isClaudeChatRevokeFailed, localUrl, copied, isCloudOn, place });
}

/** The local section's link to the setup docs. */
export function setupGuideLink(): AgentAppGroupLink {
  return {
    label: t('onboarding.agentApps.setupGuide'),
    icon: <OpenExternalIcon />,
    onPress: () => {
      reportSetupStep('help_opened');
      openAccountLink(AGENT_APPS_HELP);
    },
  };
}

/** Approvals no row accounts for: Claude Code's and Codex's belong to their rows once those are set up here. */
export function otherLocalSignIns(signIns: readonly AgentSignIn[], rows: readonly Pick<AgentAppRow, 'id' | 'entry'>[]): AgentSignIn[] {
  const setUpHere = rows.filter((row) => row.entry === 'current' || row.entry === 'stale').map((row) => row.id);
  return signIns.filter((signIn) => signIn.app === undefined || !setUpHere.includes(signIn.app));
}

export function useLocalSignInRows(): AgentAppRowProps[] {
  const signIns = useAgentAppsStore((state) => state.localSignIns);
  const rows = useAgentAppsStore((state) => state.rows);
  const removing = useAgentAppsStore((state) => state.removingSignIns);
  return otherLocalSignIns(signIns, rows).map((signIn) => ({
    id: `local-${signIn.clientId}`,
    name: signIn.app === undefined ? signIn.name : agentAppName(signIn.app),
    glyph: signIn.app === undefined ? <Icon icon={AiProvidersIcon} size="md" color="inherit" /> : agentAppGlyph(signIn.app),
    status: t(signIn.isSelfNamed ? 'settings.agentApps.approved.selfNamed' : 'settings.agentApps.approved.line'),
    isBusy: removing.includes(signIn.clientId),
    busyStatus: t('settings.agentApps.approved.removing'),
    action: { label: t('onboarding.agentApps.remove'), onPress: () => void removeLocalSignIn(signIn.clientId) },
  }));
}

/** Grants no row above accounts for: Claude chat's is its connector's, and an app set up here is taken to hold its own. */
export function otherAgentGrants(grants: readonly AgentAccessGrant[], rows: readonly Pick<AgentAppRow, 'id' | 'entry'>[]): AgentAccessGrant[] {
  const setUpHere = rows.filter((row) => row.entry === 'current' || row.entry === 'stale').map((row) => row.id);
  return grants.filter((grant) => {
    if (grant.kind === 'claude-ai') return false;
    const app = agentAppOf(grant.kind);
    return app === undefined || !setUpHere.includes(app);
  });
}

const KIND_MARK: Partial<Record<AgentAccessKind, IconType>> = { 'claude-code': ClaudeCodeMarkIcon, codex: OpenAiCodexMarkIcon, chatgpt: OpenAiMarkIcon, antigravity: AntigravityMarkIcon };

export function useOtherAgentRows(): AgentAppRowProps[] {
  const phase = useAgentAccessStore((state) => state.phase);
  const grants = useAgentAccessStore((state) => state.grants);
  const loadedAt = useAgentAccessStore((state) => state.loadedAt);
  const revoking = useAgentAccessStore((state) => state.revoking);
  const revokeFailed = useAgentAccessStore((state) => state.revokeFailed);
  const rows = useAgentAppsStore((state) => state.rows);
  const signingOut = useAgentAppsStore((state) => state.signingOut);
  if (phase !== 'ready') return [];
  return otherAgentGrants(grants, rows).map((grant) => {
    const app = agentAppOf(grant.kind);
    const lastUsed = lastUsedText(grant.lastUsedAt, loadedAt);
    return {
      id: `grant-${grant.clientId}`,
      name: app === undefined ? grant.name : agentAppName(app),
      glyph: <Icon icon={KIND_MARK[grant.kind] ?? AiProvidersIcon} size="md" color="inherit" />,
      status:
        revokeFailed === grant.clientId
          ? t('account.agentAccess.revokeFailed')
          : app === undefined
            ? t(lastUsed.key, lastUsed.params)
            : t('account.agentAccess.notConnectedHere', { lastUsed: t(lastUsed.key, lastUsed.params) }),
      isBusy: revoking === grant.clientId || signingOut.includes(grant.clientId),
      busyStatus: t('account.agentAccess.busy.signingOut'),
      action: { label: t('account.agentAccess.revoke'), onPress: () => void signOutAgent(grant.clientId) },
    };
  });
}

export function otherAgentsPrompt(where: { localUrl: string; connectionFile: string | undefined }): string {
  return t('onboarding.agentApps.other.localPrompt', { url: where.localUrl, path: where.connectionFile ?? 'mcp.json', guide: setupGuideUrl(where.localUrl), docs: AGENT_APPS_HELP, docsGuide: 'https://docs.onlook.com/agents/setup.md' });
}

export const COPIED_FOR_MS = 2_000;

export interface PromptRowState {
  isOpen: boolean;
  isCopied: boolean;
  show: () => void;
  /** Copies `text` when given, for a prompt that arrived after this render. */
  copy: (text?: string) => Promise<void>;
}

/** Copied reads for two seconds after each copy, then the button offers the copy again. */
export function usePromptRow(writeText: (text: string) => Promise<void>, prompt: string): PromptRowState {
  const [isOpen, setOpen] = useState(false);
  const [copied, setCopied] = useState<number | null>(null);
  useEffect(() => {
    if (copied === null) return undefined;
    const timer = setTimeout(() => setCopied(null), COPIED_FOR_MS);
    return () => clearTimeout(timer);
  }, [copied]);
  return {
    isOpen,
    isCopied: copied !== null,
    show: () => setOpen(true),
    copy: async (text = prompt) => {
      try {
        await writeText(text);
      } catch {
        return;
      }
      reportSetupStep('prompt_copied');
      setCopied((count) => (count ?? 0) + 1);
    },
  };
}

export function usePromptRowProps(): AgentAppPromptRowProps {
  const localUrl = useAgentAppsStore((state) => state.localUrl);
  const connectionFile = useAgentAppsStore((state) => state.connectionFile);
  const prompt = localUrl === undefined ? '' : otherAgentsPrompt({ localUrl, connectionFile });
  const row = usePromptRow((text) => navigator.clipboard.writeText(text), prompt);
  return {
    name: t('onboarding.agentApps.diy.name'),
    line: t('onboarding.agentApps.diy.line'),
    glyph: <Icon icon={OtherAgentAppsIcon} size="md" color="inherit" />,
    prompt,
    isOpen: row.isOpen,
    isCopied: row.isCopied,
    showLabel: t('onboarding.agentApps.showPrompt'),
    copyLabel: t('onboarding.agentApps.copyPrompt'),
    copiedLabel: t('onboarding.agentApps.copied'),
    copyGlyph: <CopyIcon />,
    copiedGlyph: <CircleCheckIcon width={16} height={16} aria-hidden="true" />,
    onShow: row.show,
    onCopy: () => void row.copy(),
  };
}

/** The prompt row with no server: muted with the rest and offering nothing, since a pasted prompt can't reach a server that isn't there. */
export function quietPromptRow(prompt: Pick<AgentAppPromptRowProps, 'name' | 'glyph'>): AgentAppRowProps {
  return { id: 'diy-row', name: prompt.name, glyph: prompt.glyph, status: '', isMuted: true };
}

/** Keeps a view hearing agent activity and sign-ins whether or not a setup surface shows. */
export function AgentAppsSubscription(): null {
  useEffect(() => subscribeToAgentApps(), []);
  return null;
}

/** While a setup surface shows, its changes report from where it was reached. */
export function useAgentSetupSurface(entryPoint: OutsideAgentSetupEntryPoint | null): void {
  useEffect(() => {
    if (entryPoint === null) return undefined;
    return enterAgentSetup(entryPoint);
  }, [entryPoint]);
  const isShowing = entryPoint !== null;
  useEffect(() => (isShowing ? watchAgentAccess() : undefined), [isShowing]);
}
