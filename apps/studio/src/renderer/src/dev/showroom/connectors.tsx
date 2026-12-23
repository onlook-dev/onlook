import { useLayoutEffect, useRef, useState } from 'react';
import { emptyState, type AgentConnector, type ConnectorInventory, type HarnessId, type PermissionMode, type TranscriptItem } from '@studio/events';
import { ChatPanel, ToolCalls } from '@studio/chat-ui';
import { CHAT_FIXTURE_STRINGS, tool } from '../ChatFixture.js';
import { ConnectorsMenu } from '../../chat/connectors/ConnectorsMenu.js';
import { ConnectorsNotice } from '../../chat/connectors/ConnectorsNotice.js';
import { TrustProjectTools, type ProjectTool } from '../../chat/connectors/TrustProjectTools.js';
import { ModelEffortMenu } from '../../chat/ModelEffortMenu.js';
import { PermissionRow } from '../../chat/PermissionRow.js';
import { composerControls, permissionModeControls } from '../../chat/composerControls.js';
import { ForwardIcon } from '../../icons/glyphs.js';
import { TipsPill } from '../../chat/TipsPill.js';
import { t } from '@studio/i18n';
import { noop, type Gallery } from './Showroom.js';

const SERVERS: AgentConnector[] = [
  { id: 'design', name: 'Design workspace', featured: 'figma', state: 'connected' },
  { id: 'search', name: 'Search', state: 'connected' },
  { id: 'library', name: 'Design library', state: 'needs-sign-in' },
  { id: 'broken', name: 'Local tools', state: 'failed', error: 'Connection refused' },
  { id: 'boot', name: 'Documentation', state: 'starting' },
  { id: 'off', name: 'Archive', state: 'off' },
];

const EVERY_STATE = ['connected', 'starting', 'needs-sign-in', 'failed', 'off', 'adding', 'awaiting-sign-in', 'sign-in-failed'] as const;

/** Every status a row can show, each on the longest name the fixtures hold, so a status that crowds the name out is visible (ONL-3181). */
const LONGEST_ROWS: AgentConnector[] = [
  ...EVERY_STATE.map((state) => ({ id: state, name: 'claude.ai Linear', state, ...(state === 'failed' ? { error: 'Connection refused' } : {}) })),
  ...(['needs-sign-in', 'failed', 'sign-in-failed', 'awaiting-sign-in'] as const).map((state) => ({ id: `cloud-${state}`, name: 'claude.ai Linear', state, managedExternally: true as const })),
  { id: 'mobbin', name: 'claude.ai Mobbin', featured: 'mobbin', state: 'awaiting-sign-in', managedExternally: true },
  { id: 'long', name: 'storybook-mcp-local-dev-server-for-the-design-system', state: 'needs-sign-in' },
];

