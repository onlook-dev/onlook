import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { AgentAccessGrant, AgentAppFailure, AgentAppId, AgentAppRow, AgentAppSignIn } from '@studio/events';
import { useAgentAppsStore } from '../../agent/agentApps.js';
import { studio } from '../../bridge.js';
import { seedFlags } from '../../flags/store.js';
import { LoginAside } from '../../login/LoginAside.js';
import { AgentAppsStep } from '../../onboarding/AgentAppsStep.js';
import { SettingsDialogView } from '../../settings/SettingsDialog.js';
import { useSettingsDialogStore } from '../../settings/settingsDialogStore.js';
import { noop, type Gallery } from './Showroom.js';

type Scene = 'arrive' | 'arrive-local' | 'later' | 'settings' | 'settings-local' | 'sign-in' | 'sign-in-settings';

const HOSTED_URL = 'https://mcp.example.com/mcp';
const LOCAL_URL = 'http://127.0.0.1:47820/mcp';
const CLAUDE_CODE_CONNECTS = { command: `claude mcp add --scope user --transport http onlook ${LOCAL_URL}`, files: ['~/.claude/settings.json'], after: 'signs-in' as const };
const CODEX_CONNECTS = { command: `codex mcp add onlook --url ${LOCAL_URL}`, files: ['~/.codex/config.toml'], after: 'opens-browser' as const };
const ARRIVE: AgentAppRow[] = [
  { id: 'claude-code', isInstalled: true, entry: 'none', connects: CLAUDE_CODE_CONNECTS },
  { id: 'codex', isInstalled: true, entry: 'none', connects: CODEX_CONNECTS },
  { id: 'claude-desktop', isInstalled: true, entry: 'none' },
];

const NOW = Date.now();

interface SceneFacts {
  rows: AgentAppRow[];
  signIns: Partial<Record<AgentAppId, AgentAppSignIn>>;
  grants?: AgentAccessGrant[];
  /** Set once the surface's own refresh has read the rows, since opening it clears failures. */
  failures?: Partial<Record<AgentAppId, AgentAppFailure>>;
  copied?: AgentAppId;
  isCloudOff?: true;
}

const SCENES: Record<Scene, SceneFacts> = {
  arrive: { rows: ARRIVE, signIns: {} },
  'arrive-local': { rows: ARRIVE, signIns: {}, isCloudOff: true },
  later: {
    rows: [
      { id: 'claude-code', isInstalled: true, entry: 'current' },
      { id: 'codex', isInstalled: true, entry: 'stale' },
      { id: 'claude-desktop', isInstalled: true, entry: 'current' },
    ],
    signIns: { 'claude-code': 'pending', 'claude-desktop': 'signed-in' },
  },
  settings: {
    rows: [
      { id: 'claude-code', isInstalled: true, entry: 'current' },
      { id: 'codex', isInstalled: false, entry: 'none', blocker: 'not-installed' },
      { id: 'claude-desktop', isInstalled: true, entry: 'current' },
      { id: 'antigravity', isInstalled: true, entry: 'current', canConnect: false },
    ],
    signIns: { 'claude-code': 'signed-in', 'claude-desktop': 'signed-in', antigravity: 'signed-out' },
    grants: [
      { clientId: 'claude-ai', kind: 'claude-ai', name: 'Claude', lastUsedAt: NOW - 3_600_000 },
      { clientId: 'claude-code', kind: 'claude-code', name: 'Claude Code', lastUsedAt: NOW - 600_000 },
      { clientId: 'codex-elsewhere', kind: 'codex', name: 'Codex', lastUsedAt: NOW - 2 * 3_600_000 - 60_000 },
    ],
  },
  'settings-local': { rows: ARRIVE, signIns: {}, isCloudOff: true },
  'sign-in': {
    rows: [
      { id: 'claude-code', isInstalled: true, entry: 'current' },
      { id: 'codex', isInstalled: true, entry: 'current' },
      { id: 'claude-desktop', isInstalled: true, entry: 'current' },
    ],
    signIns: { 'claude-code': 'signed-out', codex: 'signed-out', 'claude-desktop': 'signed-in' },
    failures: { codex: 'sign-in' },
  },
  'sign-in-settings': {
    rows: [
      { id: 'claude-code', isInstalled: true, entry: 'current' },
      { id: 'codex', isInstalled: true, entry: 'current' },
      { id: 'claude-desktop', isInstalled: true, entry: 'current' },
    ],
    signIns: { 'claude-code': 'signed-out', codex: 'pending', 'claude-desktop': 'signed-in' },
    failures: { 'claude-code': 'sign-in', codex: 'cli-failed' },
    copied: 'codex',
  },
};

