import type { AgentConnection } from '@studio/events';
import { t } from '@studio/i18n';
import type { AgentBackend } from '../backend.js';
import { apiKeyForRequest, providerView } from './view.js';
import { OpenAiSession, type OpenAiSessionOptions } from './session.js';

/** Always a session: a missing endpoint is reported by the session, not by refusing to make one. */
export function createOpenAiSession(options: Omit<OpenAiSessionOptions, 'provider' | 'baseUrl' | 'model' | 'models' | 'apiKey'>): AgentBackend {
  const config = providerView();
  return new OpenAiSession({
    ...options,
    provider: () => {
      const live = providerView();
      return { baseUrl: live.baseUrl, model: live.model, models: live.models };
    },
    baseUrl: config.baseUrl,
    model: config.model,
    models: config.models,
    apiKey: apiKeyForRequest,
  });
}

/** Whether the provider has everything a turn needs; the settings row shows the form when it does not. */
function openAiProviderReady(): boolean {
  const view = providerView();
  return view.baseUrl !== '' && view.model !== '' && view.hasApiKey;
}

/** The machine probe's verdict for an OpenAI-compatible provider: there is no CLI or sign-in to detect. */
export function probeOpenAiConnection(): AgentConnection {
  return openAiProviderReady()
    ? { status: 'ok', harness: 'openai' }
    : { status: 'unauthenticated', harness: 'openai', detail: t('chat.openai.notConfigured') };
}
