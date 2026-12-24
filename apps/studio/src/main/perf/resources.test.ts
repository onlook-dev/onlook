import { describe, expect, it } from 'bun:test';
import { LOOP_READING_FIELDS, emptyLoopReading, type LoopReading } from '@studio/events';
import {
  classifyDescendants,
  classifyElectron,
  crashResources,
  parsePs,
  parsePsTime,
  ramBucket,
  summarizeResources,
  type Classified,
  type ElectronProcess,
} from './resources.js';
import { STARTER_SERVICE_PREFIX } from '../starter/runner.js';

const MAIN = 100;

const PS = `
  100     1  200000   1:02.50 /Applications/Onlook.app/Contents/MacOS/Onlook
  101   100   90000   0:10.00 /Applications/Onlook.app/Contents/Frameworks/Onlook Helper (Renderer).app/Contents/MacOS/Onlook Helper (Renderer)
  102   100   40960   0:03.00 /Applications/Onlook.app/Contents/Frameworks/Onlook Helper.app/Contents/MacOS/Onlook Helper
  110   100   51200   0:30.00 /Users/someone/app/node_modules/@anthropic-ai/claude-agent-sdk-darwin-arm64/claude
  111   110   10240   0:01.00 /usr/local/bin/node
  120   100   20480   0:02.00 /Users/someone/.codex/bin/codex
  130   100    4096   0:00.50 /bin/zsh
  131   130    8192 1-00:00:01 /usr/bin/vim
  140   102   30720   0:05.00 /bin/sh
  141   140  102400   0:40.00 /usr/local/bin/bun
  150   100    2048   0:00.10 /usr/bin/git
  900     1    9999   0:01.00 /usr/bin/unrelated
`;

describe('reading ps', () => {
  it('parses each column and keeps only the executable’s basename', () => {
    const rows = parsePs(PS);
    expect(rows).toHaveLength(12);
    expect(rows.find((row) => row.pid === 110)).toEqual({ pid: 110, ppid: 100, residentKb: 51200, cpuSeconds: 30, exe: 'claude' });
    expect(rows[1]?.exe).toBe('Onlook Helper (Renderer)');
  });

  it('skips a line it cannot read rather than throwing, since the reading does not catch', () => {
    expect(parsePs('')).toEqual([]);
    expect(parsePs('not a process line\n\n  \n110 100 51200 0:30.00 /usr/bin/claude')).toEqual([
      { pid: 110, ppid: 100, residentKb: 51200, cpuSeconds: 30, exe: 'claude' },
    ]);
  });

  it('reads days, hours and minutes in the CPU time', () => {
    expect(parsePsTime('0:01.50')).toBe(1.5);
    expect(parsePsTime('1:02:03')).toBe(3723);
    expect(parsePsTime('1-00:00:01')).toBe(86_401);
  });
});

describe('labelling main’s descendants', () => {
  it('uses known view ownership even when the platform reports a renderer type alias', () => {
    expect(classifyElectron([{ pid: 201, type: 'Renderer', residentKb: 51200, cpuSeconds: 1 }], [{ pid: 201, kind: 'frame' }])[0]?.processClass).toBe('frame');
  });
  it('labels each by the nearest ancestor that says what it is, and skips Electron’s own and strangers', () => {
    const labelled = classifyDescendants(parsePs(PS), MAIN, new Set([101, 102]), new Set([102]));
    expect(Object.fromEntries(labelled.map((row) => [row.pid, row.processClass]))).toEqual({
      110: 'claude_cli',
      111: 'claude_cli',
      120: 'codex',
      130: 'terminal',
      131: 'terminal',
      140: 'dev_server',
      141: 'dev_server',
      150: 'other',
    });
  });

  it('labels Electron’s processes by type, the views by what they show, and the starter as the dev server', () => {
    const classes = classifyElectron(
      [
        { pid: 100, type: 'Browser', residentKb: 1, cpuSeconds: 1 },
        { pid: 101, type: 'Tab', residentKb: 1, cpuSeconds: 1 },
        { pid: 103, type: 'Tab', residentKb: 1, cpuSeconds: 1 },
        { pid: 104, type: 'Tab', residentKb: 1, cpuSeconds: 1 },
        { pid: 105, type: 'GPU', residentKb: 1, cpuSeconds: 1 },
        { pid: 102, type: 'Utility', serviceName: 'studio-starter:abc', residentKb: 1, cpuSeconds: 1 },
        { pid: 106, type: 'Utility', serviceName: 'network.mojom.NetworkService', residentKb: 1, cpuSeconds: 1 },
      ],
      [
        { pid: 101, kind: 'band' },
        { pid: 103, kind: 'tab' },
        { pid: 104, kind: 'frame', hostPid: 103 },
      ],
    ).map((process) => process.processClass);
    expect(classes).toEqual(['browser', 'band', 'tab', 'frame', 'gpu', 'dev_server', 'utility']);
  });
});

