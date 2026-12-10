import type { SessionErrorCode } from '@studio/events';

/** One content part; the array form is what carries images to a vision-capable model. */
export type ChatContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } };

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | ChatContentPart[] | null;
  tool_calls?: ChatToolCall[];
  tool_call_id?: string;
}

export interface ChatToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

export interface ChatToolSpec {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

interface OpenAiUsage {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
}

interface StreamedToolCall {
  id: string;
  name: string;
  arguments: string;
}

export interface StreamResult {
  text: string;
  toolCalls: StreamedToolCall[];
  finishReason?: string;
  usage?: OpenAiUsage;
}

export interface StreamChatOptions {
  baseUrl: string;
  apiKey: string;
  model: string;
  messages: readonly ChatMessage[];
  tools?: readonly ChatToolSpec[];
  signal: AbortSignal;
  /** Bun and tests inject their own; production uses the global. */
  fetchImpl?: typeof fetch;
  onText?: (delta: string) => void;
}

interface ListModelsOptions {
  baseUrl: string;
  apiKey: string;
  signal: AbortSignal;
  fetchImpl?: typeof fetch;
}

/** A refusal the renderer can map onto its own error rows, with the provider's words kept for the log only. */
export class OpenAiRequestError extends Error {
  readonly status: number | null;
  readonly code: SessionErrorCode;

  constructor(message: string, status: number | null, code: SessionErrorCode) {
    super(message);
    this.name = 'OpenAiRequestError';
    this.status = status;
    this.code = code;
  }
}

const MODELS_PATH = '/models';
const CHAT_PATH = '/chat/completions';

/** A base URL typed as `https://host/v1/` and one as `https://host/v1` must reach the same endpoint. */
export function endpoint(baseUrl: string, path: string): string {
  return `${baseUrl.trim().replace(/\/+$/, '')}${path}`;
}

export function errorCodeForStatus(status: number | null): SessionErrorCode {
  if (status === 401) return 'unauthenticated';
  if (status === 403) return 'credential_rejected';
  if (status === 402) return 'billing_error';
  if (status === 404) return 'model_error';
  if (status === 413) return 'prompt_too_long';
  if (status === 429) return 'rate_limited';
  if (status !== null && status >= 500) return 'api_error';
  if (status !== null && status >= 400) return 'api_error';
  return 'api_error';
}

function headers(apiKey: string): Record<string, string> {
  return {
    'content-type': 'application/json',
    authorization: `Bearer ${apiKey}`,
  };
}

async function failure(response: Response): Promise<OpenAiRequestError> {
  let detail = '';
  try {
    detail = (await response.text()).slice(0, 2000);
  } catch {
    detail = '';
  }
  const parsed = ((): string | undefined => {
    try {
      const body = JSON.parse(detail) as { error?: { message?: unknown } };
      return typeof body.error?.message === 'string' ? body.error.message : undefined;
    } catch {
      return undefined;
    }
  })();
  const message = parsed ?? (detail === '' ? `HTTP ${response.status}` : detail);
  return new OpenAiRequestError(message, response.status, errorCodeForStatus(response.status));
}

function usageOf(raw: unknown): OpenAiUsage | undefined {
  if (raw === null || typeof raw !== 'object') return undefined;
  const record = raw as { prompt_tokens?: unknown; completion_tokens?: unknown; total_tokens?: unknown };
  const usage: OpenAiUsage = {};
  if (typeof record.prompt_tokens === 'number') usage.promptTokens = record.prompt_tokens;
  if (typeof record.completion_tokens === 'number') usage.completionTokens = record.completion_tokens;
  if (typeof record.total_tokens === 'number') usage.totalTokens = record.total_tokens;
  return Object.keys(usage).length === 0 ? undefined : usage;
}

interface WireToolCall {
  index?: number;
  id?: string;
  function?: { name?: string; arguments?: string };
}

interface WireChunk {
  choices?: {
    delta?: { content?: string | null; tool_calls?: WireToolCall[] };
    finish_reason?: string | null;
  }[];
  usage?: unknown;
  error?: { message?: unknown };
}

/** Streams one assistant turn, calling `onText` per delta and returning what the turn said. */
export async function streamChat(options: StreamChatOptions): Promise<StreamResult> {
  const doFetch = options.fetchImpl ?? fetch;
  const body: Record<string, unknown> = {
    model: options.model,
    messages: options.messages,
    stream: true,
    stream_options: { include_usage: true },
  };
  if (options.tools !== undefined && options.tools.length > 0) {
    body['tools'] = options.tools;
    body['tool_choice'] = 'auto';
  }

  const response = await doFetch(endpoint(options.baseUrl, CHAT_PATH), {
    method: 'POST',
    headers: headers(options.apiKey),
    body: JSON.stringify(body),
    signal: options.signal,
  });
  if (!response.ok) throw await failure(response);
  if (response.body === null) throw new OpenAiRequestError('The provider returned no body.', response.status, 'api_error');

  let text = '';
  let finishReason: string | undefined;
  let usage: OpenAiUsage | undefined;
  const calls: { id: string; name: string; arguments: string }[] = [];

  const consume = (chunk: WireChunk): void => {
    if (chunk.error !== undefined) throw new OpenAiRequestError(
      typeof chunk.error.message === 'string' ? chunk.error.message : 'The provider reported an error.',
      null,
      'api_error',
    );
    if (chunk.usage !== undefined) usage = usageOf(chunk.usage);
    for (const choice of chunk.choices ?? []) {
      const delta = choice.delta;
      if (typeof delta?.content === 'string' && delta.content !== '') {
        text += delta.content;
        options.onText?.(delta.content);
      }
      for (const tool of delta?.tool_calls ?? []) {
        const index = tool.index ?? calls.length;
        const call = calls[index] ?? { id: '', name: '', arguments: '' };
        if (typeof tool.id === 'string' && tool.id !== '') call.id = tool.id;
        if (typeof tool.function?.name === 'string' && tool.function.name !== '') call.name = tool.function.name;
        if (typeof tool.function?.arguments === 'string') call.arguments += tool.function.arguments;
        calls[index] = call;
      }
      if (typeof choice.finish_reason === 'string') finishReason = choice.finish_reason;
    }
  };

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newline = buffer.indexOf('\n');
      while (newline !== -1) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (line.startsWith('data:')) {
          const data = line.slice('data:'.length).trim();
          if (data === '[DONE]') return {
            text,
            toolCalls: calls.filter((call) => call.name !== ''),
            finishReason,
            ...(usage === undefined ? {} : { usage }),
          };
          if (data !== '') {
            try {
              consume(JSON.parse(data) as WireChunk);
            } catch (error) {
              if (error instanceof OpenAiRequestError) throw error;
              // A provider that emits a keep-alive or a partial line is not failing the turn.
            }
          }
        }
        newline = buffer.indexOf('\n');
      }
    }
    const tail = buffer.trim();
    if (tail.startsWith('data:')) {
      const data = tail.slice('data:'.length).trim();
      if (data !== '' && data !== '[DONE]') {
        try {
          consume(JSON.parse(data) as WireChunk);
        } catch (error) {
          if (error instanceof OpenAiRequestError) throw error;
        }
      }
    }
  } finally {
    reader.releaseLock();
  }

  return {
    text,
    toolCalls: calls.filter((call) => call.name !== ''),
    finishReason,
    ...(usage === undefined ? {} : { usage }),
  };
}

