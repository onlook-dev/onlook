import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';

interface Opened {
  abort: AbortController;
}

const opened: Opened[] = [];

// Stubbed, so a cancelled probe is observed without a child: the real `query` spawns the bundled CLI.
mock.module('@anthropic-ai/claude-agent-sdk', () => ({
  query: ({ options }: { options: { abortController: AbortController } }) => {
    opened.push({ abort: options.abortController });
    const stopped = new Promise<void>((resolve) => {
      options.abortController.signal.addEventListener('abort', () => resolve(), { once: true });
    });
    return {
      [Symbol.asyncIterator]: () => ({
        next: async (): Promise<IteratorResult<never, undefined>> => {
          await stopped;
          return { done: true, value: undefined };
        },
      }),
    };
  },
}));

const { probeConnection } = await import('./connection.js');

const { resetClaudeConfigPlaceForTests } = await import('../claude/config-dir.js');

const saved = new Map<string, string | undefined>();
const keys = ['HOME', 'USERPROFILE', 'STUDIO_STATE_ROOT', 'STUDIO_AGENT_PROBE', 'CLAUDE_CONFIG_DIR'] as const;

beforeEach(() => {
  for (const key of keys) saved.set(key, process.env[key]);
  for (const key of keys) delete process.env[key];
  // The child environment resolves a configuration directory, which reads the home directory it is given.
  const root = mkdtempSync(join(tmpdir(), 'studio-connection-cancel-'));
  process.env['HOME'] = join(root, 'home');
  process.env['USERPROFILE'] = process.env['HOME'];
  process.env['STUDIO_STATE_ROOT'] = join(root, 'onlook');
  mkdirSync(process.env['HOME']);
  resetClaudeConfigPlaceForTests();
  opened.length = 0;
});

afterEach(() => {
  for (const key of keys) {
    const value = saved.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

test('a probe cancelled before it starts opens no agent at all', async () => {
  const quit = new AbortController();
  quit.abort();

  expect(await probeConnection(60_000, quit.signal)).toEqual({ status: 'unknown' });
  expect(opened).toHaveLength(0);
});

test('a probe cancelled while its environment is being captured opens no agent', async () => {
  const quit = new AbortController();
  const probing = probeConnection(60_000, quit.signal);
  quit.abort();

  expect(await probing).toEqual({ status: 'unknown' });
  expect(opened).toHaveLength(0);
});

test('a cancel mid-probe answers unknown, stops the agent and leaves no listener behind', async () => {
  const quit = new AbortController();
  const probing = probeConnection(60_000, quit.signal);
  // Opened before the cancel, or the cancel would be the one the test above covers.
  while (opened.length === 0) await new Promise((resolve) => setImmediate(resolve));

  quit.abort();

  expect(await probing).toEqual({ status: 'unknown' });
  expect(opened).toHaveLength(1);
  expect(opened[0]?.abort.signal.aborted).toBe(true);
  // A second cancel on the same signal is a no-op, so nothing the probe left behind can answer twice.
  quit.abort();
  expect(await probeConnection(60_000, quit.signal)).toEqual({ status: 'unknown' });
});

test('a probe given no cancel still answers from its own grace period', async () => {
  expect(await probeConnection(5)).toEqual({ status: 'ok' });
  expect(opened).toHaveLength(1);
  expect(opened[0]?.abort.signal.aborted).toBe(true);
});

test('a probe that answers on its own takes back the cancel it registered', async () => {
  const quit = new AbortController();
  const added: unknown[] = [];
  const removed: unknown[] = [];
  const add = spyOn(quit.signal, 'addEventListener').mockImplementation((...args) => {
    added.push(args[1]);
  });
  const remove = spyOn(quit.signal, 'removeEventListener').mockImplementation((...args) => {
    removed.push(args[1]);
  });
  try {
    expect(await probeConnection(5, quit.signal)).toEqual({ status: 'ok' });
    expect(added).toHaveLength(1);
    expect(removed).toEqual(added);
  } finally {
    add.mockRestore();
    remove.mockRestore();
  }
});
