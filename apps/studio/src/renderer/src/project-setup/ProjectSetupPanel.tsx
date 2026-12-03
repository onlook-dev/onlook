import { canRedoProjectSetup, normalizePreviewUrl, projectSetupAskKind, type ProjectSetupAskKind, type ProjectSetupFailure, type ProjectSetupSnapshot } from '@studio/events';
import { Button } from '@astryxdesign/core/Button';
import { Card } from '@astryxdesign/core/Card';
import { Divider } from '@astryxdesign/core/Divider';
import { CodeBlock } from '@astryxdesign/core/CodeBlock';
import { HStack, VStack } from '@astryxdesign/core/Layout';
import { Text } from '@astryxdesign/core/Text';
import { TextInput } from '@astryxdesign/core/TextInput';
import { Token } from '@astryxdesign/core/Token';
import { VisuallyHidden } from '@astryxdesign/core/VisuallyHidden';
import { useState } from 'react';
import { StatusDot } from '../chrome/StatusDot.js';
import { STATUS_DOT_SIZE } from '../chrome/tabs/geometry.js';
import { t, type StringKey } from '@studio/i18n';
import { canEditPreviewUrl, setupFailure, setupHeader, setupSteps, type SetupHeader, type SetupStep } from './state.js';
import type { AskState, PreviewUrlSaveState } from './store.js';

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

function stepLabel(step: SetupStep): string {
  if (step.kind === 'prepare') return t('projectSetup.preparation');
  if (step.kind === 'install') return t('projectSetup.installation');
  return t('projectSetup.server', { name: step.id });
}

function stepTestId(step: SetupStep): string {
  if (step.kind === 'prepare') return 'project-setup-preparation';
  if (step.kind === 'install') return 'project-setup-install';
  return `project-setup-server-${step.id}`;
}

function Script({ label, code, testId }: { label: string; code: string; testId: string }): React.JSX.Element {
  return <CodeBlock code={code} title={label} width="100%" isWrapped isCollapsible
    collapsibleThreshold={SCRIPT_COLLAPSE_LINES} data-testid={testId} />;
}

function ScriptBlock({ label, script, testId }: { label: string; script: string; testId: string }): React.JSX.Element {
  if (script === '') {
    return <VStack gap={1} style={{ minWidth: 0 }}>
      <Text size="sm" weight="medium">{label}</Text>
      <Text size="xsm" color="secondary" data-testid={testId}>{t('projectSetup.noCommand')}</Text>
    </VStack>;
  }
  return <Script label={label} code={script} testId={testId} />;
}

function ChipRow({ label, paths, testId }: { label: string; paths: readonly string[]; testId: string }): React.JSX.Element {
  return <VStack gap={1} style={{ minWidth: 0 }} data-testid={testId}>
    <Text size="xsm" color="secondary">{label}</Text>
    {paths.length === 0
      ? <Text size="xsm" color="secondary">{t('projectSetup.none')}</Text>
      : <HStack gap={1} wrap="wrap" style={{ minWidth: 0 }}>
        {paths.map((path) => <Token key={path} label={path} size="sm" />)}
      </HStack>}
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
  isServerLive?: boolean;
  previewUrlSave?: PreviewUrlSaveState;
  onSavePreviewUrl?: (serverId: string, previewUrl: string) => void;
  onEditPreviewUrl?: (serverId: string) => void;
}

function PreviewUrlField({ serverId, savedUrl, editable, save, onSave, onEdit }: {
  serverId: string;
  savedUrl: string;
  editable: boolean;
  save: PreviewUrlSaveState;
  onSave: (serverId: string, previewUrl: string) => void;
  onEdit?: (serverId: string) => void;
}): React.JSX.Element {
  const [draft, setDraft] = useState(savedUrl);
  const unchanged = (draft.trim() === '' ? '' : normalizePreviewUrl(draft)) === savedUrl;
  const disabled = !editable || save.kind === 'saving';
  const submit = (): void => {
    if (!disabled && !unchanged) onSave(serverId, draft.trim());
  };
  const saving = save.kind === 'saving' && save.serverId === serverId;
  return <VStack gap={2} style={{ minWidth: 0 }} data-testid={`project-setup-preview-${serverId}`}>
    <TextInput label={t('projectSetup.previewUrl.label', { name: serverId })}
      value={draft} isDisabled={disabled} onChange={(value) => { setDraft(value); onEdit?.(serverId); }}
      onEnter={submit} data-testid={`project-setup-preview-input-${serverId}`} />
    <Text size="xsm" color="secondary">{t('projectSetup.previewUrl.hint')}</Text>
    {!editable ? <Text size="xsm" color="secondary">{t('projectSetup.previewUrl.stopped')}</Text> : null}
    <HStack hAlign="end" gap={2}>
      <Button label={t(saving ? 'projectSetup.previewUrl.saving' : 'projectSetup.previewUrl.save')}
        variant="secondary" isDisabled={disabled || unchanged} onClick={submit}
        data-testid={`project-setup-preview-save-${serverId}`} />
    </HStack>
    {save.kind === 'failed' && save.serverId === serverId ? <Text size="sm" role="alert"
      style={{ overflowWrap: 'anywhere', color: 'var(--color-text-orange)' }}>{save.reason}</Text> : null}
  </VStack>;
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
    <HStack gap={3} vAlign="start" style={{ flex: '1 1 auto', minWidth: 0 }}>
      <HeaderDot header={header} />
      <VStack gap={0.5} style={{ minWidth: 0 }}>
        <Text type="body">{t(header.headline)}</Text>
        {header.detail === null ? null : <Text type="supporting">{t(header.detail)}</Text>}
      </VStack>
    </HStack>
    {actions === null ? null : <HStack gap={2} style={{ flex: '0 0 auto' }}>{actions}</HStack>}
  </HStack>;
}

