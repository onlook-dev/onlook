import { existsSync, mkdirSync, mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { verifyClaudeTurn, verifyScratchSettledForTests } from '../agent-host/claude-verify.js';
import { stateRoot } from '../state/root.js';
import { resetClaudeConfigPlaceForTests } from './config-dir.js';
import { pinClaudeConfigDir } from './env.js';

const ANSWER = 'OK';

interface Asked {
  method: string;
  pathname: string;
  authenticated: boolean;
}

interface StubProvider {
  baseUrl: string;
  asked: Asked[];
  stop: () => Promise<void>;
}

/**
 * An Anthropic-shaped endpoint on the loopback interface, so a turn is authenticated
 * and complete without a personal credential or a request leaving the machine.
 */
function startStubProvider(token: string): StubProvider {
  const asked: Asked[] = [];
  const frames = [
    { type: 'message_start', message: { id: 'msg_stub', type: 'message', role: 'assistant', model: 'stub-model', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 4, output_tokens: 0 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: ANSWER } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } },
    { type: 'message_stop' },
  ];
  const message = { id: 'msg_stub', type: 'message', role: 'assistant', model: 'stub-model', content: [{ type: 'text', text: ANSWER }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 4, output_tokens: 1 } };
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(request) {
      const { pathname } = new URL(request.url);
      asked.push({ method: request.method, pathname, authenticated: request.headers.get('authorization') === `Bearer ${token}` });
      if (!pathname.endsWith('/v1/messages')) return new Response('{}', { status: 404 });
      const body = await request.json() as { stream?: boolean };
      if (body.stream !== true) return Response.json(message);
      return new Response(frames.map((frame) => `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`).join(''), {
        headers: { 'content-type': 'text/event-stream' },
      });
    },
  });
  return {
    baseUrl: `http://127.0.0.1:${String(server.port)}`,
    asked,
    stop: () => server.stop(true),
  };
}

const keys = ['HOME', 'USERPROFILE', 'STUDIO_STATE_ROOT', 'STUDIO_AGENT_VERIFY', 'CLAUDE_CONFIG_DIR'] as const;
const saved = new Map<string, string | undefined>();
let home: string;

beforeEach(() => {
  for (const key of keys) saved.set(key, process.env[key]);
  const root = mkdtempSync(join(tmpdir(), 'studio-isolated-turn-'));
  home = join(root, 'home');
  mkdirSync(home);
  process.env['HOME'] = home;
  process.env['USERPROFILE'] = home;
  process.env['STUDIO_STATE_ROOT'] = join(root, 'onlook');
  delete process.env['STUDIO_AGENT_VERIFY'];
  delete process.env['CLAUDE_CONFIG_DIR'];
  resetClaudeConfigPlaceForTests();
});

afterEach(async () => {
  await verifyScratchSettledForTests();
  resetClaudeConfigPlaceForTests();
  for (const key of keys) {
    const value = saved.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

test('a signed-in Claude turn completes against the account it was given and leaves the home directory empty', async () => {
  const token = 'isolated-turn-token';
  const provider = startStubProvider(token);
  try {
    const env = pinClaudeConfigDir({
      HOME: home,
      USERPROFILE: home,
      PATH: process.env['PATH'] ?? '',
      ANTHROPIC_BASE_URL: provider.baseUrl,
      ANTHROPIC_AUTH_TOKEN: token,
    }, {});
    const configDir = join(stateRoot(), 'claude');
    expect(env['CLAUDE_CONFIG_DIR']).toBe(configDir);

    const verdict = await verifyClaudeTurn({ env, budgetMs: 60_000 });

    expect(verdict).toEqual({ outcome: 'ok' });
    expect(provider.asked.filter(({ pathname }) => pathname.endsWith('/v1/messages'))).toEqual([
      { method: 'POST', pathname: '/v1/messages', authenticated: true },
    ]);
    expect(existsSync(configDir)).toBe(true);
    expect(readdirSync(home)).toEqual([]);
  } finally {
    await provider.stop();
  }
}, 90_000);
