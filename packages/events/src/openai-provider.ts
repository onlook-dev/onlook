/** What the renderer may know about the OpenAI-compatible provider: the key's presence, never the key. */
export interface OpenAiProviderView {
  baseUrl: string;
  model: string;
  models: string[];
  /** ISO time of the last successful check; absent until the endpoint has been proven. */
  validatedAt?: string;
  hasApiKey: boolean;
}

export interface SaveOpenAiProviderRequest {
  baseUrl?: string;
  model?: string;
  models?: string[];
  /** Absent leaves the stored key; `''` removes it; anything else replaces it. */
  apiKey?: string;
}

export interface ValidateOpenAiProviderRequest {
  baseUrl?: string;
  model?: string;
  /** A draft key is checked without being stored; absent uses the stored one. */
  apiKey?: string;
}

export type OpenAiProviderValidation =
  | { ok: true; view: OpenAiProviderView }
  | { ok: false; code: 'unauthenticated' | 'credential_rejected' | 'billing_error' | 'model_error' | 'rate_limited' | 'api_error' | 'not_configured'; message: string };
