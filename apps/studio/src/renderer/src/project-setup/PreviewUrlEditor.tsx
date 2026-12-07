import { useLayoutEffect, useState, useSyncExternalStore } from 'react';
import { Button } from '@astryxdesign/core/Button';
import { HStack, VStack } from '@astryxdesign/core/Layout';
import { Text } from '@astryxdesign/core/Text';
import { TextInput } from '@astryxdesign/core/TextInput';
import type { ProjectSetupSnapshot, VersionedProjectSetup } from '@studio/events';
import { t } from '@studio/i18n';
import { createPreviewUrlController, previewUrlInitialState, type PreviewUrlState, type SavePreviewUrl } from './previewUrlState.js';

type SetupPreview = NonNullable<ProjectSetupSnapshot['previews']>[string];

function PreviewUrlField({ state, preview, onEdit, onSave }: {
  state: PreviewUrlState;
  preview: SetupPreview | undefined;
  onEdit: (value: string) => void;
  onSave: () => void;
}): React.JSX.Element {
  const error = state.phase === 'failed' ? state.reason ?? t('projectSetup.preview.unavailable')
    : state.phase === 'editing' && state.error !== null ? t(state.error === 'invalid' ? 'projectSetup.preview.invalid' : 'projectSetup.preview.changed')
      : null;
  const status = state.phase === 'saving' ? t('projectSetup.preview.saving')
    : state.phase === 'saved' ? t('projectSetup.preview.saved') : null;
  return <VStack gap={1} style={{ minWidth: 0 }} data-testid={`project-setup-preview-${state.serverId}`} data-phase={state.phase}>
    {preview?.kind === 'detected' ? <HStack gap={2} wrap="wrap" data-testid={`project-setup-preview-detected-${state.serverId}`} style={{ minWidth: 0 }}>
      <Text type="supporting" color="secondary">{t('projectSetup.preview.detected')}</Text>
      <Text type="supporting" style={{ overflowWrap: 'anywhere', minWidth: 0, userSelect: 'text' }}>{preview.url}</Text>
    </HStack> : null}
    {preview?.kind === 'conflict' ? <VStack gap={1} data-testid={`project-setup-preview-conflict-${state.serverId}`} style={{ minWidth: 0 }}>
      <Text type="supporting" style={{ overflowWrap: 'anywhere', userSelect: 'text' }}>{preview.url}</Text>
      <Text type="supporting" color="secondary" style={{ overflowWrap: 'anywhere' }}>{t(preview.heldBy === 'another-project' ? 'projectSetup.preview.runningConflict' : 'projectSetup.preview.serverConflict')}</Text>
    </VStack> : null}
    <HStack gap={2} vAlign="end" style={{ minWidth: 0 }}>
      <TextInput label={t('projectSetup.preview.label')} value={state.value} onChange={onEdit}
        description={t('projectSetup.preview.description')} width="100%"
        {...(error === null ? {} : { status: { type: 'error' as const } })} />
      <Button label={t('projectSetup.preview.save')} variant="secondary" onClick={onSave}
        isDisabled={state.phase === 'saving'} data-testid={`project-setup-preview-save-${state.serverId}`}
        style={{ flexShrink: 0 }} />
    </HStack>
    <div>
      {error === null ? null : <Text type="supporting" role="alert" style={{ overflowWrap: 'anywhere' }}>{error}</Text>}
      {status === null ? null : <Text type="supporting" role="status">{status}</Text>}
    </div>
  </VStack>;
}

export function PreviewUrlEditor({ saved, serverId, preview, onSave }: {
  saved: VersionedProjectSetup;
  serverId: string;
  preview?: SetupPreview;
  onSave: SavePreviewUrl;
}): React.JSX.Element {
  const [controller] = useState(() => createPreviewUrlController(previewUrlInitialState(saved, serverId)));
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
  useLayoutEffect(() => { controller.dispatch({ type: 'observed', saved }); }, [controller, saved]);
  useLayoutEffect(() => () => { controller.dispatch({ type: 'canceled' }); }, [controller]);
  return <PreviewUrlField state={state} preview={preview} onEdit={(value) => { controller.dispatch({ type: 'edited', value }); }}
    onSave={() => { void controller.submit(onSave); }} />;
}
