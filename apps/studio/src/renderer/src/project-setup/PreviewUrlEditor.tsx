import { useLayoutEffect, useState, useSyncExternalStore } from 'react';
import { Button } from '@astryxdesign/core/Button';
import { HStack, VStack } from '@astryxdesign/core/Layout';
import { Text } from '@astryxdesign/core/Text';
import { TextInput } from '@astryxdesign/core/TextInput';
import type { VersionedProjectSetup } from '@studio/events';
import { t } from '@studio/i18n';
import { createPreviewUrlController, previewUrlInitialState, type PreviewUrlState, type SavePreviewUrl } from './previewUrlState.js';

function PreviewUrlField({ state, onEdit, onSave }: {
  state: PreviewUrlState;
  onEdit: (value: string) => void;
  onSave: () => void;
}): React.JSX.Element {
  const error = state.phase === 'failed' ? state.reason ?? t('projectSetup.preview.unavailable')
    : state.phase === 'editing' && state.error !== null ? t(state.error === 'invalid' ? 'projectSetup.preview.invalid' : 'projectSetup.preview.changed')
      : null;
  const status = state.phase === 'saving' ? t('projectSetup.preview.saving')
    : state.phase === 'saved' ? t('projectSetup.preview.saved') : null;
  return <VStack gap={1} style={{ minWidth: 0 }} data-testid={`project-setup-preview-${state.serverId}`} data-phase={state.phase}>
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

export function PreviewUrlEditor({ saved, serverId, onSave }: {
  saved: VersionedProjectSetup;
  serverId: string;
  onSave: SavePreviewUrl;
}): React.JSX.Element {
  const [controller] = useState(() => createPreviewUrlController(previewUrlInitialState(saved, serverId)));
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
  useLayoutEffect(() => { controller.dispatch({ type: 'observed', saved }); }, [controller, saved]);
  useLayoutEffect(() => () => { controller.dispatch({ type: 'canceled' }); }, [controller]);
  return <PreviewUrlField state={state} onEdit={(value) => { controller.dispatch({ type: 'edited', value }); }}
    onSave={() => { void controller.submit(onSave); }} />;
}
