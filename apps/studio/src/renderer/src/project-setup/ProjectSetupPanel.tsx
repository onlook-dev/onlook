import { canRedoProjectSetup, projectSetupAskKind, type ProjectSetupAskKind, type ProjectSetupFailure, type ProjectSetupSnapshot } from '@studio/events';
import { Button } from '@astryxdesign/core/Button';
import { Card } from '@astryxdesign/core/Card';
import { Divider } from '@astryxdesign/core/Divider';
import { CodeBlock } from '@astryxdesign/core/CodeBlock';
import { HStack, VStack } from '@astryxdesign/core/Layout';
import { Text } from '@astryxdesign/core/Text';
import { Token } from '@astryxdesign/core/Token';
import { VisuallyHidden } from '@astryxdesign/core/VisuallyHidden';
import { StatusDot } from '../chrome/StatusDot.js';
import { STATUS_DOT_SIZE } from '../chrome/tabs/geometry.js';
import { t, type StringKey } from '@studio/i18n';
import { setupFailure, setupHeader, type SetupHeader } from './state.js';
import { startHoldLine } from '../agent/startHold.js';
import type { AskState } from './store.js';
import { PreviewUrlEditor } from './PreviewUrlEditor.js';
import type { SavePreviewUrl } from './previewUrlState.js';
import './preview-url.css';

const ASK: Record<ProjectSetupAskKind | 'redo', { label: StringKey; status: Record<Exclude<AskState, 'idle'>, StringKey> }> = {
  redo: {
    label: 'projectSetup.ask.redo',
    status: {
      sending: 'projectSetup.ask.setup.sending', sent: 'projectSetup.ask.setup.sent',
      busy: 'projectSetup.ask.setup.busy', unavailable: 'projectSetup.ask.setup.unavailable',
    },
  },
  setup: {
    label: 'projectSetup.ask.setup',
    status: {
      sending: 'projectSetup.ask.setup.sending', sent: 'projectSetup.ask.setup.sent',
      busy: 'projectSetup.ask.setup.busy', unavailable: 'projectSetup.ask.setup.unavailable',
    },
  },
  repair: {
    label: 'projectSetup.ask.repair',
    status: {
      sending: 'projectSetup.ask.repair.sending', sent: 'projectSetup.ask.repair.sent',
      busy: 'projectSetup.ask.repair.busy', unavailable: 'projectSetup.ask.repair.unavailable',
    },
  },
};

const STAGE: Record<ProjectSetupFailure['stage'], StringKey> = {
  prepare: 'projectSetup.stage.prepare', install: 'projectSetup.stage.install',
  start: 'projectSetup.stage.start', ready: 'projectSetup.stage.ready', stop: 'projectSetup.stage.stop',
};


/** Above the longest script a step is expected to carry, so the toggle appears only on a genuinely long one. */
const SCRIPT_COLLAPSE_LINES = 14;

/** Drops the dot onto the baseline of the line beside it, which the header and a step row set differently. */
const HEADER_DOT_TOP = 7;

function Script({ label, code, testId }: { label?: string; code: string; testId: string }): React.JSX.Element {
  const title = label ?? (code.trimEnd().split('\n').length >= SCRIPT_COLLAPSE_LINES ? '' : undefined);
  return <CodeBlock code={code} {...(title === undefined ? {} : { title })} width="100%" isWrapped isCollapsible
    collapsibleThreshold={SCRIPT_COLLAPSE_LINES} data-testid={testId} />;
}

function ChipRow({ label, paths, testId }: { label: string; paths: readonly string[]; testId: string }): React.JSX.Element | null {
  if (paths.length === 0) return null;
  return <VStack gap={1} style={{ minWidth: 0 }} data-testid={testId}>
    <Text size="xsm" color="secondary">{label}</Text>
    <HStack gap={1} wrap="wrap" style={{ minWidth: 0 }}>
      {paths.map((path) => <Token key={path} label={path} size="sm" />)}
    </HStack>
  </VStack>;
}