describe('the resource summary', () => {
  const context = {
    windowMs: 10_000,
    openTabs: 2,
    webviews: 2,
    uptimeMin: 12.4,
    onBattery: false,
    thermalState: 'nominal' as const,
    displayHz: 120,
    ramBucket: 'lte_16' as const,
    instrumentMs: 1.2,
    processList: 'read' as const,
    hiddenMs: 0,
    unfocusedMs: 0,
    focusedMs: 10_000,
    agentBusyMs: 0,
    loop: emptyLoopReading(),
  };

  it('reports the classes only a process list names as absent, not as zero, where none is read', () => {
    const processes: Classified[] = [
      { pid: 1, processClass: 'browser', residentKb: 100 * 1024, cpuSeconds: 1 },
      { pid: 2, processClass: 'frame', residentKb: 25 * 1024, cpuSeconds: 0 },
    ];
    const summary = summarizeResources(processes, [], new Map(), { ...context, processList: 'unavailable' });
    expect(summary).toMatchObject({
      browser_mb: 100, frame_mb: 25, frame_count: 1, total_mb: 125,
      claude_cli_mb: null, claude_cli_count: null, claude_cli_cpu_pct: null,
      codex_mb: null, terminal_mb: null, other_mb: 0, dev_server_mb: 0,
    });
    expect(summarizeResources(processes, [], new Map(), context)).toMatchObject({ claude_cli_mb: 0, codex_mb: 0, terminal_mb: 0 });
  });

  it('averages CPU over the window from cumulative time, counting a newborn process from zero', () => {
    const processes: Classified[] = [
      { pid: 1, processClass: 'gpu', residentKb: 2048, cpuSeconds: 15 },
      { pid: 2, processClass: 'claude_cli', residentKb: 1024, cpuSeconds: 2 },
    ];
    const summary = summarizeResources(processes, [], new Map([[1, 10]]), context);
    expect(summary).toMatchObject({ gpu_cpu_pct: 50, gpu_mb: 2, claude_cli_cpu_pct: 20, claude_cli_count: 1, total_cpu_pct: 70, total_mb: 3 });
  });

  it('costs a tab as its own process plus its frames’ processes, each counted once', () => {
    const processes: Classified[] = [
      { pid: 10, processClass: 'tab', residentKb: 100 * 1024, cpuSeconds: 0 },
      { pid: 11, processClass: 'frame', residentKb: 50 * 1024, cpuSeconds: 0 },
      { pid: 20, processClass: 'tab', residentKb: 40 * 1024, cpuSeconds: 0 },
    ];
    const views = [
      { pid: 10, kind: 'tab' as const },
      { pid: 11, kind: 'frame' as const, hostPid: 10 },
      { pid: 11, kind: 'frame' as const, hostPid: 10 },
      { pid: 20, kind: 'tab' as const },
    ];
    expect(summarizeResources(processes, views, new Map(), context)).toMatchObject({ tab_mb_max: 150, tab_mb_median: 40 });
  });

  it('carries every main-loop figure its context holds, unchanged', () => {
    const loop = Object.fromEntries(LOOP_READING_FIELDS.map((field, index) => [field, (index + 1) * 7])) as LoopReading;
    const summary = summarizeResources([{ pid: 1, processClass: 'browser', residentKb: 1024, cpuSeconds: 0 }], [], new Map(), { ...context, loop });
    for (const field of LOOP_READING_FIELDS) expect(summary[field]).toBe(loop[field]);
  });

  it('carries each presence and agent duration as the whole milliseconds it was given', () => {
    const summary = summarizeResources([], [], new Map(), {
      ...context, windowMs: 10_000, hiddenMs: 6_000.4, unfocusedMs: 2_500.6, focusedMs: 1_499, agentBusyMs: 7_000,
    });
    expect(summary).toMatchObject({ window_ms: 10_000, hidden_ms: 6_000, unfocused_ms: 2_501, focused_ms: 1_499, agent_busy_ms: 7_000 });
  });

  it('reports a window nobody watched as wholly hidden, with no frontmost or agent time', () => {
    const summary = summarizeResources([], [], new Map(), {
      ...context, windowMs: 300_000, hiddenMs: 300_000, unfocusedMs: 0, focusedMs: 0, agentBusyMs: 0,
    });
    expect(summary).toMatchObject({ hidden_ms: 300_000, unfocused_ms: 0, focused_ms: 0, agent_busy_ms: 0 });
  });

  it('reports a launch that has shown no window as zero in all three presence figures against a real window', () => {
    const summary = summarizeResources([], [], new Map(), {
      ...context, windowMs: 300_000, hiddenMs: 0, unfocusedMs: 0, focusedMs: 0, agentBusyMs: 0,
    });
    expect(summary).toMatchObject({ window_ms: 300_000, hidden_ms: 0, unfocused_ms: 0, focused_ms: 0 });
  });

  it('clamps a duration into its own window, so rounding cannot put one past the window it covers', () => {
    const summary = summarizeResources([], [], new Map(), {
      ...context, windowMs: 1_000, hiddenMs: 1_000.6, unfocusedMs: -0.4, focusedMs: 999.5, agentBusyMs: 0,
    });
    expect(summary).toMatchObject({ window_ms: 1_000, hidden_ms: 1_000, unfocused_ms: 0, focused_ms: 1_000 });
  });

  it('truncates a figure that exceeds its own window rather than publishing a longer one', () => {
    const summary = summarizeResources([], [], new Map(), {
      ...context, windowMs: 1_000, hiddenMs: 0, unfocusedMs: 0, focusedMs: 4_000, agentBusyMs: -5,
    });
    expect(summary).toMatchObject({ window_ms: 1_000, focused_ms: 1_000, agent_busy_ms: 0 });
  });

  it('buckets the machine’s memory', () => {
    expect(ramBucket(16 * 1024 ** 3)).toBe('lte_16');
    expect(ramBucket(18 * 1024 ** 3)).toBe('lte_32');
    expect(ramBucket(128 * 1024 ** 3)).toBe('gt_64');
  });
});