function Menu({ state }: { state: string }): React.JSX.Element {
  const root = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const item = root.current?.querySelector<HTMLElement>(state.startsWith('rows-') ? '[data-testid="chat-connectors-row"][role="menuitem"]' : '[role="menuitem"]');
    if (state.endsWith('focus')) item?.focus();
    if (state.endsWith('hover')) item?.setAttribute('data-menu-hover', 'true');
  }, [state]);
  const signInState = state === 'adding' || state === 'awaiting-sign-in' || state === 'sign-in-failed' || state === 'needs-sign-in' || state === 'failed' ? state : undefined;
  let inventory: ConnectorInventory | undefined;
  if (state === 'loading') inventory = undefined;
  else if (state === 'unavailable') inventory = { servers: [], unavailable: true };
  else if (state === 'empty') inventory = { servers: [] };
  else if (signInState) inventory = { servers: [...SERVERS, { id: 'mobbin', name: 'Mobbin', featured: 'mobbin', state: signInState }] };
  else if (state === 'rows-sign-in' || state === 'rows-sign-in-failed' || state === 'rows-starting') inventory = { servers: SERVERS.map((server) => server.id === 'library' ? { ...server, state: state === 'rows-sign-in' ? 'awaiting-sign-in' : state === 'rows-sign-in-failed' ? 'sign-in-failed' : 'starting' } : server) };
  else if (state === 'rows-longest') inventory = { servers: LONGEST_ROWS };
  else if (state === 'rows-cloud') inventory = { servers: [...SERVERS, { id: 'mobbin', name: 'claude.ai Mobbin', featured: 'mobbin', state: 'needs-sign-in', managedExternally: true }, { id: 'cloud', name: 'claude.ai Linear', state: 'needs-sign-in', managedExternally: true }] };
  else if (state === 'rows-cloud-handoff') inventory = { servers: [...SERVERS, { id: 'mobbin', name: 'claude.ai Mobbin', featured: 'mobbin', state: 'awaiting-sign-in', managedExternally: true }, { id: 'cloud', name: 'claude.ai Linear', state: 'awaiting-sign-in', managedExternally: true }] };
  else inventory = { servers: SERVERS };
  return <div ref={root}><style>{'[data-menu-hover] { background: var(--color-overlay-hover); --menu-detail-color: var(--color-on-dark); }'}</style><ConnectorsMenu agent="claude" inventory={inventory} recentIds={state === 'rows-added' ? new Set(['search']) : undefined} onAdd={noop} onAct={noop} defaultExpanded={state === 'expanded' || state.startsWith('rows-')} /></div>;
}

/**
 * The whole account-managed hand-off on a scripted connector: the click opens the browser, and the
 * return that refreshes the inventory is a timer, since no Claude account is signed in here (ONL-3181).
 */
function CloudReturn(): React.JSX.Element {
  const [state, setState] = useState<'needs-sign-in' | 'awaiting-sign-in' | 'connected'>('needs-sign-in');
  useLayoutEffect(() => {
    if (state !== 'awaiting-sign-in') return;
    const timer = setTimeout(() => { setState('connected'); }, 2000);
    return () => { clearTimeout(timer); };
  }, [state]);
  const servers: AgentConnector[] = [...SERVERS, { id: 'mobbin', name: 'claude.ai Mobbin', featured: 'mobbin', state, managedExternally: true }];
  return <ConnectorsMenu agent="claude" inventory={{ servers }} onAdd={noop} onAct={() => { setState('awaiting-sign-in'); }} defaultExpanded />;
}

