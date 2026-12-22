import { useLayoutEffect, useRef, useState } from 'react';
import { replacePreviewUrl, type ProjectSetupResult, type ProjectSetupSnapshot } from '@studio/events';
import { t } from '@studio/i18n';
import { PANEL_HREF, PANEL_RULES } from '../../panel/panelStyles.js';
import { ProjectSetupBody } from '../../project-setup/ProjectSetupPanel.js';
import type { AskState } from '../../project-setup/store.js';
import type { SavePreviewUrl } from '../../project-setup/previewUrlState.js';
import { noop, type Gallery } from './Showroom.js';

const SAVED: NonNullable<ProjectSetupSnapshot['saved']> = {
  revision: 'setup-demo-1',
  definition: {
    prepare: 'corepack enable\ncorepack prepare pnpm@10.0.0 --activate',
    install: { script: 'pnpm install --frozen-lockfile', inputs: ['package.json', 'pnpm-lock.yaml'], outputs: ['node_modules'] },
    servers: [{ id: 'web', cwd: 'apps/web', start: 'pnpm dev --host 127.0.0.1 --port 3000', port: 3000 }],
  },
};

const PROJECT_SETUP_SHOWROOM_SNAPSHOT: ProjectSetupSnapshot = {
  saved: SAVED, verified: null, state: 'idle', failure: null,
};

export const PROJECT_SETUP_VERIFIED: ProjectSetupSnapshot = { ...PROJECT_SETUP_SHOWROOM_SNAPSHOT, verified: SAVED };

const MOVED = { ...SAVED, definition: { ...SAVED.definition, servers: [{ id: 'web', cwd: 'apps/web', start: 'pnpm dev --port {{port}}', port: 4720 }] } };

export const PROJECT_SETUP_FAILED: ProjectSetupSnapshot = {
  ...PROJECT_SETUP_SHOWROOM_SNAPSHOT,
  state: 'failed',
  failure: {
    revision: SAVED.revision, stage: 'install', command: SAVED.definition.install.script,
    exitCode: 1, elapsedMs: 1250, reason: 'The lockfile does not match package.json.',
    outputTail: 'ERR_PNPM_OUTDATED_LOCKFILE\nCannot install with frozen-lockfile because pnpm-lock.yaml is not up to date.',
  },
};

/** A bun monorepo: the multi-line prepare and the over-long start line the old fixed-height, pre-wrapped box could not show. */
const LONG: ProjectSetupSnapshot = {
  saved: {
    revision: 'setup-demo-long-1',
    definition: {
      prepare: [
        'mise install',
        'corepack enable',
        'bun --version',
        'test -f .env.local || cp .env.example .env.local',
        'bun run --filter @acme/config generate',
      ].join('\n'),
      install: {
        script: 'bun install --frozen-lockfile --filter ./apps/web --filter ./apps/api --filter ./packages/*',
        inputs: ['package.json', 'bun.lock', 'apps/web/package.json', 'apps/api/package.json', 'packages/ui/package.json'],
        outputs: ['node_modules/.bin/next', 'apps/web/node_modules', 'apps/api/node_modules'],
      },
      servers: [
        { id: 'web', cwd: 'apps/web', start: 'bun --bun run next dev --hostname 127.0.0.1 --port 3000 --turbopack --experimental-https=false', port: 3000 },
        { id: 'api', cwd: 'apps/api', start: 'bun run --watch src/server.ts', port: 3001 },
      ],
    },
  },
  verified: null, state: 'idle', failure: null,
};

export const PROJECT_SETUP_EMPTY: ProjectSetupSnapshot = { saved: null, verified: null, state: 'idle', failure: null };

function previewSnapshot(previewUrl: string): ProjectSetupSnapshot {
  return { ...PROJECT_SETUP_SHOWROOM_SNAPSHOT, saved: {
    ...SAVED, definition: { ...SAVED.definition, servers: SAVED.definition.servers.map((server) => ({ ...server, previewUrl })) },
  } };
}