/** The lab's bridge answers for this scene, so the surface's own refresh reads it back instead of the lab's defaults. */
function answerFor(scene: Scene): void {
  const { rows, signIns, grants = [], isCloudOff } = SCENES[scene];
  seedFlags({ outsideAgentSetup: true, cloudMcp: isCloudOff !== true });
  Object.assign(studio(), {
    agentAppsList: async () => ({ rows, connectionFile: 'mcp.json', hostedUrl: HOSTED_URL, localUrl: LOCAL_URL }),
    agentSignInsList: async () => (IN_SETTINGS.includes(scene) ? [{ clientId: 'local-example', name: 'Zed', isSelfNamed: true, approvedAt: 0 }] : []),
    agentAppsCheck: async (id: AgentAppId) => signIns[id] ?? 'unknown',
    agentAccessList: async () => ({ status: 'ok' as const, grants }),
    onlookState: async () => ({ revision: 1, session: 'signed-in' as const, connection: 'connected' as const, me: { user: { id: 'user-example', subject: 'subject-example', email: 'designer@example.com', createdAt: 0 }, orgId: 'org_example', role: 'designer' as const }, profile: { name: 'Alex Designer', email: 'designer@example.com', picture: null } }),
  });
}

/** Failures and a copied prompt are the store's own, set once the surface has read its rows. */
function useSceneStore(scene: Scene): void {
  const isPrimed = useAgentAppsStore((state) => state.isPrimed && state.rows.length > 0);
  useEffect(() => {
    const { failures, copied } = SCENES[scene];
    if (isPrimed && (failures !== undefined || copied !== undefined)) useAgentAppsStore.setState({ ...(failures === undefined ? {} : { failures }), ...(copied === undefined ? {} : { copied }) });
  }, [isPrimed, scene]);
}

const IN_SETTINGS: readonly Scene[] = ['settings', 'settings-local', 'sign-in-settings'];

function AgentAppsStill({ scene, isIsolated }: { scene: Scene; isIsolated: boolean }): React.JSX.Element {
  const root = useRef<HTMLDivElement>(null);
  useState(() => {
    answerFor(scene);
    if (IN_SETTINGS.includes(scene)) useSettingsDialogStore.setState({ isOpen: true, source: 'menu', focus: 'agent-apps' });
    return null;
  });
  useSceneStore(scene);
  useLayoutEffect(() => {
    if (scene === 'later') root.current?.querySelector<HTMLButtonElement>('[data-testid="agent-app-diy-show"]')?.click();
  }, [scene]);
  const frame = isIsolated ? { position: 'fixed', inset: 0, zIndex: 2 } as const : { width: 1440, height: 864 };
  return (
    <div ref={root} data-agent-apps-still={scene} style={{ ...frame, display: 'flex', background: 'var(--studio-ground)' }}>
      {IN_SETTINGS.includes(scene) ? (
        <div style={{ flex: 1, display: 'grid', placeItems: 'center' }}>
          <SettingsDialogView isOpen isInline area="global" hasProject={false} onClose={noop} onArea={noop} />
        </div>
      ) : (
        <AgentAppsStep aside={<LoginAside />} onBack={noop} onContinue={noop} />
      )}
    </div>
  );
}

export const AGENT_APPS_GALLERY: Gallery = {
  id: 'agent-apps',
  title: 'Agent apps',
  categories: [{
    id: 'agent-apps',
    title: 'Connecting agent apps, in onboarding and Settings',
    stories: (['arrive', 'arrive-local', 'later', 'settings', 'settings-local', 'sign-in', 'sign-in-settings'] as const).map((scene) => ({
      id: `agent-apps-${scene}`,
      title: scene,
      wide: true,
      render: (context) => <AgentAppsStill scene={scene} isIsolated={context?.isIsolated === true} />,
    })),
  }],
};