const QUIET_TOOLS: AgentConnector[] = [...(['Notion', 'Linear', 'GitHub', 'context7'] as const).map((name): AgentConnector => ({ id: name.toLowerCase(), name, state: 'connected' })), { id: 'playwright', name: 'playwright', state: 'off' }];
const ACCOUNT_TOOLS: AgentConnector[] = [
  { id: 'notion', name: 'Notion', state: 'connected' }, { id: 'linear', name: 'Linear', state: 'connected' }, { id: 'github', name: 'GitHub', state: 'connected' },
  { id: 'slack', name: 'Slack', state: 'needs-sign-in' }, { id: 'sentry', name: 'Sentry', state: 'failed', error: 'Connection closed' },
  { id: 'claude.ai Claude Docs', name: 'claude.ai Claude Docs', state: 'connected', managedExternally: true },
];
const EVERY_TOOL: AgentConnector[] = [
  { id: 'notion', name: 'Notion', state: 'connected' }, { id: 'linear', name: 'Linear', state: 'starting' }, { id: 'github', name: 'GitHub', state: 'off' },
  { id: 'slack', name: 'Slack', state: 'needs-sign-in' }, { id: 'asana', name: 'Asana', state: 'awaiting-sign-in' },
  { id: 'sentry', name: 'Sentry', state: 'failed', error: 'Connection closed' }, { id: 'claude.ai Gmail', name: 'claude.ai Gmail', state: 'needs-sign-in', managedExternally: true },
  { id: 'claude.ai Claude Docs', name: 'claude.ai Claude Docs', state: 'connected', managedExternally: true },
];
const MANY_TOOLS: AgentConnector[] = [
  { id: 'claude.ai Google Calendar', name: 'claude.ai Google Calendar', state: 'needs-sign-in', managedExternally: true },
  { id: 'company-design-system-tokens', name: 'company-design-system-tokens', state: 'failed', error: 'Connection closed' },
  ...(['Notion', 'Linear', 'GitHub', 'context7', 'playwright', 'supabase', 'vercel'] as const).map((name): AgentConnector => ({ id: name.toLowerCase(), name, state: 'connected' })),
  { id: 'stripe', name: 'stripe', state: 'starting' }, { id: 'storybook-mcp-local-dev-server', name: 'storybook-mcp-local-dev-server', state: 'connected' },
  { id: 'posthog', name: 'posthog', state: 'connected' }, { id: 'claude.ai Claude Docs', name: 'claude.ai Claude Docs', state: 'connected', managedExternally: true },
  { id: 'sequential-thinking', name: 'sequential-thinking', state: 'off' }, { id: 'filesystem', name: 'filesystem', state: 'connected' },
];
const FIGMA = (state: AgentConnector['state'], extra: Partial<AgentConnector> = {}): AgentConnector => ({ id: 'figma', name: 'Figma', featured: 'figma', state, ...extra });
const MOBBIN = (state: AgentConnector['state'], extra: Partial<AgentConnector> = {}): AgentConnector => ({ id: 'mobbin', name: 'Mobbin', featured: 'mobbin', state, ...extra });

/** The approved design's states, one story per frame of its states round, so a frame and its build can sit side by side (ONL-3193). */
const DESIGN_STATES: { id: string; agent?: HarnessId; servers?: AgentConnector[]; expanded?: boolean }[] = [
  { id: 'S1' },
  { id: 'S2', servers: QUIET_TOOLS },
  { id: 'S3', servers: [FIGMA('connected'), ...ACCOUNT_TOOLS] },
  { id: 'S4', servers: [FIGMA('connected'), MOBBIN('connected'), ...EVERY_TOOL], expanded: true },
  { id: 'F1', servers: [FIGMA('awaiting-sign-in'), ...QUIET_TOOLS] },
  { id: 'F2', servers: [FIGMA('connected'), MOBBIN('sign-in-failed'), ...QUIET_TOOLS] },
  { id: 'F3', servers: [FIGMA('starting'), MOBBIN('failed', { error: 'Connection closed' }), ...QUIET_TOOLS] },
  { id: 'E1', agent: 'codex', servers: [{ id: 'linear', name: 'Linear', state: 'connected' }, { id: 'sentry', name: 'Sentry', state: 'failed' }, { id: 'posthog', name: 'PostHog', state: 'needs-sign-in' }] },
  { id: 'E2', servers: [] },
  { id: 'E3', servers: MANY_TOOLS, expanded: true },
];

function DesignState({ state }: { state: (typeof DESIGN_STATES)[number] }): React.JSX.Element {
  return <ConnectorsMenu agent={state.agent ?? 'claude'} {...(state.servers === undefined ? {} : { inventory: { servers: state.servers } })} onAdd={noop} onAct={noop} defaultExpanded={state.expanded === true} {...(state.expanded ? { maxHeight: 420 } : {})} />;
}

function Notice({ state }: { state: string }): React.JSX.Element {
  const root = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const button = root.current?.querySelector<HTMLButtonElement>('button');
    if (state === 'focus') button?.focus();
    if (state === 'hover') button?.setAttribute('data-notice-hover', 'true');
  }, [state]);
  return <div ref={root} style={{ width: state === 'narrow' ? 256 : 340, display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 8 }}><style>{'[data-notice-hover] { background-image: linear-gradient(var(--color-overlay-hover), var(--color-overlay-hover)); }'}</style>{state === 'tips' && <TipsPill />}<ConnectorsNotice onOpen={noop} onDismiss={noop} /></div>;
}