function FailureBlock({ failure }: { failure: ProjectSetupFailure }): React.JSX.Element {
  return <VStack gap={2} data-testid="project-setup-failure" style={{ minWidth: 0 }}>
    <Text weight="medium" size="sm">{t('projectSetup.failure', { stage: t(STAGE[failure.stage]) })}</Text>
    {failure.serverId === undefined ? null
      : <Text size="xsm" color="secondary">{t('projectSetup.failedServer', { name: failure.serverId })}</Text>}
    <Text size="sm" style={{ overflowWrap: 'anywhere', userSelect: 'text' }}>{failure.reason}</Text>
    <Text size="xsm" color="secondary">{t('projectSetup.failureDetails', {
      exit: failure.exitCode === undefined ? t('projectSetup.noExit') : String(failure.exitCode),
      signal: failure.signal ?? t('projectSetup.noSignal'), elapsed: String(failure.elapsedMs),
    })}</Text>
    <Script label={t('projectSetup.failedCommand')} code={failure.command} testId="project-setup-failed-command" />
    {failure.outputTail === '' ? null
      : <Script label={t('projectSetup.output')} code={failure.outputTail} testId="project-setup-output" />}
  </VStack>;
}

function HeaderDot({ header }: { header: SetupHeader }): React.JSX.Element {
  return <span style={{
    display: 'flex', alignItems: 'center', justifyContent: 'center',
    /* `start`: a stretched grid cell would centre the dot down the whole header, not on its first line. */
    alignSelf: 'start', width: STATUS_DOT_SIZE, paddingTop: HEADER_DOT_TOP,
  }}>
    <StatusDot testId="project-setup-status" gap={0} label={t(header.headline)}
      {...(header.tone === null ? {} : { status: header.tone })} />
  </span>;
}

export interface ProjectSetupPanelProps {
  snapshot: ProjectSetupSnapshot | null;
  readFailed?: boolean;
  ask?: AskState;
  onAsk: () => void;
  onSavePreviewUrl: SavePreviewUrl;
}

/** Global settings' geometry, restated: features do not import each other. */
const PANE: React.CSSProperties = {
  width: '100%', maxWidth: 600, minWidth: 0,
  ['--text-body-leading' as string]: 'var(--studio-settings-leading)',
  ['--text-supporting-leading' as string]: 'var(--studio-settings-leading)',
};
const ROW: React.CSSProperties = { paddingBlock: 'var(--spacing-3)', paddingInline: 'var(--spacing-5)', minWidth: 0 };

/** Plain text, never `DialogHeader`, which stamps the modal's title id onto a section (ONL-2499). */
function StatusRow({ header, actions }: { header: SetupHeader; actions: React.ReactNode }): React.JSX.Element {
  return <HStack gap={4} vAlign="center" justify="between" style={ROW}>
    <HStack gap={2} vAlign="start" style={{ flex: '1 1 auto', minWidth: 0 }}>
      <HeaderDot header={header} />
      <VStack gap={0.5} style={{ minWidth: 0 }}>
        <Text type="body" weight="medium">{t(header.headline)}</Text>
        {header.detail === null ? null : <Text type="supporting">{t(header.detail)}</Text>}
      </VStack>
    </HStack>
    {actions === null ? null : <HStack gap={2} style={{ flex: '0 0 auto' }}>{actions}</HStack>}
  </HStack>;
}

