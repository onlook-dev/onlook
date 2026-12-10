import { describe, expect, it } from 'bun:test';
import { OpenAiRequestError, endpoint, errorCodeForStatus, streamChat, validateProvider } from './client.js';

const fakeFetch = (impl: (...args: Parameters<typeof fetch>) => Promise<Response>): typeof fetch => impl as unknown as typeof fetch;

function sse(lines: readonly string[]): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const encoder = new TextEncoder();
      for (const line of lines) controller.enqueue(encoder.encode(`${line}\n\n`));
      controller.close();
    },
  });
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

function data(...chunks: readonly unknown[]): Response {
  return sse([...chunks.map((chunk) => `data: ${JSON.stringify(chunk)}`), 'data: [DONE]']);
}

describe('streamChat', () => {
  it('collects text deltas and usage, and calls onText per delta', async () => {
    const seen: string[] = [];
    const result = await streamChat({
      baseUrl: 'https://provider.test/v1/',
      apiKey: 'sk-test',
      model: 'model-a',
      messages: [{ role: 'user', content: 'hi' }],
      signal: new AbortController().signal,
      onText: (delta) => seen.push(delta),
      fetchImpl: fakeFetch(async (input, init) => {
        expect(String(input)).toBe('https://provider.test/v1/chat/completions');
        const headers = init?.headers as Record<string, string> | undefined;
        expect(headers?.authorization).toBe('Bearer sk-test');
        return data(
          { choices: [{ delta: { content: 'Hel' } }] },
          { choices: [{ delta: { content: 'lo' } }], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } },
          { choices: [{ delta: {}, finish_reason: 'stop' }] },
        );
      }),
    });
    expect(seen).toEqual(['Hel', 'lo']);
    expect(result.text).toBe('Hello');
    expect(result.finishReason).toBe('stop');
    expect(result.usage).toEqual({ promptTokens: 3, completionTokens: 2, totalTokens: 5 });
    expect(result.toolCalls).toEqual([]);
  });

  it('assembles a streamed tool call from its fragments', async () => {
    const result = await streamChat({
      baseUrl: 'https://provider.test/v1',
      apiKey: 'k',
      model: 'm',
      messages: [],
      signal: new AbortController().signal,
      fetchImpl: fakeFetch(async () => data(
        { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'Read', arguments: '{"pa' } }] } }] },
        { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'th":"a.txt"}' } }] }, finish_reason: 'tool_calls' }] },
      )),
    });
    expect(result.toolCalls).toEqual([{ id: 'call_1', name: 'Read', arguments: '{"path":"a.txt"}' }]);
    expect(result.finishReason).toBe('tool_calls');
  });

  it("keeps the provider's words and status when the endpoint refuses", async () => {
    const error = await streamChat({
      baseUrl: 'https://provider.test/v1',
      apiKey: 'k',
      model: 'm',
      messages: [],
      signal: new AbortController().signal,
      fetchImpl: fakeFetch(async () => new Response(JSON.stringify({ error: { message: 'bad key' } }), { status: 401 })),
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(OpenAiRequestError);
    expect(error).toMatchObject({ message: 'bad key', status: 401, code: 'unauthenticated' });
  });
});

describe('validateProvider', () => {
  it('uses the models list when the endpoint serves it', async () => {
    const validation = await validateProvider({
      baseUrl: 'https://provider.test/v1',
      apiKey: 'k',
      model: 'model-b',
      signal: new AbortController().signal,
      fetchImpl: fakeFetch(async () => new Response(JSON.stringify({ data: [{ id: 'model-a' }, { id: 'model-b' }] }), { status: 200 })),
    });
    expect(validation).toEqual({ models: ['model-a', 'model-b'], model: 'model-b' });
  });

  it('proves the key with a one-token chat when /models is not served', async () => {
    let calls = 0;
    const validation = await validateProvider({
      baseUrl: 'https://provider.test/v1',
      apiKey: 'k',
      model: 'model-b',
      signal: new AbortController().signal,
      fetchImpl: fakeFetch(async () => {
        calls += 1;
        if (calls === 1) return new Response('no list', { status: 404 });
        return data({ choices: [{ delta: { content: 'OK' } }] });
      }),
    });
    expect(validation).toEqual({ models: [], model: 'model-b' });
  });
});

describe('error code mapping', () => {
  it('separates a bad key, a rejected credential, billing, a missing model and a rate limit', () => {
    expect(errorCodeForStatus(401)).toBe('unauthenticated');
    expect(errorCodeForStatus(403)).toBe('credential_rejected');
    expect(errorCodeForStatus(402)).toBe('billing_error');
    expect(errorCodeForStatus(404)).toBe('model_error');
    expect(errorCodeForStatus(429)).toBe('rate_limited');
    expect(errorCodeForStatus(null)).toBe('api_error');
  });

  it('joins a base URL and a path without doubling or losing a slash', () => {
    expect(endpoint('https://x.test/v1/', '/models')).toBe('https://x.test/v1/models');
    expect(endpoint('https://x.test/v1', '/models')).toBe('https://x.test/v1/models');
  });
});