function NoticeInChat({ state }: { state: string }): React.JSX.Element {
  const root = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (state === 'focus') root.current?.querySelector<HTMLButtonElement>('[data-testid="permission-deny"]')?.focus();
  }, [state]);
  const pending = tool('notice-command', 'execute', 'Bash', 'echo ready', 'awaiting_approval', true);
  const finished = state.startsWith('finished');
  const items: TranscriptItem[] = [
    { kind: 'user', id: 'notice-prompt', text: 'Check that the project is ready.' },
    { kind: 'assistant-text', id: 'notice-context', text: 'I checked the project configuration.\n\nThe next step is to run a command and confirm its output.\n\nNo project files need to change.', isStreaming: false },
    finished
      ? { kind: 'assistant-text', id: 'notice-reply', text: 'The project is ready.', isStreaming: false }
      : { kind: 'tools', id: 'notice-tools', calls: [pending] },
  ];
  return (
    <div ref={root} style={{ width: state.endsWith('narrow') ? 280 : 340, height: 520, border: 'var(--border-width) solid var(--color-border)', borderRadius: 'var(--radius-container)', overflow: 'hidden' }}>
      <ChatPanel
        state={{ ...emptyState, items, isStreaming: !finished, awaitingApproval: finished ? [] : [pending] }}
        connection={{ status: 'ok' }}
        strings={CHAT_FIXTURE_STRINGS}
        composerValue=""
        onComposerChange={noop}
        onSend={noop}
        onInterrupt={noop}
        onRespond={noop}
        onCopy={noop}
        chevronIcon={ForwardIcon}
        composerSlots={{ overChat: <ConnectorsNotice onOpen={noop} onDismiss={noop} /> }}
      />
    </div>
  );
}

function Permissions({ state }: { state: string }): React.JSX.Element {
  const [mode, setMode] = useState<PermissionMode>(state === 'codex' ? 'danger-full-access' : state === 'accept-edits' ? 'acceptEdits' : state === 'auto' ? 'auto' : state === 'plan' ? 'plan' : 'default');
  const permission = permissionModeControls({ mode, offered: state === 'codex' ? ['danger-full-access'] : ['default', 'acceptEdits', 'auto', 'plan'], setMode });
  const root = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (state === 'open' || state === 'no-models') root.current?.querySelector<HTMLButtonElement>('button')?.click();
    if (state === 'focus') root.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
    if (state === 'hover') root.current?.querySelector<HTMLElement>('[role="menuitem"]')?.setAttribute('data-menu-hover', 'true');
  }, [state]);
  if (state !== 'open' && state !== 'no-models') return <div ref={root} style={{ width: 240 }}><style>{'[data-menu-hover] { background: var(--color-overlay-hover); }'}</style><PermissionRow control={permission} /></div>;
  const controls = composerControls({ harness: 'claude', models: state === 'no-models' ? [] : [{ value: 'opus', displayName: 'Claude Opus', supportedEffortLevels: ['low', 'high'] }], model: 'opus', effort: 'high', setModel: noop, setEffort: noop });
  return <div ref={root} style={{ width: 340, height: 260, paddingTop: 210 }}><ModelEffortMenu icon={ForwardIcon} label={controls.combinedLabel} size={18} testId="showroom-model" modelRows={controls.modelRows} isDisabled={controls.isDisabled} permission={permission} /></div>;
}

