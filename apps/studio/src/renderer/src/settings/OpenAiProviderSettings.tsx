import { useCallback, useEffect, useState } from 'react';
import { Button } from '@astryxdesign/core/Button';
import { HStack } from '@astryxdesign/core/Layout';
import { Text } from '@astryxdesign/core/Text';
import { TextInput } from '@astryxdesign/core/TextInput';
import type {
  OpenAiProviderValidation,
  OpenAiProviderView,
  SaveOpenAiProviderRequest,
  ValidateOpenAiProviderRequest,
} from '@studio/events';
import { t } from '@studio/i18n';
import { studio } from '../bridge.js';
import { SettingsRow, SettingsSection } from './rows.js';

type Status =
  | { kind: 'idle' }
  | { kind: 'saving' | 'validating' | 'clearing' }
  | { kind: 'saved' | 'validated' }
  | { kind: 'failed'; message: string };

function ready(view: OpenAiProviderView | undefined): boolean {
  return view !== undefined && view.baseUrl !== '' && view.model !== '' && view.hasApiKey;
}

type Attempt<T> = { ok: true; value: T } | { ok: false; message: string };

// The bridge calls live outside the component so the React compiler has no try/catch to lower.
async function saveProvider(request: SaveOpenAiProviderRequest): Promise<Attempt<OpenAiProviderView>> {
  try {
    return { ok: true, value: await studio().openAiProviderSave(request) };
  } catch (error) {
    return { ok: false, message: (error as Error).message };
  }
}

async function validateProvider(request: ValidateOpenAiProviderRequest): Promise<Attempt<OpenAiProviderValidation>> {
  try {
    return { ok: true, value: await studio().openAiProviderValidate(request) };
  } catch (error) {
    return { ok: false, message: (error as Error).message };
  }
}

async function clearProvider(): Promise<Attempt<OpenAiProviderView>> {
  try {
    return { ok: true, value: await studio().openAiProviderClear() };
  } catch (error) {
    return { ok: false, message: (error as Error).message };
  }
}

export function OpenAiProviderSettings({ onConfigured }: { onConfigured?: (ready: boolean) => void }): React.JSX.Element {
  const [view, setView] = useState<OpenAiProviderView>();
  const [baseUrl, setBaseUrl] = useState('');
  const [model, setModel] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [status, setStatus] = useState<Status>({ kind: 'idle' });

  const apply = useCallback((next: OpenAiProviderView): void => {
    setView(next);
    setBaseUrl(next.baseUrl);
    setModel(next.model);
    onConfigured?.(ready(next));
  }, [onConfigured]);

  useEffect(() => {
    let live = true;
    studio().openAiProvider()
      .then((next: OpenAiProviderView) => { if (live) apply(next); })
      .catch(() => { if (live) onConfigured?.(false); });
    return () => { live = false; };
  }, [apply, onConfigured]);

  const busy = status.kind === 'saving' || status.kind === 'validating' || status.kind === 'clearing';

  const save = useCallback(async (): Promise<void> => {
    setStatus({ kind: 'saving' });
    const request = { baseUrl, model, ...(apiKey === '' ? {} : { apiKey }) };
    const outcome = await saveProvider(request);
    if (!outcome.ok) {
      setStatus({ kind: 'failed', message: outcome.message });
      return;
    }
    apply(outcome.value);
    setApiKey('');
    setStatus({ kind: 'saved' });
  }, [apply, apiKey, baseUrl, model]);

  const validate = useCallback(async (): Promise<void> => {
    setStatus({ kind: 'validating' });
    const outcome = await validateProvider({ baseUrl, model, ...(apiKey === '' ? {} : { apiKey }) });
    if (!outcome.ok) {
      setStatus({ kind: 'failed', message: outcome.message });
      return;
    }
    if (!outcome.value.ok) {
      setStatus({ kind: 'failed', message: outcome.value.message });
      return;
    }
    // A check against an unsaved draft must not replace what the person typed.
    setStatus({ kind: 'validated' });
  }, [apiKey, baseUrl, model]);

  const clear = useCallback(async (): Promise<void> => {
    setStatus({ kind: 'clearing' });
    const outcome = await clearProvider();
    if (!outcome.ok) {
      setStatus({ kind: 'failed', message: outcome.message });
      return;
    }
    apply(outcome.value);
    setApiKey('');
    setStatus({ kind: 'idle' });
  }, [apply]);

  const statusText = status.kind === 'failed'
    ? status.message
    : status.kind === 'saved'
      ? t('settings.openai.saved')
      : status.kind === 'validated'
        ? t('settings.openai.validated')
        : view?.hasApiKey === true
          ? t('settings.openai.connected')
          : t('settings.openai.notConfigured');

  return (
    <SettingsSection label={t('settings.openai.title')} description={t('settings.openai.description')} testId="settings-section-openai">
      <SettingsRow
        label={t('settings.openai.endpoint')}
        control={<div style={{ width: 320 }}>
          <TextInput label={t('settings.openai.endpoint')} isLabelHidden value={baseUrl} onChange={setBaseUrl}
            placeholder="https://openrouter.ai/api/v1" isDisabled={busy} data-testid="settings-openai-endpoint" />
        </div>}
      />
      <SettingsRow
        label={t('settings.openai.apiKey')}
        description={view?.hasApiKey === true ? t('settings.openai.keyStored') : undefined}
        control={<div style={{ width: 320 }}>
          <TextInput label={t('settings.openai.apiKey')} isLabelHidden type="password" value={apiKey} onChange={setApiKey}
            placeholder={t('settings.openai.apiKeyPlaceholder')} isDisabled={busy} data-testid="settings-openai-key" />
        </div>}
      />
      <SettingsRow
        label={t('settings.openai.model')}
        control={<div style={{ width: 320 }}>
          <TextInput label={t('settings.openai.model')} isLabelHidden value={model} onChange={setModel}
            placeholder={t('settings.openai.modelPlaceholder')} isDisabled={busy} data-testid="settings-openai-model" />
        </div>}
      />
      <SettingsRow
        label={t('settings.openai.status')}
        description={statusText}
        control={<HStack gap={2}>
          <Button label={t('settings.openai.test')} variant="secondary" size="sm" isDisabled={busy} onClick={() => { void validate(); }} data-testid="settings-openai-test" />
          <Button label={t('settings.openai.save')} variant="primary" size="sm" isDisabled={busy} onClick={() => { void save(); }} data-testid="settings-openai-save" />
          {view !== undefined && (view.hasApiKey || view.baseUrl !== '') &&
            <Button label={t('settings.openai.remove')} variant="secondary" size="sm" isDisabled={busy} onClick={() => { void clear(); }} data-testid="settings-openai-remove" />}
        </HStack>}
      />
      <Text type="supporting">{t('settings.openai.keyNote')}</Text>
    </SettingsSection>
  );
}