const PREVIEW_CONFIGURED = previewSnapshot('https://studio.localhost/designs?theme=dark');
const PREVIEW_CONFLICT: ProjectSetupSnapshot = {
  ...PREVIEW_CONFIGURED,
  previews: { web: { kind: 'conflict', port: 3000, url: 'https://studio.localhost/designs?theme=dark', heldBy: 'another-project' } },
};
const PREVIEW_LONG = previewSnapshot(`https://studio.localhost/projects/design-system/components/navigation/preview?theme=dark&viewport=desktop&variant=${'expanded-navigation-'.repeat(12)}`);
const PREVIEW_SERVERS = [
  { id: 'web', cwd: 'apps/web', start: 'bun run dev', port: 3000 },
  { id: 'docs', cwd: 'apps/docs', start: 'bun run dev', port: 4000, previewUrl: 'https://docs.localhost/guide' },
  { id: 'api', cwd: 'apps/api', start: 'bun run dev', port: 5000 },
];

const STATES: { id: string; snapshot: ProjectSetupSnapshot | null; ask?: AskState; readFailed?: boolean; note?: string }[] = [
  { id: 'empty', snapshot: PROJECT_SETUP_EMPTY, note: 'The state a project opens in before its agent has saved anything: what a setup script is for, and the one press that asks for it.' },
  { id: 'empty-focus', snapshot: PROJECT_SETUP_EMPTY },
  { id: 'empty-sending', snapshot: PROJECT_SETUP_EMPTY, ask: 'sending' },
  { id: 'empty-sent', snapshot: PROJECT_SETUP_EMPTY, ask: 'sent' },
  { id: 'empty-busy', snapshot: PROJECT_SETUP_EMPTY, ask: 'busy' },
  { id: 'loading', snapshot: null },
  { id: 'unavailable', snapshot: null, readFailed: true },
  { id: 'unverified', snapshot: PROJECT_SETUP_SHOWROOM_SNAPSHOT },
  { id: 'verified', snapshot: PROJECT_SETUP_VERIFIED },
  { id: 'verified-focus', snapshot: PROJECT_SETUP_VERIFIED },
  { id: 'preview-empty-focus', snapshot: PROJECT_SETUP_SHOWROOM_SNAPSHOT, note: 'No manual override, with field focus. Saving an empty field leaves detection or the local port in charge; no detected value is fabricated here.' },
  { id: 'preview-detected', snapshot: { ...PROJECT_SETUP_SHOWROOM_SNAPSHOT, previews: { web: { kind: 'detected' as const, port: 3000, url: 'https://web.localhost/design?theme=dark' } } } },
  { id: 'preview-configured-hover', snapshot: PREVIEW_CONFIGURED },
  { id: 'preview-conflict', snapshot: PREVIEW_CONFLICT },
  { id: 'preview-conflict-hover', snapshot: PREVIEW_CONFLICT },
  { id: 'preview-conflict-focus', snapshot: PREVIEW_CONFLICT },
  { id: 'preview-server-conflict', snapshot: { ...PROJECT_SETUP_SHOWROOM_SNAPSHOT, previews: { web: { kind: 'conflict', port: 3000, url: 'https://web.localhost/', heldBy: 'api' } } } },
  { id: 'preview-conflict-cleared', snapshot: { ...PREVIEW_CONFIGURED, previews: { web: { kind: 'manual', port: 3000, url: 'https://studio.localhost/designs?theme=dark' } } } },
  { id: 'preview-error', snapshot: PREVIEW_CONFIGURED },
  { id: 'preview-saving', snapshot: PREVIEW_CONFIGURED },
  { id: 'preview-saved', snapshot: PREVIEW_CONFIGURED },
  { id: 'preview-long-url', snapshot: PREVIEW_LONG },
  ...[1, 2, 3].map((count) => ({ id: `preview-rest-${String(count)}`, snapshot: {
    ...PROJECT_SETUP_SHOWROOM_SNAPSHOT,
    saved: { ...SAVED, definition: { prepare: '', install: { script: '', inputs: [], outputs: [] }, servers: PREVIEW_SERVERS.slice(0, count) } },
    previews: { api: { kind: 'detected' as const, port: 5000, url: 'https://api.localhost/' } },
  } })),
  ...(['preparing', 'installing', 'starting', 'running', 'stopping'] as const).map((state) => ({
    id: state, snapshot: { ...PROJECT_SETUP_SHOWROOM_SNAPSHOT, state },
  })),
  { id: 'long-script', snapshot: LONG, note: 'A bun monorepo: five prepare lines, five input chips, a 110-character start command, two servers.' },
  { id: 'long-script-running', snapshot: { ...LONG, verified: LONG.saved, state: 'running' }, note: 'Every step reached, so the stepper is all lit and the footer stops instead of starting.' },
  { id: 'error', snapshot: PROJECT_SETUP_FAILED },
  { id: 'port-moved', snapshot: { saved: MOVED, verified: MOVED, failure: null, state: 'running', portMoves: [{ from: 4710, to: 4720 }] } },
  { id: 'port-occupied', snapshot: { ...PROJECT_SETUP_FAILED, failure: { revision: SAVED.revision, serverId: 'web', stage: 'ready', command: SAVED.definition.servers[0]!.start, reason: t('projectSetup.failure.occupiedPort', { port: 3000 }), outputTail: '', elapsedMs: 1250 } } },
  { id: 'port-move-failed', snapshot: { ...PROJECT_SETUP_FAILED, failure: { revision: SAVED.revision, serverId: 'web', stage: 'ready', command: MOVED.definition.servers[0]!.start, reason: t('projectSetup.failure.portMove', { port: 4720 }), outputTail: '', elapsedMs: 1250 } } },
  { id: 'app-not-seen', snapshot: { ...PROJECT_SETUP_FAILED, failure: { revision: SAVED.revision, serverId: 'web', stage: 'ready', command: SAVED.definition.servers[0]!.start, reason: t('projectSetup.failure.appNotSeen', { port: 3000, seconds: 60 }), outputTail: '', elapsedMs: 61250 } } },
  { id: 'repair-focus', snapshot: PROJECT_SETUP_FAILED },
  { id: 'repair-sending', snapshot: PROJECT_SETUP_FAILED, ask: 'sending' },
  { id: 'repair-sent', snapshot: PROJECT_SETUP_FAILED, ask: 'sent' },
  { id: 'repair-busy', snapshot: PROJECT_SETUP_FAILED, ask: 'busy' },
  { id: 'repair-unavailable', snapshot: PROJECT_SETUP_FAILED, ask: 'unavailable' },
];

