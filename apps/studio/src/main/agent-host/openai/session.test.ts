import { describe, expect, it } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { StudioEvent } from '@studio/events';
import { OpenAiSession } from './session.js';

function sse(...chunks: readonly unknown[]): Response {
  const lines = [...chunks.map((chunk) => `data: ${JSON.stringify(chunk)}`), 'data: [DONE]'];
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const encoder = new TextEncoder();
      for (const line of lines) controller.enqueue(encoder.encode(`${line}\n\n`));
      controller.close();
    },
  });
  return new Response(body, { status: 200 });
}

async function waitFor(check: () => boolean, label: string): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`timed out waiting for ${label}`);
}

type FetchLike = (...args: Parameters<typeof fetch>) => Promise<Response>;

function makeSession(fetchImpl: FetchLike, apiKey: () => string | undefined = () => 'sk-test'): { session: OpenAiSession; events: StudioEvent[] } {
  const events: StudioEvent[] = [];
  const session = new OpenAiSession({
    cwd: mkdtempSync(join(tmpdir(), 'onlook-openai-')),
    baseUrl: 'https://provider.test/v1',
    model: 'model-a',
    apiKey,
    fetchImpl: fetchImpl as unknown as typeof fetch,
    onEvent: (event) => events.push(event),
    onState: () => undefined,
    onConnection: () => undefined,
  });
  return { session, events };
}

describe('OpenAiSession, without a stored key', () => {
  it('refuses to send and says the provider is not connected', () => {
    const { session, events } = makeSession(async () => sse(), () => undefined);
    expect(session.prompt('hello')).toBe(false);
    expect(events.some((event) => event.type === 'session.error' && event.code === 'unauthenticated')).toBe(true);
  });
});

describe('OpenAiSession provider settings', () => {
  it('accepts a turn after Settings saves an endpoint the chat opened without', async () => {
    const events: StudioEvent[] = [];
    let config = { baseUrl: '', model: '', models: [] as string[] };
    let requested = '';
    const session = new OpenAiSession({
      cwd: mkdtempSync(join(tmpdir(), 'onlook-openai-')),
      provider: () => config,
      apiKey: () => 'sk-test',
      fetchImpl: (async (input: Parameters<typeof fetch>[0]) => {
        requested = String(input);
        return sse({ choices: [{ delta: { content: 'Hi.' }, finish_reason: 'stop' }] });
      }) as unknown as typeof fetch,
      onEvent: (event) => events.push(event),
      onState: () => undefined,
      onConnection: () => undefined,
    });

    expect(session.prompt('hello')).toBe(false);
    config = { baseUrl: 'https://provider.test/v1', model: 'model-a', models: ['model-a'] };
    expect(session.prompt('hello')).toBe(true);
    await waitFor(() => events.some((event) => event.type === 'text.end' && event.text === 'Hi.'), 'the answer');
    expect(requested).toBe('https://provider.test/v1/chat/completions');
  });
});

describe('OpenAiSession approvals', () => {
  it('park a write until the person decides, and a refusal reaches the model as the tool result', async () => {
    const bodies: { messages?: { role: string; content?: unknown }[] }[] = [];
    let calls = 0;
    const { session, events } = makeSession(async (_input, init) => {
      bodies.push(JSON.parse(String(init?.body)) as { messages?: { role: string; content?: unknown }[] });
      calls += 1;
      if (calls === 1) {
        return sse({
          choices: [{
            delta: {
              tool_calls: [{ index: 0, id: 'call_1', function: { name: 'Write', arguments: '{"path":"x.txt","content":"hi"}' } }],
            },
            finish_reason: 'tool_calls',
          }],
        });
      }
      return sse({ choices: [{ delta: { content: 'Okay.' }, finish_reason: 'stop' }] });
    });

    expect(session.prompt('write a file')).toBe(true);
    await waitFor(() => events.some((event) => event.type === 'permission.requested'), 'permission request');
    const request = events.find((event) => event.type === 'permission.requested');
    expect(request).toMatchObject({ toolName: 'Write' });
    const requestId = request !== undefined && request.type === 'permission.requested' ? request.requestId : '';

    expect(session.respond(requestId, 'reject_once')).toBe(true);
    await waitFor(() => events.some((event) => event.type === 'text.end' && event.text === 'Okay.'), 'the second answer');

    expect(events.find((event) => event.type === 'tool.end')).toMatchObject({ status: 'denied' });
    expect(events.find((event) => event.type === 'permission.resolved')).toMatchObject({ outcome: 'deny' });
    const toolResult = bodies[1]?.messages?.find((message) => message.role === 'tool');
    expect(String(toolResult?.content)).toContain('denied');
  });
});
