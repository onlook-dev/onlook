import { defineDomain } from '../../state/store.js';

/**
 * The endpoint and model a person typed. The key is deliberately absent: it lives, encrypted, in
 * its own domain so no settings or telemetry read can ever pick it up by spreading this record.
 */
export interface OpenAiProviderConfig {
  baseUrl: string;
  model: string;
  models: string[];
  /** ISO time of the last successful check; absent means the endpoint has not been proven yet. */
  validatedAt?: string;
}

const EMPTY_PROVIDER: OpenAiProviderConfig = { baseUrl: '', model: '', models: [] };

const providerDomain = defineDomain<OpenAiProviderConfig>({
  name: 'openai-provider',
  version: 1,
  fallback: () => ({ ...EMPTY_PROVIDER }),
});

/** `cipher` is `safeStorage.encryptString(...).toString('base64')`; the plaintext never reaches state. */
interface StoredCredential {
  cipher: string;
}

const credentialDomain = defineDomain<StoredCredential>({
  name: 'openai-credential',
  version: 1,
  fallback: () => ({ cipher: '' }),
});

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/** A base URL typed with a trailing slash and one without must produce one endpoint. */
export function normalizeBaseUrl(value: string): string {
  return value.trim().replace(/\/+$/, '');
}

function readConfig(): OpenAiProviderConfig {
  const raw = providerDomain.read() as Partial<OpenAiProviderConfig> | null;
  return {
    baseUrl: normalizeBaseUrl(text(raw?.baseUrl)),
    model: text(raw?.model),
    models: Array.isArray(raw?.models) ? raw.models.filter((model): model is string => typeof model === 'string' && model !== '') : [],
    ...(typeof raw?.validatedAt === 'string' && raw.validatedAt !== '' ? { validatedAt: raw.validatedAt } : {}),
  };
}

export function providerConfig(): OpenAiProviderConfig {
  return readConfig();
}

export function saveProviderConfig(patch: Partial<Omit<OpenAiProviderConfig, 'validatedAt'>> & { validatedAt?: string | undefined }): OpenAiProviderConfig {
  const current = readConfig();
  const next: OpenAiProviderConfig = {
    baseUrl: patch.baseUrl === undefined ? current.baseUrl : normalizeBaseUrl(patch.baseUrl),
    model: patch.model === undefined ? current.model : text(patch.model),
    models: patch.models === undefined
      ? current.models
      : [...new Set(patch.models.map((model) => model.trim()).filter((model) => model !== ''))],
  };
  const endpointChanged = next.baseUrl !== current.baseUrl || next.model !== current.model;
  if ('validatedAt' in patch) {
    if (patch.validatedAt !== undefined) next.validatedAt = patch.validatedAt;
  } else if (!endpointChanged && current.validatedAt !== undefined) {
    next.validatedAt = current.validatedAt;
  }
  providerDomain.write(next);
  return next;
}

export function clearProviderConfig(): void {
  providerDomain.erase();
}

export function readCredentialCipher(): string {
  const raw = credentialDomain.read() as Partial<StoredCredential> | null;
  return typeof raw?.cipher === 'string' ? raw.cipher : '';
}

export function hasStoredCredential(): boolean {
  return readCredentialCipher() !== '';
}

export function saveCredentialCipher(cipher: string): void {
  if (cipher === '') {
    credentialDomain.erase();
    return;
  }
  credentialDomain.write({ cipher });
}

export function clearCredential(): void {
  credentialDomain.erase();
}
