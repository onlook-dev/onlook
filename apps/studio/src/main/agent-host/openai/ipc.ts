import {
  IPC_INVOKE,
  type OpenAiProviderValidation,
  type OpenAiProviderView,
  type SaveOpenAiProviderRequest,
  type ValidateOpenAiProviderRequest,
} from '@studio/events';
import { t } from '@studio/i18n';
import { handle } from '../../ipc/bridge.js';
import { rememberCatalog } from '../preferences.js';
import { broadcastSettingsChanged } from '../../settings/changed.js';
import { noteOpenAiProviderChanged } from '../index.js';
import { OpenAiRequestError, errorCodeForStatus, validateProvider } from './client.js';
import { normalizeBaseUrl, providerConfig } from './provider-config.js';
import { apiKeyForRequest, clearProvider, providerView, rememberValidation, saveProvider } from './view.js';

type ValidationCode = Extract<OpenAiProviderValidation, { ok: false }>['code'];

const VALIDATION_CODES: readonly ValidationCode[] = [
  'unauthenticated',
  'credential_rejected',
  'billing_error',
  'model_error',
  'rate_limited',
  'api_error',
  'not_configured',
];

function validationCode(status: number | null): ValidationCode {
  const code = errorCodeForStatus(status);
  return VALIDATION_CODES.find((candidate) => candidate === code) ?? 'api_error';
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' ? value.trim() : undefined;
}

export function registerOpenAiProviderIpc(): void {
  handle(IPC_INVOKE.openAiProvider, (): OpenAiProviderView => providerView());

  handle(IPC_INVOKE.openAiProviderSave, (_event, request?: SaveOpenAiProviderRequest): OpenAiProviderView => {
    const baseUrl = text(request?.baseUrl);
    const model = text(request?.model);
    const models = Array.isArray(request?.models)
      ? request.models.filter((entry): entry is string => typeof entry === 'string' && entry.trim() !== '')
      : undefined;
    const apiKey = typeof request?.apiKey === 'string' ? request.apiKey : undefined;
    const view = saveProvider({
      ...(baseUrl === undefined ? {} : { baseUrl }),
      ...(model === undefined ? {} : { model }),
      ...(models === undefined ? {} : { models }),
      ...(apiKey === undefined ? {} : { apiKey }),
    });
    broadcastSettingsChanged();
    noteOpenAiProviderChanged();
    return view;
  });

  handle(IPC_INVOKE.openAiProviderClear, (): OpenAiProviderView => {
    const view = clearProvider();
    broadcastSettingsChanged();
    noteOpenAiProviderChanged();
    return view;
  });

  handle(IPC_INVOKE.openAiProviderValidate, async (_event, request?: ValidateOpenAiProviderRequest): Promise<OpenAiProviderValidation> => {
    const stored = providerConfig();
    const baseUrl = normalizeBaseUrl(text(request?.baseUrl) ?? stored.baseUrl);
    const model = text(request?.model) ?? stored.model;
    const apiKey = typeof request?.apiKey === 'string' && request.apiKey !== '' ? request.apiKey : apiKeyForRequest();
    if (baseUrl === '' || model === '') {
      return { ok: false, code: 'not_configured', message: t('settings.openai.missing') };
    }
    if (apiKey === undefined || apiKey === '') {
      return { ok: false, code: 'unauthenticated', message: t('settings.openai.missingKey') };
    }
    try {
      const validation = await validateProvider({ baseUrl, apiKey, model, signal: AbortSignal.timeout(20_000) });
      // A draft endpoint is only checked; nothing about it is stored until Save.
      if (baseUrl === stored.baseUrl && model === stored.model) {
        rememberValidation(validation);
        // The Model row reads main's catalog, so a provider that answered with its list fills it without a session.
        if (rememberCatalog('openai', validation.models.map((value) => ({ value, displayName: value })))) {
          broadcastSettingsChanged();
        }
      }
      return { ok: true, view: providerView() };
    } catch (error) {
      if (error instanceof OpenAiRequestError) {
        return { ok: false, code: validationCode(error.status), message: error.message };
      }
      return { ok: false, code: 'api_error', message: (error as Error).message };
    }
  });
}