/** Running and stopping belong to the canvas run control; this section is the setup script alone. */
export function ProjectSetupBody({ snapshot, readFailed = false, ask = 'idle', onAsk, onSavePreviewUrl }: ProjectSetupPanelProps): React.JSX.Element {
  const header = setupHeader(snapshot, readFailed);
  const saved = snapshot?.saved;
  const failure = setupFailure(snapshot);
  const askKind = snapshot === null ? null : projectSetupAskKind(snapshot) ?? (canRedoProjectSetup(snapshot) ? 'redo' : null);
  const actions = askKind === null ? null : <Button label={t(ASK[askKind].label)} variant={askKind === 'redo' ? 'secondary' : 'primary'}
    isDisabled={ask === 'sending'} onClick={onAsk} data-testid={askKind === 'redo' ? 'project-setup-redo' : 'project-setup-ask'} />;
  const rows: React.ReactNode[] = [<StatusRow key="status" header={header} actions={actions} />];
  const held = snapshot?.startHold ?? null;
  if (held !== null) {
    rows.push(<div key="held" style={ROW}>
      <Text type="supporting" role="status" data-testid="project-setup-held">{t(startHoldLine(held))}</Text>
    </div>);
  } else if (askKind !== null && ask !== 'idle') {
    rows.push(<div key="ask" style={ROW}>
      <Text type="supporting" role="status" data-testid="project-setup-ask-status">{t(ASK[askKind].status[ask])}</Text>
    </div>);
  }
  for (const move of snapshot?.portMoves ?? []) {
    rows.push(<div key={`port-${move.from}`} style={ROW}>
      <Text type="supporting" role="status" data-testid="project-setup-port-moved">{t('projectSetup.portMoved', move)}</Text>
    </div>);
  }
  if (saved != null) {
    const { prepare, install, servers } = saved.definition;
    if (prepare !== '') rows.push(<VStack key="prepare" gap={2} style={ROW}>
      <Text as="h3" type="body" weight="medium">{t('projectSetup.preparation')}</Text>
      <Script code={prepare} testId="project-setup-preparation" />
    </VStack>);
    rows.push(<VStack key="install" gap={2} style={ROW}>
      <Text as="h3" type="body" weight="medium">{t('projectSetup.installation')}</Text>
      {install.script === ''
        ? <Text type="supporting" color="secondary">{t('projectSetup.installSkipped')}</Text>
        : <Script code={install.script} testId="project-setup-install" />}
      {install.inputs.length === 0 && install.outputs.length === 0 ? null : <HStack gap={6} wrap="wrap">
        <ChipRow label={t('projectSetup.installInputs')} paths={install.inputs} testId="project-setup-install-inputs" />
        <ChipRow label={t('projectSetup.installOutputs')} paths={install.outputs} testId="project-setup-install-outputs" />
      </HStack>}
    </VStack>);
    if (servers.length !== 0) rows.push(<VStack key="servers" gap={3} style={ROW} data-testid="project-setup-servers">
      <Text as="h3" type="body" weight="medium">{t('projectSetup.servers')}</Text>
      {servers.map((server) => <div key={server.id} className="setup-server">
        <div role="heading" aria-level={4} className="setup-server-name"><Text type="body" weight="medium">{server.id}</Text></div>
        <Script code={server.start} testId={`project-setup-server-${server.id}`} />
        <dl className="setup-server-facts">
          <div><dt>{t('projectSetup.folder')}</dt><dd>{server.cwd}</dd></div>
          <div><dt>{t('projectSetup.port')}</dt><dd>{server.port}</dd></div>
        </dl>
        <PreviewUrlEditor saved={saved} serverId={server.id} preview={snapshot?.previews?.[server.id]} onSave={onSavePreviewUrl} />
      </div>)}
    </VStack>);
  }
  if (failure !== null) rows.push(<div key="failure" style={ROW}><FailureBlock failure={failure} /></div>);
  return <VStack gap={2} style={PANE} data-testid="project-setup-panel" data-setup-state={header.state}>
    {/* A changed heading is not announced; this line is. */}
    <VisuallyHidden><Text role="status" data-testid="project-setup-status-text">{t(header.headline)}</Text></VisuallyHidden>
    <Card padding={0}>
      <VStack gap={0}>
        <VStack gap={1} style={ROW}>
          <Text as="h2" type="body" size="lg" weight="medium">{t('projectSetup.section')}</Text>
          <Text type="supporting" color="secondary">{t(saved == null ? 'projectSetup.section.description' : 'projectSetup.section.savedDescription')}</Text>
        </VStack>
        {rows.flatMap((row, index) => [<Divider key={`divider-${String(index)}`} />, row])}
      </VStack>
    </Card>
  </VStack>;
}