/** Running and stopping belong to the canvas run control; this section is the setup script alone. */
export function ProjectSetupBody({ snapshot, readFailed = false, ask = 'idle', isServerLive = false, onAsk,
  previewUrlSave = { kind: 'idle' }, onSavePreviewUrl, onEditPreviewUrl }: ProjectSetupPanelProps): React.JSX.Element {
  const header = setupHeader(snapshot, readFailed);
  const steps = snapshot === null ? [] : setupSteps(snapshot);
  const install = snapshot?.saved?.definition.install;
  const failure = setupFailure(snapshot);
  const askKind = snapshot === null ? null : projectSetupAskKind(snapshot) ?? (canRedoProjectSetup(snapshot) ? 'redo' : null);
  const actions = askKind === null ? null : <Button label={t(ASK[askKind].label)} variant={askKind === 'redo' ? 'secondary' : 'primary'}
    isDisabled={ask === 'sending'} onClick={onAsk} data-testid={askKind === 'redo' ? 'project-setup-redo' : 'project-setup-ask'} />;
  const rows: React.ReactNode[] = [<StatusRow key="status" header={header} actions={actions} />];
  if (askKind !== null && ask !== 'idle') {
    rows.push(<div key="ask" style={ROW}>
      <Text type="supporting" role="status" data-testid="project-setup-ask-status">{t(ASK[askKind].status[ask])}</Text>
    </div>);
  }
  for (const move of snapshot?.portMoves ?? []) {
    rows.push(<div key={`port-${move.from}`} style={ROW}>
      <Text type="supporting" role="status" data-testid="project-setup-port-moved">{t('projectSetup.portMoved', move)}</Text>
    </div>);
  }
  for (const step of steps) {
    rows.push(<VStack key={`${step.kind}-${step.id}`} gap={2} style={ROW}>
      <ScriptBlock label={stepLabel(step)} script={step.script} testId={stepTestId(step)} />
      {step.kind === 'install' && install !== undefined ? <HStack gap={6} wrap="wrap">
        <ChipRow label={t('projectSetup.installInputs')} paths={install.inputs} testId="project-setup-install-inputs" />
        <ChipRow label={t('projectSetup.installOutputs')} paths={install.outputs} testId="project-setup-install-outputs" />
      </HStack> : null}
      {step.server === undefined ? null : <Text type="supporting" style={{ overflowWrap: 'anywhere' }}>
        {t('projectSetup.serverDetails', { cwd: step.server.cwd, port: String(step.server.port) })}
      </Text>}
      {step.server === undefined || onSavePreviewUrl === undefined ? null : <PreviewUrlField
        key={step.server.previewUrl ?? ''} serverId={step.id} savedUrl={step.server.previewUrl ?? ''}
        editable={canEditPreviewUrl(snapshot, isServerLive)} save={previewUrlSave}
        onSave={onSavePreviewUrl} {...(onEditPreviewUrl === undefined ? {} : { onEdit: onEditPreviewUrl })} />}
    </VStack>);
  }
  if (failure !== null) rows.push(<div key="failure" style={ROW}><FailureBlock failure={failure} /></div>);
  return <VStack gap={2} style={PANE} data-testid="project-setup-panel" data-setup-state={header.state}>
    <VStack gap={0.5}>
      <Text type="body" size="lg" color="secondary">{t('projectSetup.section')}</Text>
      <Text type="supporting">{t('projectSetup.section.description')}</Text>
    </VStack>
    {/* A changed heading is not announced; this line is. */}
    <VisuallyHidden><Text role="status" data-testid="project-setup-status-text">{t(header.headline)}</Text></VisuallyHidden>
    <Card padding={0}>
      <VStack gap={0}>{rows.flatMap((row, index) => index === 0 ? [row] : [<Divider key={`divider-${String(index)}`} />, row])}</VStack>
    </Card>
  </VStack>;
}
