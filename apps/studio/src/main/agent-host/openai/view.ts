import type { ProviderValidation } from './client.js';
import { encryptApiKey, decryptApiKey } from './credential.js';
import {
  clearCredential,
  clearProviderConfig,
  hasStoredCredential,
  providerConfig,
  readCredentialCipher,
  saveCredentialCipher,
  saveProviderConfig,
} from './provider-config.js';

/** What the renderer may know: the key's presence, never the key. */
export interface ProviderView {
  baseUrl: string;
  model: string;
  models: string[];
  validatedAt?: string;
  hasApiKey: boolean;
}

export function providerView(): ProviderView {
  const config = providerConfig();
  return {
    baseUrl: config.baseUrl,
    model: config.model,
    models: config.models,
    ...(config.validatedAt === undefined ? {} : { validatedAt: config.validatedAt }),
    hasApiKey: hasStoredCredential(),
  };
}

export interface SaveProviderInput {
  baseUrl?: string;
  model?: string;
  models?: string[];
  /** Absent leaves the stored key; `''` removes it; anything else replaces it. */
  apiKey?: string;
}

export function saveProvider(input: SaveProviderInput): ProviderView {
  const apiKey = input.apiKey;
  if (apiKey !== undefined) {
    if (apiKey === '') clearCredential();
    else saveCredentialCipher(encryptApiKey(apiKey));
  }
  saveProviderConfig({
    ...(input.baseUrl === undefined ? {} : { baseUrl: input.baseUrl }),
    ...(input.model === undefined ? {} : { model: input.model }),
    ...(input.models === undefined ? {} : { models: input.models }),
  });
  return providerView();
}

export function rememberValidation(validation: ProviderValidation): ProviderView {
  saveProviderConfig({
    baseUrl: providerConfig().baseUrl,
    model: validation.model,
    models: validation.models,
    validatedAt: new Date().toISOString(),
  });
  return providerView();
}

export function clearProvider(): ProviderView {
  clearProviderConfig();
  clearCredential();
  return providerView();
}

/** Decrypted at the moment of a request; absent when the person has not stored one. */
export function apiKeyForRequest(): string | undefined {
  const cipher = readCredentialCipher();
  if (cipher === '') return undefined;
  try {
    return decryptApiKey(cipher);
  } catch {
    // A keychain that vanished makes the provider look unconfigured; it must not take the session down.
    return undefined;
  }
}