/** The settings modal's main column: its 868 less the 220 side rail, so the section measures as it ships (ONL-2499). */
const PANEL_MAIN_WIDTH = 648;

/* One column and no rise: the shell's own height and entrance belong to the modal, and a still has to hold whatever the state is tall enough to need. */
const PAGE: React.CSSProperties = { gridTemplateColumns: '1fr', width: PANEL_MAIN_WIDTH, height: 'auto', animation: 'none' };

const PREVIEW_STILL_RULES = `[data-project-setup-still="preview-configured-hover"] [data-testid="project-setup-preview-edit-web"],
[data-project-setup-still="preview-conflict-hover"] [data-testid="project-setup-preview-edit-web"] {
  text-decoration: underline; color: var(--color-text-primary);
}`;

/** The section's real host, without the modal around it: `.panel-content` is what the Settings modal gives it. */
function Page({ children }: { children: React.ReactNode }): React.JSX.Element {
  return <div className="panel-shell" style={PAGE}>
    <style href={PANEL_HREF} precedence="medium">{PANEL_RULES}</style>
    <div className="panel-main"><div className="panel-content">{children}</div></div>
  </div>;
}

const FOCUS_TARGET: Record<string, string> = {
  'verified-focus': '[data-testid="project-setup-install"] [role="group"]',
  'repair-focus': '[data-testid="project-setup-ask"]',
  'empty-focus': '[data-testid="project-setup-ask"]',
  'preview-empty-focus': '[data-testid="project-setup-preview-web"] input',
  'preview-conflict-focus': '[data-testid="project-setup-preview-web"] input',
};