/** The model picker's source. Providers that do not implement it throw, and the form keeps the typed model. */
async function listModels(options: ListModelsOptions): Promise<string[]> {
  const doFetch = options.fetchImpl ?? fetch;
  const response = await doFetch(endpoint(options.baseUrl, MODELS_PATH), {
    method: 'GET',
    headers: headers(options.apiKey),
    signal: options.signal,
  });
  if (!response.ok) throw await failure(response);
  const body = (await response.json()) as { data?: unknown };
  if (!Array.isArray(body.data)) return [];
  return body.data.flatMap((item) => {
    if (item === null || typeof item !== 'object') return [];
    const id = (item as { id?: unknown }).id;
    return typeof id === 'string' && id !== '' ? [id] : [];
  });
}

export interface ValidateProviderOptions {
  baseUrl: string;
  apiKey: string;
  model: string;
  signal: AbortSignal;
  fetchImpl?: typeof fetch;
}

export interface ProviderValidation {
  models: string[];
  model: string;
}

/**
 * Verifies the key against the endpoint. `GET /models` is free and proves the credential; a provider
 * that does not serve it is checked with a one-token chat, which also proves the chosen model.
 */
export async function validateProvider(options: ValidateProviderOptions): Promise<ProviderValidation> {
  let models: string[] = [];
  try {
    models = await listModels(options);
  } catch (error) {
    if (!(error instanceof OpenAiRequestError) || (error.status !== 404 && error.status !== 405)) throw error;
  }
  if (models.length > 0 && models.includes(options.model)) return { models, model: options.model };
  const result = await streamChat({
    baseUrl: options.baseUrl,
    apiKey: options.apiKey,
    model: options.model,
    messages: [{ role: 'user', content: 'Reply with OK.' }],
    signal: options.signal,
    fetchImpl: options.fetchImpl,
  });
  void result;
  return { models, model: options.model };
}
