import { describe, expect, it, spyOn } from 'bun:test';
import { claudeConnectors, codexConnectors, ConnectorMonitor, featuredConnector } from './connectors.js';
import type { AgentConnector, ConnectorInventory } from '@studio/events';

describe('connector inventory', () => {
  function captureTimers() {
    const scheduled: { delay: number | undefined; run: () => void }[] = [];
    const timer = { unref: () => undefined } as unknown as ReturnType<typeof setTimeout>;
    const schedule = spyOn(globalThis, 'setTimeout').mockImplementation(((callback: () => void, delay?: number) => { scheduled.push({ delay, run: callback }); return timer; }) as typeof setTimeout);
    const cancel = spyOn(globalThis, 'clearTimeout').mockImplementation(() => {});
    return { scheduled, timer, cancel, restore: () => { schedule.mockRestore(); cancel.mockRestore(); } };
  }

  it('schedules no read of its own once a read succeeds, so nothing reconnects while the person does nothing', async () => {
    const timers = captureTimers();
    let reads = 0;
    const monitor = new ConnectorMonitor(async () => { reads += 1; return [{ id: 'design', name: 'design', state: 'connected' }]; }, () => {});
    try {
      await monitor.refresh();
      await monitor.revalidate();
      expect(reads).toBe(2);
      expect(timers.scheduled).toEqual([]);
    } finally {
      monitor.close();
      timers.restore();
    }
  });

  it('retries a failed read a bounded number of times, and a new ask starts the count again', async () => {
    const timers = captureTimers();
    let reads = 0;
    const published: ConnectorInventory[] = [];
    const monitor = new ConnectorMonitor(async () => { reads += 1; throw new Error('offline'); }, (inventory) => published.push(inventory), { retryDelaysMs: [10, 20] });
    try {
      await monitor.refresh();
      expect(published).toEqual([{ servers: [], unavailable: true }]);
      for (const expected of [10, 20]) {
        const retry = timers.scheduled.shift();
        expect(retry?.delay).toBe(expected);
        retry!.run();
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      expect(reads).toBe(3);
      expect(timers.scheduled).toEqual([]);
      await monitor.refresh();
      expect(reads).toBe(4);
      expect(timers.scheduled.map((entry) => entry.delay)).toEqual([10]);
    } finally {
      monitor.close();
      timers.restore();
    }
  });

  const flush = async (): Promise<void> => { for (let i = 0; i < 6; i += 1) await new Promise<void>((resolve) => setImmediate(resolve)); };

  it('rechecks the whole inventory while a server is starting, stops once none is, and gives up at its limit', async () => {
    const timers = captureTimers();
    let starting = true;
    let reads = 0;
    const monitor = new ConnectorMonitor(async () => { reads += 1; return [{ id: 'design', name: 'design', state: starting ? 'starting' : 'connected' }]; }, () => {}, { startingRecheck: { everyMs: 7, limit: 2 }, retryDelaysMs: [11] });
    try {
      await monitor.refresh();
      expect(timers.scheduled.map((entry) => entry.delay)).toEqual([7]);
      timers.scheduled.shift()!.run();
      await flush();
      expect(timers.scheduled.map((entry) => entry.delay)).toEqual([7]);
      timers.scheduled.shift()!.run();
      await flush();
      expect(reads).toBe(3);
      expect(timers.scheduled).toEqual([]);
      starting = false;
      await monitor.refresh();
      expect(timers.scheduled).toEqual([]);
    } finally {
      monitor.close();
      timers.restore();
    }
  });

  it('rechecks a starting server by name, follows up a failed by-name read, and gives up at its limit', async () => {
    const timers = captureTimers();
    const asked: string[] = [];
    let answer: () => Promise<AgentConnector | undefined> = async () => ({ id: 'design', name: 'design', state: 'starting' });
    let fullReads = 0;
    const monitor = new ConnectorMonitor(async () => { fullReads += 1; return [{ id: 'design', name: 'design', state: 'starting' }, { id: 'search', name: 'search', state: 'connected' }]; }, () => {}, {
      readOne: (id) => { asked.push(id); return answer(); },
      startingRecheck: { everyMs: 7, limit: 3 },
      retryDelaysMs: [11],
    });
    try {
      await monitor.refresh();
      expect(timers.scheduled.map((entry) => entry.delay)).toEqual([7]);
      timers.scheduled.shift()!.run();
      await flush();
      answer = async () => { throw new Error('busy'); };
      timers.scheduled.shift()!.run();
      await flush();
      expect(timers.scheduled.map((entry) => entry.delay)).toEqual([7]);
      timers.scheduled.shift()!.run();
      await flush();
      expect(asked).toEqual(['design', 'design', 'design']);
      expect(timers.scheduled).toEqual([]);
      expect(fullReads).toBe(1);
    } finally {
      monitor.close();
      timers.restore();
    }
  });

  it('re-arms the whole-inventory recheck on a menu open once its limit is spent on a server still starting', async () => {
    const timers = captureTimers();
    let reads = 0;
    const monitor = new ConnectorMonitor(async () => { reads += 1; return [{ id: 'design', name: 'design', state: 'starting' }]; }, () => {}, { startingRecheck: { everyMs: 7, limit: 1 }, retryDelaysMs: [11] });
    try {
      await monitor.refresh();
      timers.scheduled.shift()!.run();
      await flush();
      expect(timers.scheduled).toEqual([]);
      await monitor.revalidate();
      expect(reads).toBe(3);
      expect(timers.scheduled.map((entry) => entry.delay)).toEqual([7]);
    } finally {
      monitor.close();
      timers.restore();
    }
  });

  it('re-arms a by-name recheck on a menu open once its limit is spent on a server still starting', async () => {
    const timers = captureTimers();
    const asked: string[] = [];
    const monitor = new ConnectorMonitor(async () => [{ id: 'design', name: 'design', state: 'starting' }], () => {}, {
      readOne: async (id) => { asked.push(id); return { id, name: id, state: 'starting' }; },
      startingRecheck: { everyMs: 7, limit: 1 },
      retryDelaysMs: [11],
    });
    try {
      await monitor.refresh();
      timers.scheduled.shift()!.run();
      await flush();
      expect(asked).toEqual(['design']);
      expect(timers.scheduled).toEqual([]);
      await monitor.revalidate();
      expect(timers.scheduled.map((entry) => entry.delay)).toEqual([7]);
      timers.scheduled.shift()!.run();
      await flush();
      expect(asked).toEqual(['design', 'design']);
    } finally {
      monitor.close();
      timers.restore();
    }
  });

  it('drops a by-name answer that lands after a newer one for the same server', async () => {
    const releases: ((server: AgentConnector) => void)[] = [];
    const published: ConnectorInventory[] = [];
    const monitor = new ConnectorMonitor(async () => [{ id: 'design', name: 'design', state: 'starting' }], (inventory) => published.push(inventory), {
      readOne: () => new Promise((resolve) => { releases.push(resolve); }),
    });
    await monitor.refresh();
    const older = monitor.refreshServer('design');
    const newer = monitor.refreshServer('design');
    await flush();
    releases[1]!({ id: 'design', name: 'design', state: 'connected' });
    await newer;
    releases[0]!({ id: 'design', name: 'design', state: 'starting' });
    await older;
    expect(published.at(-1)?.servers).toEqual([{ id: 'design', name: 'design', state: 'connected' }]);
    monitor.close();
  });

  it('keeps what a finished sign-in settled when a full read that began before it lands, and when another row changes', async () => {
    let release: ((servers: AgentConnector[]) => void) | undefined;
    const published: ConnectorInventory[] = [];
    let first = true;
    const monitor = new ConnectorMonitor(
      () => first ? (first = false, Promise.resolve([{ id: 'design', name: 'design', state: 'needs-sign-in' }, { id: 'search', name: 'search', state: 'starting' }] as AgentConnector[])) : new Promise((resolve) => { release = resolve; }),
      (inventory) => published.push(inventory),
      { readOne: async (id) => ({ id, name: id, state: 'connected' }) },
    );
    await monitor.refresh();
    const stale = monitor.refresh();
    monitor.settle({ id: 'design', name: 'design', state: 'connected' });
    release!([{ id: 'design', name: 'design', state: 'needs-sign-in' }, { id: 'search', name: 'search', state: 'starting' }]);
    await stale;
    await monitor.refreshServer('search');
    expect(published.at(-1)?.servers).toEqual([{ id: 'design', name: 'design', state: 'connected' }, { id: 'search', name: 'search', state: 'connected' }]);
    monitor.close();
  });

  it('a scheduled read that fires after close reads nothing and publishes nothing', async () => {
    const timers = captureTimers();
    let reads = 0;
    const published: ConnectorInventory[] = [];
    const monitor = new ConnectorMonitor(async () => { reads += 1; throw new Error('offline'); }, (inventory) => published.push(inventory));
    try {
      await monitor.refresh();
      monitor.close();
      expect(timers.cancel).toHaveBeenCalledWith(timers.timer);
      timers.scheduled.shift()?.run();
      await monitor.refresh();
      expect(reads).toBe(1);
      expect(published).toHaveLength(1);
    } finally {
      monitor.close();
      timers.restore();
    }
  });

  it('updates one server after the full read in flight, and leaves the rest as they were', async () => {
    let release: ((servers: AgentConnector[]) => void) | undefined;
    const published: ConnectorInventory[] = [];
    const asked: string[] = [];
    const monitor = new ConnectorMonitor(
      () => new Promise((resolve) => { release = resolve; }),
      (inventory) => published.push(inventory),
      { readOne: async (id) => { asked.push(id); return { id, name: id, state: 'connected' }; } },
    );
    const full = monitor.refresh();
    const one = monitor.refreshServer('design');
    expect(asked).toEqual([]);
    release!([{ id: 'design', name: 'design', state: 'starting' }, { id: 'search', name: 'search', state: 'needs-sign-in' }]);
    await full;
    await one;
    expect(asked).toEqual(['design']);
    expect(published.at(-1)?.servers).toEqual([{ id: 'design', name: 'design', state: 'connected' }, { id: 'search', name: 'search', state: 'needs-sign-in' }]);
    monitor.close();
    await monitor.refreshServer('search');
    expect(asked).toEqual(['design']);
  });
  it('maps all Claude states and excludes the SDK host, not user server names', () => {
    expect(claudeConnectors([
      { name: 'studio', source: 'sdk', status: 'connected' },
      { name: 'studio', source: 'user', status: 'connected' },
      { name: 'design', status: 'pending', config: { url: 'http://localhost:3845/mcp' } },
      { name: 'reference', status: 'needs-auth', config: { url: 'https://api.mobbin.com/mcp' } },
      { name: 'broken', status: 'failed', error: 'Connection refused\ninternal trace' },
      { name: 'paused', status: 'disabled' },
    ])).toEqual([
      { id: 'studio', name: 'studio', state: 'connected' },
      { id: 'design', name: 'design', state: 'starting', featured: 'figma' },
      { id: 'reference', name: 'reference', state: 'needs-sign-in', featured: 'mobbin' },
      { id: 'broken', name: 'broken', state: 'failed', error: 'Connection refused' },
      { id: 'paused', name: 'paused', state: 'off' },
    ]);
  });

  it('reads sign-in before startup errors and never returns Codex errors', () => {
    const result = codexConnectors([
      { name: 'design', authStatus: 'notLoggedIn', runtimeStatus: 'failed', toolsError: 'secret error', httpOrigin: 'https://mcp.figma.com' },
      { name: 'empty-tools', authStatus: 'unsupported', runtimeStatus: 'connected' },
      { name: 'boot', authStatus: 'unknown', runtimeStatus: 'starting' },
      { name: 'off', authStatus: 'notLoggedIn', runtimeStatus: 'disabled' },
      { name: 'broken', authStatus: 'oAuth', toolsError: 'private stack trace' },
      { name: 'pencil', authStatus: 'unknown', pluginId: 'openai-bundled' },
      { name: 'codex_apps', authStatus: 'unknown' },
      { name: 'codex_app', authStatus: 'unknown' },
      { name: 'cua_repl', authStatus: 'unknown' },
      { name: 'node_repl', authStatus: 'unknown' },
      { name: 'computer-use', authStatus: 'unsupported' },
    ]);
    expect(result.map((server) => server.state)).toEqual(['needs-sign-in', 'connected', 'starting', 'off', 'failed', 'starting']);
    expect(result[0]?.featured).toBe('figma');
    expect(JSON.stringify(result)).not.toContain('secret');
    expect(JSON.stringify(result)).not.toContain('private');
    expect(result.some((server) => ['pencil', 'codex_apps', 'codex_app', 'cua_repl', 'node_repl'].includes(server.name))).toBe(false);
  });

  it('leaves Onlook’s own server out of the Codex connectors, whatever state it reads', () => {
    expect(codexConnectors([
      { name: 'onlook', authStatus: 'unsupported', runtimeStatus: 'disabled', httpOrigin: 'http://127.0.0.1:9' },
      { name: 'onlook', authStatus: 'oAuth', runtimeStatus: null, httpOrigin: 'http://127.0.0.1:52000' },
      { name: 'notion', authStatus: 'oAuth', runtimeStatus: 'connected' },
    ]).map((server) => server.name)).toEqual(['notion']);
  });

  it('does not claim an unavailable or changed Codex runtime is connected', () => {
    expect(codexConnectors([
      { name: 'changed', authStatus: 'oAuth', runtimeStatus: null },
      { name: 'unknown', authStatus: 'unsupported' },
      { name: 'future', authStatus: 'bearerToken', runtimeStatus: 'new-state' },
    ]).map((server) => server.state)).toEqual(['starting', 'starting', 'starting']);
  });

  it('recognizes remote, desktop and claude.ai aliases without trusting lookalike hosts', () => {
    expect(featuredConnector('https://mcp.figma.com/mcp', 'renamed')).toBe('figma');
    expect(featuredConnector('http://127.0.0.1:3845/sse', 'desktop')).toBe('figma');
    expect(featuredConnector(undefined, 'claude.ai Figma')).toBe('figma');
    expect(featuredConnector('https://mcp.figma.com.attacker.test/mcp', 'renamed')).toBeUndefined();
    expect(featuredConnector('http://localhost:9999/mcp', 'other')).toBeUndefined();
  });

  it('coalesces concurrent reads, emits changes only, and never publishes after close', async () => {
    let reads = 0;
    let release: ((servers: AgentConnector[]) => void) | undefined;
    const published: ConnectorInventory[] = [];
    const monitor = new ConnectorMonitor(() => { reads += 1; return new Promise((resolve) => { release = resolve; }); }, (inventory) => published.push(inventory));
    const first = monitor.refresh();
    expect(monitor.refresh()).toBe(first);
    expect(reads).toBe(1);
    release?.([]);
    await first;
    expect(published).toEqual([{ servers: [] }]);
    const unchanged = monitor.refresh();
    release?.([]);
    await unchanged;
    expect(published).toHaveLength(1);
    const pending = monitor.refresh();
    monitor.close();
    release?.([{ id: 'late', name: 'late', state: 'connected' }]);
    await pending;
    await monitor.refresh();
    expect(reads).toBe(3);
    expect(published).toHaveLength(1);
  });

  it('revalidation reads again rather than riding a poll that began before it', async () => {
    let reads = 0;
    const releases: ((servers: AgentConnector[]) => void)[] = [];
    const published: ConnectorInventory[] = [];
    const monitor = new ConnectorMonitor(() => { reads += 1; return new Promise((resolve) => { releases.push(resolve); }); }, (inventory) => published.push(inventory));
    const poll = monitor.refresh();
    expect(reads).toBe(1);
    const revalidated = monitor.revalidate();
    releases[0]!([]);
    await poll;
    expect(published).toEqual([{ servers: [] }]);
    expect(reads).toBe(2);
    releases[1]!([{ id: 'claude.ai Mobbin', name: 'claude.ai Mobbin', state: 'connected' }]);
    await revalidated;
    expect(published.at(-1)?.servers.map((server) => server.id)).toEqual(['claude.ai Mobbin']);
    monitor.close();
    await monitor.revalidate();
    expect(reads).toBe(2);
  });

  it('distinguishes an unreadable inventory from no configured servers and recovers', async () => {
    let fail = true;
    const published: ConnectorInventory[] = [];
    const monitor = new ConnectorMonitor(async () => { if (fail) throw new Error('provider detail'); return []; }, (inventory) => published.push(inventory));
    await monitor.refresh();
    fail = false;
    await monitor.refresh();
    monitor.close();
    expect(published).toEqual([{ servers: [], unavailable: true }, { servers: [] }]);
  });
});