function ConnectorCalls({ state }: { state: string }): React.JSX.Element {
  const root = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const button = root.current?.querySelector<HTMLButtonElement>('button');
    if (state === 'focus') button?.focus();
    if (state === 'expanded' || state === 'auth-expanded') button?.click();
  }, [state]);
  const failure = state.startsWith('auth');
  const message = t('chat.connectors.tool.signInRequired', { connector: 'Figma' });
  const calls = failure
    ? [tool('auth', 'read', message, message, 'failed', false, { result: message, errorMessage: message })]
    : [tool('figma', 'read', 'figma', 'figma: get design context', 'completed', false, { result: 'Frame design context' }), tool('mobbin', 'search', 'mobbin', 'mobbin: search screens', 'completed', false, { result: 'Onboarding references' })];
  return <div ref={root} className="astryx-chat-layout" style={{ width: 340, padding: 12 }}><ToolCalls calls={calls} strings={CHAT_FIXTURE_STRINGS} chevronIcon={ForwardIcon} onRespond={noop} /></div>;
}

function ProjectTools({ state }: { state: string }): React.JSX.Element {
  const root = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const disclosure = root.current?.querySelector<HTMLButtonElement>('.chat-project-connector-disclosure');
    if (['off-open', 'changed-open', 'connected-open', 'definition-focus', 'long', 'long-end', 'url', 'url-long', 'sse'].includes(state)) disclosure?.click();
    if (state === 'details-focus') disclosure?.focus();
    if (state === 'details-hover') disclosure?.setAttribute('data-project-hover', 'true');
    if (state === 'focus') disclosure?.focus();
    if (state === 'hover') disclosure?.setAttribute('data-project-hover', 'true');
    const definition = root.current?.querySelector<HTMLElement>('.chat-project-connector-definition');
    if (state === 'definition-focus') definition?.focus();
    if (state === 'long-end' && definition) definition.scrollTop = definition.scrollHeight;
    const retry = root.current?.querySelector('[data-testid="chat-project-sync-error"]')?.parentElement?.querySelector<HTMLButtonElement>('button');
    if (state === 'sync-focus') { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true })); retry?.focus({ preventScroll: true }); }
    if (state === 'sync-hover') retry?.setAttribute('data-project-hover', 'true');
  }, [state]);
  const launchError = state === 'node-required' ? 'chat.connectors.project.nodeRequired' : state === 'command-not-found' ? 'chat.connectors.project.commandNotFound' : state === 'batch-arguments' ? 'chat.connectors.project.batchArguments' : undefined;
  const narrow = state.startsWith('narrow-long-name');
  const status = launchError ? 'failed' : state === 'connected-open' || state === 'narrow-long-name-connected' || state.startsWith('details-') ? 'connected' : state.replace('codex-', '');
  const enabled = ['connected', 'starting', 'failed', 'needs-sign-in'].includes(status);
  const remote = ['url', 'url-long', 'sse', 'codex-unsupported'].includes(state);
  const host = state === 'url-long' ? 'component-library.preview.design-system.example.test:8443' : 'tools.example.test:8443';
  const long = state === 'long' || state === 'long-end';
  const args = ['node', long ? 'tools/Design system/component-and-design-token-server.js' : 'tools/palette-server.js', ...(long ? Array.from({ length: 12 }, (_, index) => `--component-${String(index)}=design-system-palette`) : ['--theme=violet'])];
  const definition: NonNullable<AgentConnector['project']>['definition'] = remote
    ? { kind: 'url', url: `https://${host}/mcp${state === 'url-long' ? '?workspace=design-system&collection=component-library&theme=violet' : ''}`, headers: ['Authorization', 'X-Workspace'] }
    : { kind: 'command', command: args[0]!, args: args.slice(1), environment: [...(long ? [{ name: 'NODE_OPTIONS', value: '--require=./tools/bootstrap.js' }, { name: 'PATH', value: '/project/bin:/usr/bin' }] : []), { name: 'PALETTE', value: 'violet' }] };
  const server: AgentConnector = { id: 'project-palette', name: narrow ? 'Palette tools with a long project-specific configuration' : 'Palette tools', state: enabled ? status as AgentConnector['state'] : 'off', project: { fingerprint: 'palette-definition', ...(status === 'unsupported' ? {} : { definition }), ...(remote ? { host } : {}), enabled, supported: status !== 'unsupported' } };
  const servers: AgentConnector[] = [{ id: 'figma', name: 'Figma', featured: 'figma', state: 'connected' }, { id: 'claude.ai Mobbin', name: 'Mobbin', featured: 'mobbin', managedExternally: true, state: 'connected' }, server];
  if (status === 'failed') server.error = t(launchError ?? 'chat.connectors.project.applyFailed');
  const projectError = state.startsWith('sync-') ? { message: t('chat.connectors.project.syncFailed'), retryId: server.id } : undefined;
  if (projectError) servers.push({ ...server, id: 'project-working', name: 'Component tools', state: 'connected', project: { ...server.project!, enabled: true } });
  const reviewed = state === 'changed' || state === 'changed-open' ? 'previous-definition' : state === 'reviewed-off' ? server.project!.fingerprint : undefined;
  return <div ref={root} style={narrow ? { width: 220 } : undefined}><ConnectorsMenu agent={state.startsWith('codex') ? 'codex' : 'claude'} inventory={{ servers, ...(projectError ? { projectError } : {}), ...(state === 'disabled' ? { unavailable: true } : {}) }} reviewedProjectDefinitions={reviewed === undefined ? undefined : new Map([[server.id, reviewed]])} defaultExpanded onAdd={noop} onAct={noop} /></div>;
}