function SectionStill({ id, snapshot: initialSnapshot, ask, readFailed }: (typeof STATES)[number]): React.JSX.Element {
  const [snapshot, setSnapshot] = useState(initialSnapshot);
  const root = useRef<HTMLDivElement>(null);
  const savePreviewUrl: SavePreviewUrl = async (request) => {
    if (id === 'preview-saving') return new Promise<ProjectSetupResult>(() => {});
    if (id === 'preview-error') throw new Error('Showroom save refusal');
    if (snapshot?.saved == null) throw new Error('Showroom has no saved setup');
    const next: ProjectSetupSnapshot = { ...snapshot, previews: undefined, saved: {
      revision: `${request.expectedRevision}-preview`,
      definition: replacePreviewUrl(snapshot.saved.definition, request.serverId, request.preview.kind === 'port' ? null : request.preview.url),
    } };
    setSnapshot(next);
    return { ok: true, snapshot: next };
  };
  useLayoutEffect(() => {
    if (id === 'preview-empty-focus' || id === 'preview-conflict-focus' || id === 'preview-saving' || id === 'preview-error') {
      root.current?.querySelector<HTMLButtonElement>('[data-testid="project-setup-preview-web"] button[aria-expanded]')?.click();
    }
  }, [id]);
  useLayoutEffect(() => {
    if (id !== 'preview-saving' && id !== 'preview-error') return;
    const editor = root.current?.querySelector('[data-testid="project-setup-preview-web"]');
    if (editor === undefined || editor === null) return;
    const observer = new MutationObserver(() => {
      if (editor.getAttribute('data-phase') !== 'editing') return;
      observer.disconnect();
      editor.querySelector<HTMLButtonElement>('[data-testid="project-setup-preview-save-web"]')?.click();
    });
    if (editor.getAttribute('data-phase') === 'editing') editor.querySelector<HTMLButtonElement>('[data-testid="project-setup-preview-save-web"]')?.click();
    else observer.observe(editor, { attributes: true, attributeFilter: ['data-phase'] });
    return () => observer.disconnect();
  }, [id]);
  useLayoutEffect(() => {
    const selector = FOCUS_TARGET[id];
    if (selector === undefined || !window.location.hash.includes(id)) return;
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
    root.current?.querySelector<HTMLElement>(selector)?.focus({ preventScroll: true });
  }, [id]);
  return <div ref={root} data-project-setup-still={id}><Page>
    <style href="project-setup-preview-stills" precedence="medium">{PREVIEW_STILL_RULES}</style>
    <ProjectSetupBody snapshot={snapshot} {...(ask === undefined ? {} : { ask })}
      {...(readFailed === undefined ? {} : { readFailed })} onAsk={noop} onSavePreviewUrl={savePreviewUrl} />
  </Page></div>;
}

export const PROJECT_SETUP_GALLERY: Gallery = {
  id: 'project-setup', title: 'Project setup', subtitle: 'Preparation, installation, servers, and editable preview addresses.',
  categories: STATES.map((state) => ({
    id: state.id, title: state.id,
    stories: [{
      id: `project-setup-${state.id}`, title: state.id,
      ...(state.note === undefined ? {} : { note: state.note }),
      isOpenedAlone: FOCUS_TARGET[state.id] !== undefined,
      render: () => <SectionStill {...state} />,
    }],
  })),
};