describe('what a crash path can read', () => {
  const electron = (overrides: Partial<ElectronProcess> & Pick<ElectronProcess, 'type' | 'residentKb'>): ElectronProcess =>
    ({ pid: 1, cpuSeconds: 0, ...overrides });

  it('sums Onlook’s own processes and names the main process separately', () => {
    expect(crashResources([
      electron({ pid: 1, type: 'Browser', residentKb: 300 * 1024 }),
      electron({ pid: 2, type: 'GPU', residentKb: 100 * 1024 }),
      electron({ pid: 3, type: 'Tab', residentKb: 200 * 1024 }),
      electron({ pid: 4, type: 'Utility', residentKb: 50 * 1024, serviceName: 'network.mojom.NetworkService' }),
    ], 123.6)).toEqual({ app_mb: 650, main_mb: 300, uptime_seconds: 124 });
  });

  it('leaves out the user’s dev server and the processes no class of ours covers', () => {
    expect(crashResources([
      electron({ pid: 1, type: 'Browser', residentKb: 100 * 1024 }),
      electron({ pid: 2, type: 'Utility', residentKb: 900 * 1024, serviceName: `${STARTER_SERVICE_PREFIX}dev` }),
      electron({ pid: 3, type: 'Zygote', residentKb: 400 * 1024 }),
    ], 60)).toEqual({ app_mb: 100, main_mb: 100, uptime_seconds: 60 });
  });

  it('reports no memory at all rather than zero where no process reported any', () => {
    const read = crashResources([electron({ pid: 1, type: 'Browser', residentKb: 0 }), electron({ pid: 2, type: 'Tab', residentKb: 0 })], 42);
    expect(read).toEqual({ uptime_seconds: 42 });
    expect(crashResources([], 0)).toEqual({ uptime_seconds: 0 });
  });

  it('counts a renderer no view list names, which classifying without views would drop', () => {
    const processes = [
      electron({ pid: 1, type: 'Browser', residentKb: 100 * 1024 }),
      electron({ pid: 9, type: 'Tab', residentKb: 70 * 1024 }),
    ];
    expect(crashResources(processes, 0).app_mb).toBe(170);
    expect(classifyElectron(processes, []).map((entry) => entry.processClass)).toEqual(['browser', 'other']);
  });
});