interface TrustStory { name: string; command?: string[]; url?: string; change?: 'new' | 'changed' }

const TRUST_TOOLS: TrustStory[] = [
  { name: 'palette-tools', command: ['npx', 'palette-mcp'] },
  { name: 'design-db', command: ['node', 'scripts/db-mcp.js'] },
];

function trustTool(tool: TrustStory, changed: boolean): ProjectTool {
  const definition: ProjectTool['project']['definition'] = tool.url === undefined
    ? { kind: 'command', command: tool.command![0]!, args: tool.command!.slice(1), environment: [] }
    : { kind: 'url', url: tool.url, headers: [] };
  return { id: `project-${tool.name}`, name: tool.name, state: 'off', project: { fingerprint: `${tool.name}-definition`, definition, enabled: false, supported: true, ...(changed && tool.change !== undefined ? { change: tool.change } : {}) } };
}

function ProjectTrust({ state }: { state: string }): React.JSX.Element {
  const root = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const review = root.current?.querySelector<HTMLButtonElement>('[data-testid="chat-project-trust-review"]');
    if (state === 'not-trusted-hover') review?.setAttribute('data-project-hover', 'true');
    if (state === 'not-trusted-focus') { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true })); review?.focus({ preventScroll: true }); }
  }, [state]);
  if (state.startsWith('not-trusted')) {
    const servers: AgentConnector[] = [{ id: 'figma', name: 'Figma', featured: 'figma', state: 'connected' }, ...TRUST_TOOLS.map((tool) => trustTool(tool, false))];
    return <div ref={root}><ConnectorsMenu agent="claude" inventory={{ servers, projectTrust: { fingerprint: 'file-1', decided: true, trusted: false, changedSince: false } }} defaultExpanded onAdd={noop} onAct={noop} onReview={noop} /></div>;
  }
  const changed = state.startsWith('changed');
  const tools = (changed
    ? [{ ...TRUST_TOOLS[0]!, command: ['npx', 'palette-mcp', '--write'], change: 'changed' as const }, { name: 'deploy', url: 'https://tools.example.com/mcp', change: 'new' as const }, TRUST_TOOLS[1]!]
    : state === 'one' ? [TRUST_TOOLS[0]!] : state === 'long-name'
      ? [{ name: 'design-system-component-and-design-token-server-for-the-shared-library', command: ['npx', 'palette-mcp'] }, ...TRUST_TOOLS]
      : state === 'long'
      ? [{ name: 'design-system', command: ['node', 'tools/design-system/component-and-design-token-server.js', '--collection=component-library', '--theme=violet'] }, ...TRUST_TOOLS]
      : TRUST_TOOLS).map((tool) => trustTool(tool, changed));
  return <div ref={root}><TrustProjectTools isOpen isInline project="jade-plover" tools={tools} changedSince={changed} {...(state === 'trusting' ? { answering: 'trust' as const } : {})} hasFailed={state === 'failed'} onDecide={noop} /></div>;
}

