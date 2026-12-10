import { useLayoutEffect, useRef, useState } from 'react';
import type { AgentAccessGrant, AgentAppId, AgentAppRow, AgentAppSignIn } from '@studio/events';
import { studio } from '../../bridge.js';
import { seedFlags } from '../../flags/store.js';
import { LoginAside } from '../../login/LoginAside.js';
import { AgentAppsStep } from '../../onboarding/AgentAppsStep.js';
import { SettingsDialogView } from '../../settings/SettingsDialog.js';
import { useSettingsDialogStore } from '../../settings/settingsDialogStore.js';
import { noop, type Gallery } from './Showroom.js';

type Scene = 'arrive' | 'later' | 'settings';

const HOSTED_URL = 'https://mcp.example.com/mcp';

const NOW = Date.now();

const SCENES: Record<Scene, { rows: AgentAppRow[]; signIns: Partial<Record<AgentAppId, AgentAppSignIn>>; grants?: AgentAccessGrant[] }> = {
  arrive: {
    rows: [
      { id: 'claude-code', isInstalled: true, entry: 'none' },
      { id: 'codex', isInstalled: true, entry: 'none' },
      { id: 'claude-desktop', isInstalled: true, entry: 'none' },
      { id: 'antigravity', isInstalled: true, entry: 'none' },
    ],
    signIns: {},
  },
  later: {
    rows: [
      { id: 'claude-code', isInstalled: true, entry: 'current' },
      { id: 'codex', isInstalled: true, entry: 'stale' },
      { id: 'claude-desktop', isInstalled: true, entry: 'current' },
      { id: 'antigravity', isInstalled: false, entry: 'none', blocker: 'not-installed' },
    ],
    signIns: { 'claude-code': 'pending', 'claude-desktop': 'signed-in' },
  },
  settings: {
    rows: [
      { id: 'claude-code', isInstalled: true, entry: 'current' },
      { id: 'codex', isInstalled: false, entry: 'none', blocker: 'not-installed' },
      { id: 'claude-desktop', isInstalled: true, entry: 'current' },
      { id: 'antigravity', isInstalled: false, entry: 'current', blocker: 'not-installed' },
    ],
    signIns: { 'claude-code': 'signed-in', 'claude-desktop': 'signed-in' },
    grants: [
      { clientId: 'claude-ai', kind: 'claude-ai', name: 'Claude', lastUsedAt: NOW - 3_600_000 },
      { clientId: 'claude-code', kind: 'claude-code', name: 'Claude Code', lastUsedAt: NOW - 600_000 },
      { clientId: 'codex-elsewhere', kind: 'codex', name: 'Codex', lastUsedAt: NOW - 2 * 3_600_000 - 60_000 },
    ],
  },
};

/** The lab's bridge answers for this scene, so the surface's own refresh reads it back instead of the lab's defaults. */
function answerFor(scene: Scene): void {
  const { rows, signIns, grants = [] } = SCENES[scene];
  seedFlags({ outsideAgentSetup: true, cloudMcp: true });
  Object.assign(studio(), {
    agentAppsList: async () => ({ rows, connectionFile: 'mcp.json', hostedUrl: HOSTED_URL }),
    agentAppsCheck: async (id: AgentAppId) => signIns[id] ?? 'unknown',
    agentAccessList: async () => ({ status: 'ok' as const, grants }),
    onlookState: async () => ({ revision: 1, session: 'signed-in' as const, connection: 'connected' as const, me: { user: { id: 'user-example', subject: 'subject-example', email: 'designer@example.com', createdAt: 0 }, orgId: 'org_example', role: 'designer' as const }, profile: { name: 'Alex Designer', email: 'designer@example.com', picture: null } }),
  });
}

function AgentAppsStill({ scene, isIsolated }: { scene: Scene; isIsolated: boolean }): React.JSX.Element {
  const root = useRef<HTMLDivElement>(null);
  useState(() => {
    answerFor(scene);
    if (scene === 'settings') useSettingsDialogStore.setState({ source: 'menu', focus: 'agent-apps' });
    return null;
  });
  useLayoutEffect(() => {
    if (scene === 'later') root.current?.querySelector<HTMLButtonElement>('[data-testid="agent-app-diy-show"]')?.click();
  }, [scene]);
  const frame = isIsolated ? { position: 'fixed', inset: 0, zIndex: 2 } as const : { width: 1440, height: 864 };
  return (
    <div ref={root} data-agent-apps-still={scene} style={{ ...frame, display: 'flex', background: 'var(--studio-ground)' }}>
      {scene === 'settings' ? (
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
    stories: (['arrive', 'later', 'settings'] as const).map((scene) => ({
      id: `agent-apps-${scene}`,
      title: scene,
      wide: true,
      render: (context) => <AgentAppsStill scene={scene} isIsolated={context?.isIsolated === true} />,
    })),
  }],
};
