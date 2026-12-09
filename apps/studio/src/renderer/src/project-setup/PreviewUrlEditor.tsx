import { useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Button } from '@astryxdesign/core/Button';
import { Collapsible } from '@astryxdesign/core/Collapsible';
import { HStack, VStack } from '@astryxdesign/core/Layout';
import { Text } from '@astryxdesign/core/Text';
import { TextInput } from '@astryxdesign/core/TextInput';
import { VisuallyHidden } from '@astryxdesign/core/VisuallyHidden';
import { originForPort, type VersionedProjectSetup } from '@studio/events';
import { t } from '@studio/i18n';
import { createPreviewUrlController, previewUrlInitialState, type PreviewUrlState, type SavePreviewUrl, type SetupPreview } from './previewUrlState.js';
import './preview-url.css';

function summary(preview: SetupPreview): { address: string; source: string; detail?: string } {
  switch (preview.kind) {
    case 'port': return { address: originForPort(preview.port), source: t('projectSetup.preview.local') };
    case 'detected': return { address: preview.url, source: t('projectSetup.preview.detected') };
    case 'manual': return { address: preview.url, source: t('projectSetup.preview.custom') };
    case 'conflict': {
      const key = preview.heldBy === 'another-project' ? 'projectSetup.preview.runningConflict' : 'projectSetup.preview.serverConflict';
      return { address: originForPort(preview.port), source: t('projectSetup.preview.fallback'), detail: t(key, { url: preview.url }) };
    }
  }
}

function refusalText(state: PreviewUrlState): string | null {
  if (state.phase !== 'refused') return null;
  switch (state.refusal.kind) {
    case 'invalid': return t('projectSetup.preview.invalid');
    case 'changed': return t('projectSetup.preview.changed');
    case 'unavailable': return t('projectSetup.preview.unavailable');
    case 'save': return state.refusal.reason;
  }
}

export function PreviewUrlEditor({ saved, serverId, preview, onSave }: {
  saved: VersionedProjectSetup;
  serverId: string;
  preview?: SetupPreview | undefined;
  onSave: SavePreviewUrl;
}): React.JSX.Element {
  const [controller] = useState(() => createPreviewUrlController(previewUrlInitialState(saved, serverId, preview)));
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
  const root = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const errorId = useId();
  const open = state.phase !== 'resting';
  const wasOpen = useRef(false);
  useLayoutEffect(() => { controller.dispatch({ type: 'observed', saved, preview }); }, [controller, saved, preview]);
  useLayoutEffect(() => () => { controller.dispatch({ type: 'canceled' }); }, [controller]);
  useLayoutEffect(() => {
    if (open === wasOpen.current) return;
    wasOpen.current = open;
    if (open) input.current?.focus({ preventScroll: true });
    else if (document.activeElement === document.body || root.current?.contains(document.activeElement)) {
      root.current?.querySelector<HTMLButtonElement>('button[aria-expanded]')?.focus({ preventScroll: true });
    }
  }, [open]);
  useLayoutEffect(() => {
    const disclosure = root.current;
    if (!open || disclosure === null) return;
    const cancelOnEscape = (event: KeyboardEvent): void => {
      if (event.isComposing || event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      controller.dispatch({ type: 'canceled' });
    };
    disclosure.addEventListener('keydown', cancelOnEscape);
    return () => { disclosure.removeEventListener('keydown', cancelOnEscape); };
  }, [controller, open]);

  const cancel = (): void => { controller.dispatch({ type: 'canceled' }); };
  const submit = (): void => { void controller.submit(onSave); };
  const { address, source, detail } = summary(state.preview);
  const error = refusalText(state);
  const saving = state.phase === 'saving';
  const editId = `project-setup-preview-edit-${serverId}`;
  return <Collapsible ref={root} className="setup-preview" isOpen={open}
    onOpenChange={(next) => { controller.dispatch({ type: next ? 'opened' : 'canceled' }); }}
    data-testid={`project-setup-preview-${serverId}`} data-phase={state.phase}
    trigger={<>
      {open ? <VisuallyHidden>{t('projectSetup.preview.label')}</VisuallyHidden> : null}
      <span className="setup-preview-summary">
        <span className="setup-preview-address" title={address} data-preview-source={state.preview.kind}>
          <Text type="supporting" color="secondary">{t('projectSetup.preview.summary', { address, source })}</Text>
        </span>
        {detail === undefined ? null : <span className="setup-preview-detail" title={detail} data-testid={`project-setup-preview-conflict-${serverId}`}>
          <Text type="supporting" color="secondary">{detail}</Text>
        </span>}
        <Text type="supporting" color="secondary" className="setup-preview-edit" data-testid={editId}>
          {t('projectSetup.preview.edit')}
        </Text>
      </span>
    </>}>
    <div className="setup-preview-clip" inert={!open} aria-hidden={!open}>
      <form className="setup-preview-form" noValidate onSubmit={(event) => { event.preventDefault(); submit(); }}>
        <VStack gap={1}>
          <HStack gap={2} wrap="wrap" vAlign="center">
            <div className="setup-preview-field">
              <TextInput ref={input} label={t('projectSetup.preview.label')} isLabelHidden width="100%"
                description={t('projectSetup.preview.description')} aria-errormessage={error === null ? undefined : errorId}
                value={state.phase === 'resting' ? '' : state.value}
                isDisabled={saving} disabledMessage={t('projectSetup.preview.saving')} onChange={(value) => { controller.dispatch({ type: 'edited', value }); }}
                onKeyDown={(event) => {
                  if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
                  event.preventDefault();
                  submit();
                }}
                {...(error === null ? {} : { status: { type: 'error' as const } })} />
            </div>
            <HStack gap={1}>
              <Button label={t('projectSetup.preview.cancel')} size="sm" variant="ghost" type="button" onClick={cancel} />
              <Button label={t(saving ? 'projectSetup.preview.saving' : 'projectSetup.preview.save')} size="sm" variant="secondary" type="submit"
                isDisabled={saving} data-testid={`project-setup-preview-save-${serverId}`} />
            </HStack>
          </HStack>
          {error === null ? null : <Text type="supporting" id={errorId} role="alert" className="setup-preview-error">{error}</Text>}
        </VStack>
      </form>
    </div>
  </Collapsible>;
}