export const CONNECTORS_GALLERY: Gallery = {
  id: 'connectors', cover: 'connectors-calls-expanded', title: 'Connectors', categories: [
    { id: 'project', title: 'Project tools', stories: ['off', 'off-open', 'reviewed-off', 'changed', 'changed-open', 'hover', 'focus', 'definition-focus', 'connected', 'connected-open', 'details-focus', 'details-hover', 'starting', 'failed', 'node-required', 'command-not-found', 'batch-arguments', 'sync-failed', 'sync-hover', 'sync-focus', 'needs-sign-in', 'unsupported', 'codex', 'codex-starting', 'codex-connected', 'codex-unsupported', 'long', 'long-end', 'narrow-long-name', 'narrow-long-name-connected', 'url', 'url-long', 'sse', 'disabled'].map((state) => ({ id: `connectors-project-${state}`, title: state, render: () => <ProjectTools state={state} /> })) },
    { id: 'trust', title: 'Trust project tools', stories: ['first', 'one', 'long', 'long-name', 'changed', 'trusting', 'failed', 'not-trusted', 'not-trusted-hover', 'not-trusted-focus'].map((state) => ({ id: `connectors-trust-${state}`, title: state, wide: !state.startsWith('not-trusted'), render: () => <ProjectTrust state={state} /> })) },
    { id: 'calls', title: 'Connector calls', stories: ['default', 'focus', 'expanded', 'auth', 'auth-expanded'].map((state) => ({ id: `connectors-calls-${state}`, title: state, render: () => <ConnectorCalls state={state} /> })) },
    { id: 'menu', title: 'Inventory', stories: ['default', 'expanded', 'loading', 'empty', 'unavailable', 'hover', 'focus', 'adding', 'awaiting-sign-in', 'sign-in-failed', 'needs-sign-in', 'failed', 'rows-hover', 'rows-focus', 'rows-sign-in', 'rows-sign-in-failed', 'rows-starting', 'rows-cloud', 'rows-cloud-handoff', 'rows-longest', 'rows-added', 'rows-settled'].map((state) => ({ id: `connectors-menu-${state}`, title: state, render: () => <Menu state={state} /> })).concat([{ id: 'connectors-menu-rows-cloud-return', title: 'rows-cloud-return', render: () => <CloudReturn /> }]) },
    { id: 'states', title: 'Approved design states', stories: DESIGN_STATES.map((state) => ({ id: `connectors-states-${state.id}`, title: state.id, render: () => <DesignState state={state} /> })) },
    { id: 'notice', title: 'Design tools notice', stories: ['default', 'hover', 'focus', 'narrow', 'tips'].map((state) => ({ id: `connectors-notice-${state}`, title: state, render: () => <Notice state={state} /> })) },
    { id: 'notice-in-chat', title: 'Design tools notice in chat', stories: ['default', 'focus', 'narrow', 'finished', 'finished-narrow'].map((state) => ({ id: `connectors-notice-in-chat-${state}`, title: state, render: () => <NoticeInChat state={state} /> })) },
    { id: 'permissions', title: 'Permissions', stories: ['claude', 'accept-edits', 'auto', 'plan', 'codex', 'open', 'hover', 'focus', 'no-models'].map((state) => ({ id: `connectors-permissions-${state}`, title: state, render: () => <Permissions state={state} /> })) },
  ],
};
