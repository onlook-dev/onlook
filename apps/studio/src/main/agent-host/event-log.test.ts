import { foldSessionState, type StudioEvent } from '@studio/events';
import { afterEach, describe, expect, it, jest } from 'bun:test';
import { APPSERVER_PRESENTATION } from './appserver/presentation.js';
import { EventLog } from './event-log.js';
import { resetWrittenPathsSinkForTests, setWrittenPathsSink } from './written-paths.js';
import { CREATE_PROJECT_TAB_TOOL, CREATE_PROJECT_TAB_TOOL_NAME, SET_FRAME_URL_TOOL, SET_FRAME_URL_TOOL_NAME, STUDIO_MCP_SERVER } from './tool-names.js';

const CWD = '/tmp/studio-workspace';

it('counts and notifies all successful deletions, including a partially failed call', () => {
  const notices: (readonly string[])[] = [];
  setWrittenPathsSink((_cwd, paths) => notices.push(paths));
  try {
    const log = new EventLog({ sessionId: 'delete-batch', cwd: CWD, emit: () => {} });
    log.beginTurn();
    log.ensureToolStart('first', 'mcp__studio__delete_project_file', { paths: ['src/a.ts', 'src/b.ts'] }, 'in_progress', { source: 'hook' });
    log.endTool('first', 'completed');
    expect(log.turnFilesChanged).toBe(2);
    log.ensureToolStart('partial', 'mcp__studio__delete_project_file', { paths: ['src/c.ts', 'src/d.ts', 'src/e.ts'] }, 'in_progress', { source: 'hook' });
    log.endTool('partial', 'failed', { result: JSON.stringify({ ok: false, deleted: ['src/c.ts', 'src/e.ts'], notDeleted: [{ path: 'src/d.ts', reason: 'Permission denied.' }] }) });
    expect(log.turnFilesChanged).toBe(4);
    expect(log.turnTally()?.filesChanged).toBe(4);
    expect(notices).toEqual([['src/a.ts', 'src/b.ts'], ['src/c.ts', 'src/e.ts']]);
  } finally {
    resetWrittenPathsSinkForTests();
  }
});

it('notifies the deletion paths when Codex announces the wire item before the host tool', () => {
  const notices: (readonly string[])[] = [];
  setWrittenPathsSink((_cwd, paths) => notices.push(paths));
  try {
    const log = new EventLog({ sessionId: 'codex-delete', cwd: CWD, emit: () => {}, presentation: APPSERVER_PRESENTATION });
    log.beginTurn();
    const paths = ['src/a.ts', 'src/b.ts'];
    log.ensureToolStart('delete', 'dynamicToolCall', { tool: 'delete_project_file', arguments: { paths } }, 'in_progress', { source: 'stream' });
    log.ensureToolStart('delete', 'delete_project_file', { paths }, 'in_progress', { source: 'stream' });
    log.endTool('delete', 'completed', { result: JSON.stringify({ ok: true, deleted: paths, notDeleted: [] }) });
    expect(notices).toEqual([paths]);
    expect(log.turnFilesChanged).toBe(2);
  } finally {
    resetWrittenPathsSinkForTests();
  }
});

afterEach(() => jest.useRealTimers());

/** Drives the publication window by hand: a real timer here would hold chunks for wall-clock milliseconds. */
function framed(sessionId: string) {
  const timers = new Map<number, () => void>();
  let next = 0;
  let waited = 0;
  const emitted: StudioEvent[] = [];
  const log = new EventLog({
    sessionId, cwd: CWD, emit: event => emitted.push(event),
    clock: {
      delay: (run, ms) => { waited = ms; const id = ++next; timers.set(id, run); return id as unknown as ReturnType<typeof setTimeout>; },
      clear: (id) => { timers.delete(id as unknown as number); },
    },
  });
  return {
    log, emitted,
    armed: () => timers.size,
    waited: () => waited,
    frame() { for (const run of [...timers.values()]) run(); },
    chunks: () => emitted.filter(event => event.type === 'text.delta' || event.type === 'thinking.delta'),
    seqs: () => emitted.map(event => event.seq),
    dense: () => Array.from({ length: emitted.length }, (_, index) => index + 1),
  };
}

it('merges a block\'s chunks behind one display frame and releases completed deltas', () => {
  const test = framed('stream');
  test.log.push({ type: 'text.start', blockId: 'b1' });
  for (let index = 0; index < 1_000; index += 1) test.log.push({ type: 'text.delta', blockId: 'b1', delta: 'word ' });
  // The block's first chunk published; the other 999 merged into the one row the window holds.
  expect(test.chunks()).toHaveLength(1);
  // A window the renderer already waits out anyway: it applies its events once per display frame.
  expect(test.waited()).toBe(17);
  test.frame();
  expect(test.chunks()).toHaveLength(2);
  test.log.push({ type: 'text.end', blockId: 'b1', text: 'word '.repeat(1_000) });
  expect(test.log.events.filter(event => event.type === 'text.delta')).toHaveLength(0);
  expect(test.log.events.map(event => event.type)).toEqual(['text.start', 'text.end']);
  expect(foldSessionState(test.log.events).items).toEqual(foldSessionState(test.emitted).items);
});

it('publishes a block\'s first chunk in its own push and holds every later one', () => {
  const test = framed('visible');
  test.log.push({ type: 'text.start', blockId: 'b1' });
  test.log.push({ type: 'text.delta', blockId: 'b1', delta: 'Visible ' });
  // Visible the moment it arrives: no frame has elapsed, and the chunk is already the published text.
  expect(test.armed()).toBe(0);
  expect(foldSessionState(test.emitted).items).toMatchObject([{ kind: 'assistant-text', text: 'Visible ' }]);
  let text = 'Visible ';
  for (let index = 0; index < 200; index += 1) {
    const delta = `chunk${String(index)} `;
    test.log.push({ type: 'text.delta', blockId: 'b1', delta });
    text += delta;
  }
  expect(foldSessionState(test.emitted).items).toMatchObject([{ kind: 'assistant-text', text: 'Visible ' }]);
  test.frame();
  expect(foldSessionState(test.emitted).items).toMatchObject([{ kind: 'assistant-text', text }]);
  expect(test.seqs()).toEqual(test.dense());
});

it('releases a held chunk in front of the next event and leaves no gap in seq', () => {
  const test = framed('ordered');
  test.log.push({ type: 'text.start', blockId: 'b1' });
  test.log.push({ type: 'text.delta', blockId: 'b1', delta: 'first ' });
  test.log.push({ type: 'text.delta', blockId: 'b1', delta: 'held ' });
  expect(test.armed()).toBe(1);
  expect(test.emitted.map(event => event.type)).toEqual(['text.start', 'text.delta']);
  test.log.push({ type: 'session.error', message: 'stopped' });
  expect(test.emitted.map(event => event.type)).toEqual(['text.start', 'text.delta', 'text.delta', 'session.error']);
  expect(test.seqs()).toEqual(test.dense());
  // Nothing is left behind the window once the error released it.
  const published = test.emitted.length;
  test.frame();
  expect(test.emitted).toHaveLength(published);
});

it('merges two interleaved blocks per frame and publishes them in seq order', () => {
  const test = framed('interleaved');
  test.log.push({ type: 'thinking.start', blockId: 'b1' });
  test.log.push({ type: 'text.start', blockId: 'b2' });
  for (let index = 0; index < 50; index += 1) {
    test.log.push({ type: 'thinking.delta', blockId: 'b1', delta: 'why ' });
    test.log.push({ type: 'text.delta', blockId: 'b2', delta: 'what ' });
  }
  // Each block's first chunk published; the remaining 98 merged into one row per block.
  expect(test.chunks()).toHaveLength(2);
  test.frame();
  expect(test.chunks()).toHaveLength(4);
  expect(test.seqs()).toEqual(test.dense());
  test.log.push({ type: 'thinking.end', blockId: 'b1', text: '' });
  test.log.push({ type: 'text.end', blockId: 'b2', text: '' });
  expect(test.log.events.map(event => event.type)).toEqual(['thinking.start', 'text.start', 'thinking.end', 'text.end']);
  expect(test.log.events.find(event => event.type === 'thinking.end')).toMatchObject({ text: 'why '.repeat(50) });
  expect(foldSessionState(test.log.events).items).toEqual(foldSessionState(test.emitted).items);
});

it('publishes a block opening while another block is held behind it', () => {
  const test = framed('opening');
  test.log.push({ type: 'text.start', blockId: 'b1' });
  test.log.push({ type: 'text.delta', blockId: 'b1', delta: 'one ' });
  test.log.push({ type: 'text.delta', blockId: 'b1', delta: 'held ' });
  expect(test.armed()).toBe(1);
  expect(test.emitted.map(event => event.type)).toEqual(['text.start', 'text.delta']);
  test.log.push({ type: 'text.start', blockId: 'b2' });
  test.log.push({ type: 'text.delta', blockId: 'b2', delta: 'two ' });
  expect(test.seqs()).toEqual(test.dense());
  expect(test.emitted.map(event => event.type)).toEqual(['text.start', 'text.delta', 'text.delta', 'text.start', 'text.delta']);
});

it('publishes what the window holds when the session closes, and holds nothing after', () => {
  const test = framed('closing');
  test.log.push({ type: 'text.start', blockId: 'b1' });
  test.log.push({ type: 'text.delta', blockId: 'b1', delta: 'half ' });
  test.log.push({ type: 'text.delta', blockId: 'b1', delta: 'a tail' });
  expect(test.armed()).toBe(1);
  expect(test.chunks()).toHaveLength(1);
  test.log.close();
  expect(test.armed()).toBe(0);
  expect(test.chunks().map(event => event.delta).join('')).toBe('half a tail');
  test.log.push({ type: 'text.delta', blockId: 'b1', delta: ' and more' });
  // A window that will never open again would hold this one for good.
  expect(test.chunks().map(event => event.delta).join('')).toBe('half a tail and more');
  expect(test.armed()).toBe(0);
});

it('ends one block while another was behind the window, and keeps both texts whole', () => {
  const test = framed('ending-held');
  test.log.push({ type: 'text.start', blockId: 'b1' });
  test.log.push({ type: 'thinking.start', blockId: 'b2' });
  for (let index = 0; index < 10; index += 1) {
    test.log.push({ type: 'text.delta', blockId: 'b1', delta: 'one ' });
    test.log.push({ type: 'thinking.delta', blockId: 'b2', delta: 'two ' });
  }
  expect(test.armed()).toBe(1);
  // The end row's own push publishes both blocks before it compacts b1's rows out of the log.
  test.log.push({ type: 'text.end', blockId: 'b1', text: '' });
  test.log.push({ type: 'thinking.end', blockId: 'b2', text: '' });
  expect(test.log.events.find(event => event.type === 'text.end')).toMatchObject({ text: 'one '.repeat(10) });
  expect(test.log.events.find(event => event.type === 'thinking.end')).toMatchObject({ text: 'two '.repeat(10) });
  expect(test.seqs()).toEqual(test.dense());
  expect(foldSessionState(test.log.events).items).toEqual(foldSessionState(test.emitted).items);
});

it('publishes chunks behind the window when a thinking block\'s slot closes', () => {
  const test = framed('slot-close');
  const blockId = test.log.openBlock('0', 'thinking');
  test.log.push({ type: 'thinking.start', blockId });
  test.log.push({ type: 'thinking.delta', blockId, delta: 'one ' });
  test.log.push({ type: 'thinking.delta', blockId, delta: 'held ' });
  expect(test.armed()).toBe(1);
  test.log.closeBlock('0');
  expect(test.armed()).toBe(0);
  expect(test.chunks().map(event => event.delta).join('')).toBe('one held ');
  expect(test.seqs()).toEqual(test.dense());
});

it('publishes held chunks in front of a quota row, which the log keeps out of its rows', () => {
  const test = framed('quota');
  test.log.push({ type: 'text.start', blockId: 'b1' });
  test.log.push({ type: 'text.delta', blockId: 'b1', delta: 'one ' });
  test.log.push({ type: 'text.delta', blockId: 'b1', delta: 'held ' });
  expect(test.armed()).toBe(1);
  test.log.push({ type: 'usage.account', account: 'someone@example.test' }, { liveQuota: true });
  expect(test.emitted.map(event => event.type)).toEqual(['text.start', 'text.delta', 'text.delta', 'usage.account']);
  // The wire order and the order a resync replays have to agree: `since()` sorts the quota row back in by seq.
  expect(test.seqs()).toEqual(test.dense());
  expect(test.log.since().map(event => event.seq)).toEqual(test.dense());
});

it('keeps a reply whose block never opened', () => {
  const emitted: StudioEvent[] = [];
  const log = new EventLog({ sessionId: 'unopened', cwd: CWD, emit: event => emitted.push(event) });
  log.push({ type: 'text.delta', blockId: 'b1', delta: 'Done: I renamed the header.' });
  log.push({ type: 'text.end', blockId: 'b1', text: '' });
  expect(log.events.map(event => event.type)).toEqual(['text.start', 'text.end']);
  expect(foldSessionState(log.events).items).toMatchObject([{ kind: 'assistant-text', text: 'Done: I renamed the header.' }]);
  expect(foldSessionState(log.events).items).toEqual(foldSessionState(emitted).items);
});

it('folds a long block that outlives its neighbours without rereading the session', () => {
  const log = new EventLog({ sessionId: 'overlap', cwd: CWD, emit: () => {} });
  log.push({ type: 'thinking.start', blockId: 'long' });
  for (let index = 0; index < 20; index += 1) log.push({ type: 'thinking.delta', blockId: 'long', delta: 'why ' });
  for (let neighbour = 0; neighbour < 20; neighbour += 1) {
    const blockId = `short${String(neighbour)}`;
    log.push({ type: 'text.start', blockId });
    for (let index = 0; index < 20; index += 1) log.push({ type: 'text.delta', blockId, delta: 'what ' });
    log.push({ type: 'text.end', blockId, text: '' });
  }
  const blocks = Reflect.get(log, 'streamedBlocks') as Map<string, { firstDelta: number }>;
  expect(blocks.get('long')?.firstDelta).toBe(1);
  const chunks = log.events.filter(event => event.type === 'thinking.delta');
  expect(chunks.every(event => event.blockId === 'long')).toBe(true);
  expect(chunks.map(event => event.delta).join('')).toBe('why '.repeat(20));
  log.push({ type: 'thinking.end', blockId: 'long', text: '' });
  expect(log.events.filter(event => event.type === 'thinking.delta' || event.type === 'text.delta')).toHaveLength(0);
  expect(log.events.find(event => event.type === 'thinking.end')).toMatchObject({ text: 'why '.repeat(20) });
  expect(log.events.filter(event => event.type === 'text.end').map(event => event.text)).toEqual(Array.from({ length: 20 }, () => 'what '.repeat(20)));
});

it('settles a restored block the app stopped mid-reply', () => {
  const base = { sessionId: 'stopped', cwd: CWD, ts: 1 };
  const saved = [
    { type: 'text.start', blockId: 'b1' },
    { type: 'text.end', blockId: 'b1', text: 'Half a thought', untilTurnEnd: true },
  ].map((event, index) => ({ ...base, ...event, seq: index + 1, eventId: `e${String(index + 1)}` }) as StudioEvent);
  const log = new EventLog({ sessionId: 'restored', cwd: CWD, emit: () => {} });
  log.restore(saved);
  expect(foldSessionState(log.events).items).toMatchObject([{ kind: 'assistant-text', text: 'Half a thought', isStreaming: false }]);
});

it('restores a long streamed session with identical transcript content and no completed deltas', () => {
  const events: StudioEvent[] = [];
  const base = { sessionId: 'old', cwd: CWD, ts: 1 };
  for (let index = 0; index < 100; index += 1) {
    const blockId = `b${index}`;
    const push = (event: object) => events.push({ ...base, ...event, seq: events.length + 1, eventId: `e${events.length + 1}` } as StudioEvent);
    push({ type: 'text.start', blockId });
    for (let chunk = 0; chunk < 100; chunk += 1) push({ type: 'text.delta', blockId, delta: 'word ' });
    push({ type: 'text.end', blockId, text: '' });
  }
  const log = new EventLog({ sessionId: 'restored', cwd: CWD, emit: () => {} });
  log.restore(events);
  expect(log.events).toHaveLength(200);
  expect(foldSessionState(log.events).items).toEqual(foldSessionState(events).items);
});

it('releases terminal tool inputs even when the provider announces late', () => {
  const log = new EventLog({ sessionId: 'tools', cwd: CWD, emit: () => {} });
  log.beginTurn();
  log.ensureToolStart('write', 'Write', { file_path: '/tmp/example.txt', content: 'body'.repeat(10_000) }, 'in_progress', { source: 'assistant' });
  log.endTool('write', 'completed');
  expect(JSON.stringify(log.events)).not.toContain('bodybody');
  expect(log.events.find(event => event.type === 'tool.start')).toMatchObject({ input: { file_path: '/tmp/example.txt' } });
  expect(log.events.find(event => event.type === 'tool.end')).toMatchObject({ additions: 1 });
  const calls = Reflect.get(log, 'toolCalls') as Map<string, { phase: string; input?: unknown }>;
  expect(calls.get('write')?.phase).toBe('ended');
  expect(calls.get('write')?.input).toBeUndefined();
  log.ensureToolStart('write', 'Write', { content: 'late body' }, 'in_progress', { source: 'assistant' });
  expect(calls.get('write')?.input).toBeUndefined();
  expect(JSON.stringify(log.events)).not.toContain('late body');
  log.beginTurn();
  expect(calls.size).toBe(0);
  log.ensureToolStart('write', 'Write', { content: 'late body' }, 'in_progress', { source: 'assistant' });
  expect(calls.size).toBe(0);
});

it.each([
  ['Write', 'content', { file_path: 'file.txt', content: 'discarded file body' }],
  ['Edit', 'replacement', { file_path: 'file.txt', old_string: 'discarded file body', new_string: 'replacement file body' }],
  ['MultiEdit', 'batch', { file_path: 'file.txt', edits: [{ old_string: 'discarded file body', new_string: 'replacement file body' }] }],
  ['fileChange', 'update', { changes: [{ path: `${CWD}/file.txt`, kind: { type: 'update' }, diff: '@@ -1 +1 @@\n-discarded file body\n+replacement file body' }] }],
  ['fileChange', 'add', { changes: [{ path: `${CWD}/file.txt`, kind: { type: 'add' }, diff: '@@ -0,0 +1 @@\n+discarded file body' }] }],
  ['fileChange', 'delete', { changes: [{ path: `${CWD}/file.txt`, kind: { type: 'delete' }, diff: '@@ -1 +0,0 @@\n-discarded file body' }] }],
] as const)('does not publish or restore file bodies from %s inputs: %s', (name, _variant, input) => {
  const emitted: StudioEvent[] = [];
  const log = new EventLog({ sessionId: 'file-input', cwd: CWD, presentation: APPSERVER_PRESENTATION, emit: event => emitted.push(event) });
  const originalInput = JSON.stringify(input);
  log.ensureToolStart('file', name, input, 'in_progress', { source: 'assistant' });
  log.push({ type: 'tool.update', toolCallId: 'file', input });
  log.endTool('file', 'completed');
  expect(JSON.stringify(emitted)).not.toContain('file body');
  expect(JSON.stringify(input)).toBe(originalInput);
  const start = emitted.find(event => event.type === 'tool.start');
  expect(start?.type === 'tool.start' ? start.fileChanges : []).toHaveLength(1);
  const legacy = emitted.map(event => event.type === 'tool.start' || event.type === 'tool.update' ? { ...event, input } : event);
  const restored = new EventLog({ sessionId: 'restored-file', cwd: CWD, emit: () => {} });
  restored.restore(legacy);
  expect(JSON.stringify(input)).toBe(originalInput);
  expect(JSON.stringify(restored.events)).not.toContain('file body');
  expect(foldSessionState(restored.events).items).toEqual(foldSessionState(emitted).items);
});

it('keeps approval arguments and completed activity inputs for non-file tools', () => {
  const log = new EventLog({ sessionId: 'other-input', cwd: CWD, emit: () => {} });
  const input = { arguments: { content: 'approval detail' }, content: 'activity detail' };
  log.ensureToolStart('other', 'mcp__example__action', input, 'pending', { source: 'permission' });
  log.endTool('other', 'completed');
  expect(log.events.find(event => event.type === 'tool.start')).toMatchObject({ input });
});

it('owns a tool ending through synchronous reentry and releases its input', () => {
  const emitted: StudioEvent[] = [];
  const log = new EventLog({ sessionId: 'ending', cwd: CWD, emit: event => {
    emitted.push(event);
    if (event.type === 'tool.end') log.endTool(event.toolCallId, 'failed');
  } });
  log.ensureToolStart('call', 'Write', { content: 'body' }, 'in_progress', { source: 'assistant' });
  log.endTool('call', 'completed');
  expect(emitted.filter(event => event.type === 'tool.end')).toHaveLength(1);
  const calls = Reflect.get(log, 'toolCalls') as Map<string, { phase: string; input?: unknown }>;
  expect(calls.get('call')).toMatchObject({ phase: 'ended' });
  expect(calls.get('call')?.input).toBeUndefined();
});

it('settles empty and interrupted blocks before ending a turn', () => {
  const emitted: StudioEvent[] = [];
  const log = new EventLog({ sessionId: 'cancel', cwd: CWD, emit: event => emitted.push(event) });
  log.push({ type: 'text.start', blockId: 'b1' });
  log.push({ type: 'thinking.start', blockId: 'b2' });
  log.push({ type: 'thinking.delta', blockId: 'b2', delta: 'partial' });
  log.push({ type: 'turn.ended', turnId: 't1' });
  expect(log.events.map(event => event.type)).toEqual(['text.start', 'thinking.start', 'text.end', 'thinking.end', 'turn.ended']);
  expect(foldSessionState(log.events).items).toEqual(foldSessionState(emitted).items);
});

it.each([false, true])('connector row targets include the server only with connectors=%s', (enabled) => {
  for (const presentation of [undefined, APPSERVER_PRESENTATION]) {
    const log = new EventLog({ sessionId: 's1', cwd: CWD, emit: () => {}, presentation, connectorToolNames: () => enabled });
    const name = presentation ? 'mcpToolCall' : 'mcp__mobbin__search_screens';
    const input = presentation ? { server: 'mobbin', tool: 'search_screens' } : {};
    log.ensureToolStart('search', name, input, 'in_progress', { source: 'stream' });
    log.ensureToolStart('search', name, input, 'in_progress', { source: 'assistant' });
    const rows = log.events.filter((event) => event.type === 'tool.start' || event.type === 'tool.update');
    expect(rows).toHaveLength(2);
    for (const row of rows) expect(row.target).toBe(enabled ? 'mobbin: search screens' : 'search screens');
  }
});

it('connector rows resolve exact external namespaces without renaming internal Studio tools', () => {
  for (const presentation of [undefined, APPSERVER_PRESENTATION]) {
    const log = new EventLog({ sessionId: 's1', cwd: CWD, emit: () => {}, presentation, connectorToolNames: () => true });
    log.setMcpServerNames(['studio', 'studio__private']);
    for (const server of ['studio__private', 'studio']) {
      const name = presentation ? 'mcpToolCall' : `mcp__${server}__search_screens`;
      const input = presentation ? { server, tool: 'search_screens' } : {};
      log.ensureToolStart(server, name, input, 'in_progress', { source: 'stream' });
      log.ensureToolStart(server, name, input, 'in_progress', { source: 'assistant' });
      const rows = log.events.filter((event) => event.type === 'tool.start' || event.type === 'tool.update').filter((event) => event.toolCallId === server);
      for (const row of rows) expect(row.target).toBe(server === 'studio' ? 'search screens' : 'studio__private: search screens');
    }
  }
});

it('external MCP counts reset and deduplicate without changing existing tool totals', () => {
  const log = new EventLog({ sessionId: 's1', cwd: CWD, emit: () => {} });
  log.noteMcpToolCall('outside', 'private-server');
  log.beginTurn();
  log.ensureToolStart('external', 'mcp__private-server__private_tool', {}, 'pending', { source: 'stream', provisional: true });
  log.ensureToolStart('external', 'mcp__private-server__private_tool', {}, 'in_progress', { source: 'assistant' });
  log.noteMcpToolCall('external', 'private-server');
  log.noteMcpToolCall('codex', 'private-server');
  log.noteMcpToolCall('codex', 'private-server');
  log.noteMcpToolCall('studio', STUDIO_MCP_SERVER);
  log.noteMcpToolCall('missing', undefined);
  log.noteMcpToolCall('empty', '');
  log.noteMcpToolCall('similar', `${STUDIO_MCP_SERVER}-private`);
  expect(log.turnTally()).toMatchObject({ mcpToolCallCount: 3, toolCallCount: 1 });
  expect(log.turnTally()).toBeUndefined();
  log.noteMcpToolCall('after', 'private-server');
  log.beginTurn();
  expect(log.turnTally()).toMatchObject({ mcpToolCallCount: 0, toolCallCount: 0 });
});

it('MCP consent rows do not count as another tool invocation (ONL-3087)', () => {
  const log = new EventLog({ sessionId: 's1', cwd: CWD, emit: () => {}, presentation: APPSERVER_PRESENTATION });
  log.beginTurn();
  log.ensureToolStart('real-call', 'mcpToolCall', { server: 'figma', tool: 'import_designs' }, 'in_progress', { source: 'stream' });
  log.ensureToolStart('consent', 'mcpToolCall', { server: 'Figma', tool: 'import_designs' }, 'in_progress', { source: 'permission', approvalOnly: true });
  log.endTool('consent', 'denied');
  log.endTool('real-call', 'completed');
  expect(log.turnTally()).toMatchObject({ mcpToolCallCount: 1, toolCallCount: 1, deniedToolCount: 0 });
});

it('external MCP resolves the longest registered namespace and retains it across turns', () => {
  const log = new EventLog({ sessionId: 's1', cwd: CWD, emit: () => {} });
  log.setMcpServerNames([STUDIO_MCP_SERVER, `${STUDIO_MCP_SERVER}__private`]);
  for (const id of ['first', 'second']) {
    log.beginTurn();
    log.ensureToolStart(id, `mcp__${STUDIO_MCP_SERVER}__private__tool`, {}, 'in_progress', { source: 'assistant' });
    expect(log.turnTally()).toMatchObject({ mcpToolCallCount: 1, toolCallCount: 1 });
  }
});

describe('turn observability', () => {
  it('progress status does not rearm the provider silence watchdog', () => {
    jest.useFakeTimers();
    const stalls: string[] = [];
    const log = new EventLog({ sessionId: 's1', cwd: CWD, emit: () => {}, onTurnStalled: (turnId) => stalls.push(turnId) });
    const turnId = log.beginTurn();
    jest.advanceTimersByTime(60_000);
    log.push({ type: 'turn.status', turnId, status: 'compacting' });
    jest.advanceTimersByTime(59_999);
    log.push({ type: 'turn.status', turnId, status: 'requesting' });
    log.push({ type: 'turn.status', turnId, status: null });
    expect(stalls).toEqual([]);
    jest.advanceTimersByTime(1);
    expect(stalls).toEqual([turnId]);
    log.turnTally();
  });

  it('resets silence on provider activity and excludes running tools and designer approvals', () => {
    jest.useFakeTimers();
    const stalls: string[] = [];
    const log = new EventLog({ sessionId: 's1', cwd: CWD, emit: () => {}, onTurnStalled: (turnId) => stalls.push(turnId) });
    log.beginTurn();
    jest.advanceTimersByTime(119_999);
    log.push({ type: 'thinking.delta', blockId: 'b1', delta: 'private reasoning' });
    jest.advanceTimersByTime(119_999);
    expect(stalls).toEqual([]);
    log.ensureToolStart('bash', 'Bash', { command: 'private command' }, 'in_progress', { source: 'assistant' });
    jest.advanceTimersByTime(240_000);
    expect(stalls).toEqual([]);
    log.push({ type: 'permission.requested', requestId: 'p1', toolCallId: 'bash', toolName: 'Bash', input: {}, options: [] });
    log.endTool('bash', 'completed');
    jest.advanceTimersByTime(240_000);
    expect(stalls).toEqual([]);
    log.push({ type: 'permission.resolved', requestId: 'p1', toolCallId: 'bash', outcome: 'allow_once' });
    jest.advanceTimersByTime(120_000);
    expect(stalls).toEqual(['t1']);
    expect(log.turnTally()?.hadProviderStall).toBe(true);
    log.beginTurn();
    jest.advanceTimersByTime(120_000);
    expect(stalls).toEqual(['t1', 't2']);
    log.turnTally();
    log.beginTurn();
    log.push({ type: 'turn.ended', turnId: log.turnId });
    jest.advanceTimersByTime(240_000);
    expect(log.turnTally()?.hadProviderStall).toBe(false);
    expect(stalls).toEqual(['t1', 't2']);
  });

  it('records a silent turn once without ending it, and remembers the stall after recovery', () => {
    jest.useFakeTimers();
    const starts: string[] = [];
    const stalls: number[] = [];
    const log = new EventLog({
      sessionId: 's1', cwd: CWD, emit: () => {},
      onTurnStarted: (turnId) => starts.push(turnId),
      onTurnStalled: (_turnId, silentMs) => stalls.push(silentMs),
    });
    log.beginTurn();
    expect(starts).toEqual(['t1']);
    jest.advanceTimersByTime(119_999);
    expect(stalls).toEqual([]);
    jest.advanceTimersByTime(1);
    expect(stalls).toEqual([120_000]);
    log.push({ type: 'text.delta', blockId: 'b1', delta: 'Recovered' });
    jest.advanceTimersByTime(120_000);
    expect(stalls).toHaveLength(1);
    expect(log.turnTally()).toMatchObject({ hadProviderStall: true });
    jest.advanceTimersByTime(120_000);
    expect(stalls).toHaveLength(1);
  });

  it('does not count a turn waiting on Studio against the provider, and measures it from the hand-off (ONL-2925)', () => {
    jest.useFakeTimers();
    const stalls: string[] = [];
    const log = new EventLog({ sessionId: 's1', cwd: CWD, emit: () => {}, onTurnStalled: (turnId) => stalls.push(turnId) });
    log.beginTurn();
    log.holdTurnSilence();
    jest.advanceTimersByTime(600_000);
    expect(stalls).toEqual([]);
    expect(log.turnTally()?.hadProviderStall).toBe(false);

    log.beginTurn();
    log.holdTurnSilence();
    jest.advanceTimersByTime(600_000);
    log.releaseTurnSilence();
    jest.advanceTimersByTime(119_999);
    expect(stalls).toEqual([]);
    jest.advanceTimersByTime(1);
    expect(stalls).toEqual(['t2']);
  });

  it('stays quiet when a discarded run releases a turn that already ended (ONL-2925)', () => {
    jest.useFakeTimers();
    const stalls: string[] = [];
    const log = new EventLog({ sessionId: 's1', cwd: CWD, emit: () => {}, onTurnStalled: (turnId) => stalls.push(turnId) });
    log.beginTurn();
    log.holdTurnSilence();
    log.turnTally();
    log.releaseTurnSilence();
    jest.advanceTimersByTime(600_000);
    expect(stalls).toEqual([]);
  });

  it('does not mistake an unfinished tool announcement for a running tool', () => {
    jest.useFakeTimers();
    const stalls: string[] = [];
    const log = new EventLog({ sessionId: 's1', cwd: CWD, emit: () => {}, onTurnStalled: (turnId) => stalls.push(turnId) });
    log.beginTurn();
    log.ensureToolStart('partial', 'Bash', {}, 'pending', { source: 'stream', provisional: true });
    jest.advanceTimersByTime(120_000);
    expect(stalls).toEqual(['t1']);
    log.turnTally();
    log.beginTurn();
    log.ensureToolStart('running', 'Bash', {}, 'pending', { source: 'stream', provisional: true });
    log.ensureToolStart('running', 'Bash', { command: 'build' }, 'in_progress', { source: 'hook' });
    jest.advanceTimersByTime(240_000);
    expect(stalls).toEqual(['t1']);
    log.endTool('running', 'completed');
    jest.advanceTimersByTime(120_000);
    expect(stalls).toEqual(['t1', 't2']);
    log.turnTally();
  });

  it('records failed frame inspection attempts without counting unrelated MCP tools', () => {
    for (const presentation of [undefined, APPSERVER_PRESENTATION]) {
      const log = new EventLog({ sessionId: 's1', cwd: CWD, emit: () => {}, presentation });
      log.beginTurn();
      log.ensureToolStart('unrelated', 'mcp__other__capture_frame', {}, 'in_progress', { source: 'assistant' });
      expect(log.turnTally()).toMatchObject({ attemptedFrameInspection: false });
      for (const tool of ['capture_frame', 'evaluate_in_frame', 'list_frames']) {
        log.beginTurn();
        log.ensureToolStart(tool, presentation === APPSERVER_PRESENTATION ? tool : `mcp__studio__${tool}`, {}, 'in_progress', { source: 'assistant' });
        log.endTool(tool, 'failed');
        expect(log.turnTally()).toMatchObject({ attemptedFrameInspection: true });
      }
    }
  });

  it('counts frame inspection when Codex names a provisionally announced tool later', () => {
    const log = new EventLog({ sessionId: 's1', cwd: CWD, emit: () => {}, presentation: APPSERVER_PRESENTATION });
    log.beginTurn();
    log.ensureToolStart('call', 'dynamicToolCall', {}, 'pending', { source: 'stream', provisional: true });
    log.ensureToolStart('call', 'capture_frame', {}, 'in_progress', { source: 'hook' });
    log.endTool('call', 'failed');
    expect(log.turnTally()).toMatchObject({ attemptedFrameInspection: true, toolCallCount: 1 });
  });

  it('does not carry a late duplicate frame attempt into the next turn', () => {
    const { log } = makeLog();
    log.beginTurn();
    log.ensureToolStart('old', 'mcp__studio__capture_frame', {}, 'in_progress', { source: 'hook' });
    log.endTool('old', 'failed');
    expect(log.turnTally()?.attemptedFrameInspection).toBe(true);
    log.beginTurn();
    log.ensureToolStart('old', 'mcp__studio__capture_frame', {}, 'in_progress', { source: 'assistant' });
    expect(log.turnTally()?.attemptedFrameInspection).toBe(false);
  });
});

function makeLog(): { log: EventLog; emitted: StudioEvent[] } {
  const emitted: StudioEvent[] = [];
  const log = new EventLog({
    sessionId: 's1',
    cwd: CWD,
    emit: (event) => emitted.push(event),
  });
  return { log, emitted };
}

const ofType = <T extends StudioEvent['type']>(
  emitted: StudioEvent[],
  type: T,
): Extract<StudioEvent, { type: T }>[] =>
  emitted.filter((e): e is Extract<StudioEvent, { type: T }> => e.type === type);

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe('announce-once', () => {
  it('emits one tool.start across all three paths, and never downgrades its status', () => {
    const { log, emitted } = makeLog();
    const path = `${CWD}/src/app.ts`;

    // The first announce carries the thinnest input, so status and input are pinned to different arrivals.
    const first = log.ensureToolStart(
      't1',
      'Edit',
      { file_path: path },
      'in_progress',
      { source: 'assistant' },
    );
    const second = log.ensureToolStart(
      't1',
      'Edit',
      { file_path: path, old_string: 'a', new_string: 'b\nc' },
      'pending',
      { source: 'permission' },
    );
    const third = log.ensureToolStart(
      't1',
      'Edit',
      { file_path: path, old_string: 'a', new_string: 'b\nc' },
      'pending',
      { source: 'hook' },
    );

    expect([first, second, third]).toEqual([true, false, false]);

    const starts = ofType(emitted, 'tool.start');
    expect(starts).toHaveLength(1);
    expect(starts[0]?.status).toBe('in_progress');
    expect(starts[0]?.source).toBe('assistant');
    expect(log.hasAnnounced('t1')).toBe(true);

    const updates = ofType(emitted, 'tool.update');
    expect(updates).toHaveLength(2);

    // The key, not `undefined`: a spread downstream turns `status: undefined` into a downgrade.
    for (const update of updates) {
      expect('status' in update).toBe(false);
    }

    expect(starts[0]?.input).toEqual({ file_path: path });
    expect(updates[0]?.input).toEqual({ file_path: path });
    expect(updates[0]?.title).toBe('Edit');
    expect(updates[0]?.target).toBe('src/app.ts');

    log.endTool('t1', 'completed');
    const [end] = ofType(emitted, 'tool.end');
    expect(end?.additions).toBe(2);
    expect(end?.deletions).toBe(1);
  });
});

describe('provisional announce (ONL-2142)', () => {
  it('marks a streamed scratch write for chat without losing its approval target', () => {
    const { log, emitted } = makeLog();
    log.ensureToolStart('scratch', 'Write', {}, 'pending', { source: 'stream', provisional: true });
    log.openToolBlock('slot', 'scratch');
    log.streamToolInput('slot', '{"file_path":"../scratch/helper.py"');
    expect(ofType(emitted, 'tool.update')[0]).toMatchObject({ target: '../scratch/helper.py', fileActivity: 'outside-project' });
    log.ensureToolStart('scratch', 'Write', { file_path: 'src/heading.ts' }, 'in_progress', { source: 'assistant' });
    expect(ofType(emitted, 'tool.update')[1]).toMatchObject({ target: 'src/heading.ts', fileActivity: 'unchanged' });
  });

  it('makes the row exist without owning its lifecycle or its clock', async () => {
    const { log, emitted } = makeLog();
    const path = `${CWD}/a.ts`;

    expect(
      log.ensureToolStart('t1', 'Write', {}, 'pending', { source: 'stream', provisional: true }),
    ).toBe(true);
    expect(log.openToolCalls()).toEqual(['t1']);

    await sleep(120);
    log.ensureToolStart('t1', 'Write', { file_path: path, content: 'x' }, 'pending', {
      source: 'permission',
    });
    log.ensureToolStart('t1', 'Write', { file_path: path, content: 'x' }, 'in_progress', {
      source: 'assistant',
    });
    log.endTool('t1', 'completed');

    expect(ofType(emitted, 'tool.start')).toHaveLength(1);
    const updates = ofType(emitted, 'tool.update');
    expect(updates.map((u) => 'status' in u)).toEqual([true, false]);
    expect(updates[0]?.status).toBe('pending');
    const [end] = ofType(emitted, 'tool.end');
    expect(end?.durationMs).toBeDefined();
    expect(end?.durationMs ?? Infinity).toBeLessThan(100);
  });

  it('neither resurrects an ended row nor lets a late provisional announce clobber input', () => {
    const { log, emitted } = makeLog();
    const input = { file_path: `${CWD}/a.ts`, content: 'x' };

    log.ensureToolStart('t1', 'Write', input, 'in_progress', { source: 'hook' });
    expect(
      log.ensureToolStart('t1', 'Write', {}, 'pending', { source: 'stream', provisional: true }),
    ).toBe(false);
    expect(ofType(emitted, 'tool.update')).toHaveLength(0);

    log.ensureToolStart('t2', 'Write', {}, 'pending', { source: 'stream', provisional: true });
    log.cancelOpenToolCalls('Interrupted');
    log.ensureToolStart('t2', 'Write', input, 'in_progress', { source: 'assistant' });
    const [late] = ofType(emitted, 'tool.update');
    expect(late?.toolCallId).toBe('t2');
    expect(late && 'status' in late).toBe(false);
  });

  it('reports no duration for a call that ended while still provisional', () => {
    const { log, emitted } = makeLog();
    log.ensureToolStart('t1', 'Write', {}, 'pending', { source: 'stream', provisional: true });
    log.endTool('t1', 'canceled');
    const [end] = ofType(emitted, 'tool.end');
    expect(end?.status).toBe('canceled');
    expect(end?.durationMs).toBeUndefined();
  });
});

describe('restore', () => {
  it('re-emits stored rows live with their original time, which tells them apart from new ones (ONL-3174)', () => {
    const emitted: StudioEvent[] = [];
    const log = new EventLog({ sessionId: 'now', cwd: '/w', emit: (event) => emitted.push(event) });
    log.restore([{ type: 'session.error', message: '', code: 'rate_limited', sessionId: 'earlier', cwd: '/w', eventId: 'e9', seq: 9, ts: 1 } as StudioEvent]);
    log.push({ type: 'session.error', message: '', code: 'rate_limited' });
    expect(emitted.map((event) => [event.type, event.ts === 1])).toEqual([['session.error', true], ['session.error', false]]);
  });
  it('treats oversized numeric IDs as opaque without poisoning the allocators (ONL-2702)', () => {
    const { log } = makeLog();
    const base = { sessionId: 'old', seq: 0, ts: 1, eventId: 'old' };
    log.restore([
      { ...base, type: 'turn.started', turnId: `t${'9'.repeat(400)}` },
      { ...base, type: 'text.start', blockId: `b${'9'.repeat(400)}` },
      { ...base, type: 'turn.ended', turnId: 't9007199254740993' },
      { ...base, type: 'text.end', blockId: 'b9007199254740993', text: 'saved' },
    ]);
    expect(log.beginTurn()).toBe('t1');
    expect(log.beginTurn()).toBe('t2');
    expect(log.openBlock('root:0')).toBe('b1');
    expect(log.openBlock('root:0')).toBe('b2');
  });

  it('continues past sparse local IDs on any restored turn or block row (ONL-2702)', () => {
    const { log, emitted } = makeLog();
    const base = { sessionId: 'old', cwd: '/old', seq: 0, ts: 1, eventId: 'old' };
    const rows: StudioEvent[] = [
      { ...base, type: 'message.user', turnId: 't900', messageId: 'm900', text: 'saved prompt' },
      { ...base, type: 'turn.ended', turnId: 't7' },
      { ...base, type: 'thinking.delta', blockId: 'b4000', delta: 'saved thought' },
      { ...base, type: 'text.end', blockId: 'b19', text: 'saved response' },
    ];

    log.restore(rows);

    expect(emitted).toEqual(rows.map((row, index) => ({
      ...row,
      sessionId: 's1',
      cwd: CWD,
      eventId: `e${index + 1}`,
      seq: index + 1,
    })));
    expect(log.events).toEqual(emitted);
    expect(log.beginTurn()).toBe('t901');
    expect(log.beginTurn()).toBe('t902');
    expect(log.openBlock('root:0', 'text')).toBe('b4001');
    expect(log.openBlock('root:0', 'thinking')).toBe('b4002');
    expect(rows[0]).toMatchObject({ sessionId: 'old', turnId: 't900' });
    expect(rows[2]).toMatchObject({ sessionId: 'old', blockId: 'b4000' });
  });

  it.each(['text', 'thinking'] as const)(
    'keeps restored and fresh %s blocks distinct in the transcript (ONL-2702)',
    (kind) => {
      const { log: saved } = makeLog();
      const savedTurnId = saved.beginTurn();
      saved.push({ type: 'turn.started', turnId: savedTurnId });
      const savedBlockId = saved.openBlock('root:0', kind);
      saved.push({ type: `${kind}.start`, blockId: savedBlockId });
      saved.push({ type: `${kind}.end`, blockId: savedBlockId, text: 'saved' });
      saved.push({ type: 'turn.ended', turnId: savedTurnId });

      const { log } = makeLog();
      log.restore(saved.events);
      const turnId = log.beginTurn();
      log.push({ type: 'turn.started', turnId });
      const blockId = log.openBlock('root:0', kind);
      log.push({ type: `${kind}.start`, blockId });
      log.push({ type: `${kind}.delta`, blockId, delta: 'fresh' });
      log.push({ type: `${kind}.end`, blockId, text: 'fresh' });

      expect(turnId).toBe('t2');
      expect(blockId).toBe('b2');
      expect(foldSessionState(log.events).items).toMatchObject([
        { id: 'b1', kind: `assistant-${kind}`, text: 'saved', isStreaming: false },
        { id: 'b2', kind: `assistant-${kind}`, text: 'fresh', isStreaming: false },
      ]);
    },
  );

  it('never moves counters backward across repeated, empty or lower-ID restores (ONL-2702)', () => {
    const { log } = makeLog();
    const base = { sessionId: 'old', seq: 0, ts: 1, eventId: 'old' };
    const rows: StudioEvent[] = [
      { ...base, type: 'turn.started', turnId: 't50' },
      { ...base, type: 'text.start', blockId: 'b60' },
    ];
    log.restore(rows);
    expect(log.beginTurn()).toBe('t51');
    expect(log.openBlock('root:0')).toBe('b61');

    log.restore(rows);
    log.restore([]);
    log.restore([
      { ...base, type: 'turn.started', turnId: 't3' },
      { ...base, type: 'thinking.start', blockId: 'b4' },
    ]);
    expect(log.beginTurn()).toBe('t52');
    expect(log.openBlock('root:0')).toBe('b62');

    log.restore([
      { ...base, type: 'turn.started', turnId: 't80' },
      { ...base, type: 'thinking.end', blockId: 'b90', text: 'saved' },
    ]);
    expect(log.beginTurn()).toBe('t81');
    expect(log.openBlock('root:0')).toBe('b91');
  });

  it('does not treat foreign IDs or tool call IDs as local counters (ONL-2702)', () => {
    const { log } = makeLog();
    const base = { sessionId: 'old', seq: 0, ts: 1, eventId: 'old' };
    log.restore([
      { ...base, type: 'turn.started', turnId: 'turn-900' },
      { ...base, type: 'turn.ended', turnId: 't900-other' },
      { ...base, type: 'text.end', blockId: 'block-900', text: 'saved' },
      { ...base, type: 'thinking.end', blockId: 'b900-other', text: 'saved' },
      { ...base, type: 'tool.end', toolCallId: 't900', status: 'completed' },
      { ...base, type: 'tool.end', toolCallId: 'b900', status: 'completed' },
    ]);

    expect(log.beginTurn()).toBe('t1');
    expect(log.openBlock('root:0')).toBe('b1');
  });

  it('settles a row persisted open by a process that never closed', () => {
    const { log, emitted } = makeLog();
    const base = { sessionId: 'old', seq: 0, ts: 1 };
    log.restore([
      { ...base, eventId: 'e1', type: 'tool.start', toolCallId: 'open', name: 'Write', kind: 'write', title: 'Write', status: 'pending', source: 'stream' },
      { ...base, eventId: 'e2', type: 'tool.start', toolCallId: 'done', name: 'Bash', kind: 'shell', title: 'Bash', status: 'in_progress', source: 'hook' },
      { ...base, eventId: 'e3', type: 'tool.end', toolCallId: 'done', status: 'completed' },
    ] as StudioEvent[]);

    const ends = ofType(emitted, 'tool.end');
    expect(ends.map((e) => [e.toolCallId, e.status])).toEqual([
      ['done', 'completed'],
      ['open', 'canceled'],
    ]);
    expect(log.openToolCalls()).toEqual([]);
  });

  it('settles a mid-turn row persisted with its claim still open as `discarded` (ONL-2180)', () => {
    const { log, emitted } = makeLog();
    const base = { sessionId: 'old', seq: 0, ts: 1 };
    log.restore([
      { ...base, eventId: 'e1', type: 'message.user', turnId: 't1', messageId: 'm1', text: 'first', origin: 'user' },
      { ...base, eventId: 'e2', type: 'message.user', turnId: 't1', messageId: 'm2', text: 'second', origin: 'user', delivery: 'steering' },
      { ...base, eventId: 'e3', type: 'message.delivery', messageId: 'm2', outcome: 'delivered' },
      { ...base, eventId: 'e4', type: 'message.user', turnId: 't1', messageId: 'm3', text: 'third', origin: 'user', delivery: 'waiting' },
    ] as StudioEvent[]);

    expect(ofType(emitted, 'message.delivery').map((d) => [d.messageId, d.outcome])).toEqual([
      ['m2', 'delivered'],
      ['m3', 'discarded'],
    ]);
  });

  it("replays a session.settings row without its model catalog, so the host's sink cannot memoise a dead runtime's list", () => {
    const { log, emitted } = makeLog();
    log.restore([
      {
        sessionId: 'old',
        seq: 4,
        ts: 1,
        eventId: 'e1',
        type: 'session.settings',
        modelSelection: { kind: 'default', resolved: 'gpt-5.5' },
        effort: 'high',
        models: [{ value: 'gpt-5.5', displayName: 'gpt-5.5' }],
      },
    ] as StudioEvent[]);

    const replayed = ofType(emitted, 'session.settings')[0];
    expect(replayed?.models).toBeUndefined();
    expect(replayed?.modelSelection).toBeUndefined();
    expect(replayed).toMatchObject({ effort: 'high' });
    expect(foldSessionState(emitted).modelSelection).toEqual({ kind: 'default' });
    expect(log.events[0]).toEqual(replayed as StudioEvent);
  });

  it.each(['picked', 'resolved default', 'unresolved default'])('strips a historical %s from started and settings rows', (intent) => {
    const { log, emitted } = makeLog();
    const modelSelection = intent === 'picked'
      ? { kind: 'picked' as const, model: 'old-pick' }
      : intent === 'resolved default'
        ? { kind: 'default' as const, resolved: 'old-default' }
        : { kind: 'default' as const };
    const base = { sessionId: 'old', cwd: CWD, ts: 1 };
    log.restore([
      { ...base, seq: 1, eventId: 'started', type: 'session.started', sdkSessionId: 'old-sdk', modelSelection },
      { ...base, seq: 2, eventId: 'settings', type: 'session.settings', modelSelection, effort: 'high', models: [{ value: 'old-default', displayName: 'Old default' }] },
    ]);
    expect(ofType(emitted, 'session.started')[0]).toMatchObject({ sdkSessionId: 'old-sdk' });
    expect(ofType(emitted, 'session.started')[0]).not.toHaveProperty('modelSelection');
    expect(ofType(emitted, 'session.settings')[0]).toMatchObject({ effort: 'high' });
    expect(ofType(emitted, 'session.settings')[0]).not.toHaveProperty('modelSelection');
    expect(ofType(emitted, 'session.settings')[0]).not.toHaveProperty('models');
    expect(foldSessionState(emitted)).toMatchObject({ modelSelection: { kind: 'default' }, models: [] });
    expect(log.events).toEqual(emitted);
  });

  it.each(['default', 'legacy-picked-model'])('ignores legacy JSON model fields containing %s during replay', (model) => {
    const { log, emitted } = makeLog();
    const base = { sessionId: 'legacy', cwd: CWD, ts: 1 };
    const rows = JSON.parse(JSON.stringify([
      { ...base, seq: 1, eventId: 'legacy-start', type: 'session.started', model },
      { ...base, seq: 2, eventId: 'legacy-settings', type: 'session.settings', model, models: [{ value: model, displayName: 'Legacy model' }], effort: 'high' },
    ])) as unknown as StudioEvent[];
    log.restore(rows);
    expect(foldSessionState(emitted)).toMatchObject({ modelSelection: { kind: 'default' }, models: [], effort: 'high' });
    expect(foldSessionState(emitted)).not.toHaveProperty('model');
    log.push({ type: 'session.settings', modelSelection: { kind: 'default', resolved: 'current-default' } });
    expect(foldSessionState(emitted).modelSelection).toEqual({ kind: 'default', resolved: 'current-default' });
    log.push({ type: 'session.settings', modelSelection: { kind: 'picked', model: 'current-pick' } });
    expect(foldSessionState(emitted).modelSelection).toEqual({ kind: 'picked', model: 'current-pick' });
  });

  it.each([undefined, 'old-default'])('ignores legacy provider-default JSON selections resolved to %s during replay', (resolved) => {
    const { log, emitted } = makeLog();
    const base = { sessionId: 'legacy', cwd: CWD, ts: 1 };
    const modelSelection = { kind: 'provider-default', ...(resolved === undefined ? {} : { resolved }) };
    const rows = JSON.parse(JSON.stringify([
      { ...base, seq: 1, eventId: 'legacy-start', type: 'session.started', modelSelection },
      { ...base, seq: 2, eventId: 'legacy-settings', type: 'session.settings', modelSelection, models: [{ value: 'old-default', displayName: 'Old default' }], effort: 'high' },
    ])) as StudioEvent[];
    log.restore(rows);
    expect(ofType(emitted, 'session.started')[0]).not.toHaveProperty('modelSelection');
    expect(ofType(emitted, 'session.settings')[0]).not.toHaveProperty('modelSelection');
    expect(ofType(emitted, 'session.settings')[0]).not.toHaveProperty('models');
    expect(foldSessionState(emitted)).toMatchObject({ modelSelection: { kind: 'default' }, models: [], effort: 'high' });
    log.push({ type: 'session.settings', modelSelection: { kind: 'default', resolved: 'current-default' } });
    expect(foldSessionState(emitted).modelSelection).toEqual({ kind: 'default', resolved: 'current-default' });
  });

  it('a LIVE session.settings still carries its catalog and selection', () => {
    const { log, emitted } = makeLog();
    log.push({ type: 'session.settings', models: [{ value: 'opus', displayName: 'Claude Opus' }], modelSelection: { kind: 'picked', model: 'opus' } });

    expect(ofType(emitted, 'session.settings')[0]?.models).toEqual([{ value: 'opus', displayName: 'Claude Opus' }]);
    expect(foldSessionState(emitted).modelSelection).toEqual({ kind: 'picked', model: 'opus' });
  });
});

describe('identity (ONL-2203)', () => {
  it('stamps cwd on a pushed event, for the router to address by', () => {
    const { log, emitted } = makeLog();
    log.ensureToolStart('t1', 'Bash', { command: 'ls' }, 'in_progress', { source: 'hook' });

    expect(emitted[0]?.cwd).toBe(CWD);
  });

  it('stamps cwd on a restored event too, not just fresh ones', () => {
    const { log, emitted } = makeLog();
    log.restore([
      {
        sessionId: 'old',
        cwd: '/somewhere/else',
        seq: 0,
        ts: 1,
        eventId: 'e1',
        type: 'tool.start',
        toolCallId: 'done',
        name: 'Bash',
        kind: 'execute',
        title: 'Bash',
        status: 'completed',
        source: 'hook',
      } as StudioEvent,
    ]);

    expect(emitted[0]?.cwd).toBe(CWD);
  });
});

describe('terminal-once', () => {
  it("drops the SDK's synthesized denial result after a real terminal status", () => {
    const { log, emitted } = makeLog();
    log.ensureToolStart('t1', 'Edit', { file_path: `${CWD}/a.ts` }, 'in_progress', {
      source: 'permission',
    });

    log.endTool('t1', 'denied', { errorMessage: 'The user rejected this edit' });

    log.endTool('t1', 'failed', {
      result: 'User denied this action.',
      isError: true,
      errorMessage: 'User denied this action.',
    });

    const ends = ofType(emitted, 'tool.end');
    expect(ends).toHaveLength(1);
    expect(ends[0]?.status).toBe('denied');
    expect(ends[0]?.isError).toBeUndefined();

    // Asserting only `status === 'denied'` passes when a second event's wrong result arrived later.
    expect(JSON.stringify(emitted)).not.toContain('User denied this action.');

    expect(log.hasEnded('t1')).toBe(true);
    expect(log.openToolCalls()).toEqual([]);
  });
});

describe('duration arithmetic', () => {
  it('reports ranMs as durationMs minus the summed wait, clamped at 0', async () => {
    const { log, emitted } = makeLog();

    log.ensureToolStart('t1', 'Bash', { command: 'ls' }, 'in_progress', { source: 'hook' });
    log.addWaited('t1', 3);
    log.addWaited('t1', 4);
    await sleep(25);
    log.endTool('t1', 'completed');

    const [normal] = ofType(emitted, 'tool.end');
    expect(normal?.waitedMs).toBe(7);
    // Bun's timer can fire early and `Date.now()` truncates: `>= 25` against `sleep(25)` failed at 24 under load.
    const TIMER_SLACK_MS = 5;
    expect(normal?.durationMs).toBeGreaterThanOrEqual(25 - TIMER_SLACK_MS);
    expect(normal?.ranMs).toBe((normal?.durationMs ?? 0) - 7);
    // Positive control: this path did not clamp.
    expect(normal?.ranMs).toBeGreaterThan(0);

    log.ensureToolStart('t2', 'Read', { file_path: `${CWD}/a.ts` }, 'in_progress', {
      source: 'hook',
    });
    log.addWaited('t2', 10_000);
    log.endTool('t2', 'completed');

    const clamped = ofType(emitted, 'tool.end')[1];
    expect(clamped?.waitedMs).toBe(10_000);
    expect((clamped?.durationMs ?? 0) - (clamped?.waitedMs ?? 0)).toBeLessThan(0);
    expect(clamped?.ranMs).toBe(0);
  });
});

describe('block slots', () => {
  it('mints a fresh id per slot open, because the SDK index restarts per message', () => {
    const { log } = makeLog();

    const firstMessage = log.openBlock('root:0');
    expect(log.currentBlock('root:0')).toBe(firstMessage);

    const secondMessage = log.openBlock('root:0');
    expect(secondMessage).not.toBe(firstMessage);
    expect(log.currentBlock('root:0')).toBe(secondMessage);

    const sibling = log.openBlock('root:1');
    const subagent = log.openBlock('tool_abc:0');
    expect(new Set([firstMessage, secondMessage, sibling, subagent]).size).toBe(4);
    expect(log.currentBlock('root:0')).toBe(secondMessage);

    expect(log.currentBlock('root:9')).toBeUndefined();
  });
});

describe('turn accounting (ONL-2180)', () => {
  it('reports a begun turn once — a second result before the next beginTurn has nothing to say', () => {
    const { log } = makeLog();
    expect(log.turnTally()).toBeUndefined();

    log.beginTurn();
    log.push({ type: 'message.user', turnId: log.turnId, text: 'hello' });
    const first = log.turnTally();
    expect(first?.turnId).toBe('t1');
    expect(first?.promptChars).toBe(5);

    expect(log.turnTally()).toBeUndefined();

    log.beginTurn();
    expect(log.turnTally()?.turnId).toBe('t2');
    expect(log.turnCount).toBe(2);
  });

  it('keeps a folded prompt in the running turn — no beginTurn, same turnId, chars on the same tally', () => {
    const { log } = makeLog();
    log.beginTurn();
    log.push({ type: 'message.user', turnId: log.turnId, text: 'first' });
    log.push({ type: 'message.user', turnId: log.turnId, text: 'second', delivery: 'steering' });
    log.push({ type: 'message.delivery', messageId: 'm2', outcome: 'delivered' });
    expect(log.turnId).toBe('t1');
    expect(log.turnCount).toBe(1);
    expect(log.turnTally()?.promptChars).toBe(11);
  });
});

describe('files changed (ONL-2286)', () => {
  it('announces a Claude streamed path before full input and preserves cancellation on late announcements', () => {
    const { log } = makeLog();
    log.beginTurn();
    log.push({ type: 'turn.started', turnId: log.turnId });
    log.ensureToolStart('write', 'Write', {}, 'in_progress', { source: 'stream', provisional: true });
    log.openToolBlock('slot', 'write');
    log.streamToolInput('slot', `{"file_path":"${CWD}/new.ts","content":"unfinished`);
    expect(foldSessionState(log.events).touchedFiles).toEqual([{ path: 'new.ts', status: 'editing' }]);
    log.endTool('write', 'canceled');
    log.ensureToolStart('write', 'Write', { file_path: `${CWD}/new.ts`, content: 'done' }, 'in_progress', { source: 'hook' });
    log.endTool('write', 'completed');
    expect(foldSessionState(log.events).touchedFiles).toEqual([{ path: 'new.ts', status: 'stopped' }]);
  });

  it('counts distinct completed edit and delete targets, and nothing else', () => {
    const { log } = makeLog();
    log.beginTurn();
    const file = `${CWD}/src/Button.tsx`;
    log.ensureToolStart('e1', 'Edit', { file_path: file, old_string: 'a', new_string: 'b' }, 'in_progress', { source: 'hook' });
    log.endTool('e1', 'completed');
    log.ensureToolStart('w1', 'Write', { file_path: file, content: 'x' }, 'in_progress', { source: 'hook' });
    log.endTool('w1', 'completed');
    log.ensureToolStart('r1', 'Read', { file_path: `${CWD}/README.md` }, 'in_progress', { source: 'hook' });
    log.endTool('r1', 'completed');
    log.ensureToolStart('e2', 'Edit', { file_path: `${CWD}/src/Other.tsx`, old_string: 'a', new_string: 'b' }, 'pending', { source: 'permission' });
    log.endTool('e2', 'denied');
    expect(log.turnFilesChanged).toBe(1);
    expect(log.turnTally()?.filesChanged).toBe(1);
  });

  it('is zero for a turn with no tool calls, and resets at the next turn', () => {
    const { log } = makeLog();
    log.beginTurn();
    expect(log.turnFilesChanged).toBe(0);
    log.ensureToolStart('e1', 'Edit', { file_path: `${CWD}/a.ts`, old_string: 'a', new_string: 'b' }, 'in_progress', { source: 'hook' });
    log.endTool('e1', 'completed');
    expect(log.turnFilesChanged).toBe(1);
    log.beginTurn();
    expect(log.turnFilesChanged).toBe(0);
  });

  it('counts every distinct path of a codex patch, while its row still names the first (ONL-2856)', () => {
    const emitted: StudioEvent[] = [];
    const log = new EventLog({ sessionId: 's1', cwd: CWD, emit: (event) => emitted.push(event), presentation: APPSERVER_PRESENTATION });
    log.beginTurn();
    const update = (path: string) => ({ path: `${CWD}/${path}`, kind: { type: 'update' }, diff: '@@' });
    const patch = { type: 'fileChange', id: 'f1', status: 'completed', changes: [update('src/a.ts'), update('src/b.ts'), update('src/a.ts')] };
    log.ensureToolStart('f1', 'fileChange', patch, 'in_progress', { source: 'stream' });
    log.endTool('f1', 'completed');
    const second = { type: 'fileChange', id: 'f2', status: 'completed', changes: [update('src/b.ts'), update('src/c.ts')] };
    log.ensureToolStart('f2', 'fileChange', second, 'in_progress', { source: 'stream' });
    log.endTool('f2', 'completed');

    expect(log.turnTally()?.filesChanged).toBe(3);
    expect(ofType(emitted, 'tool.start').map((event) => event.target)).toEqual(['src/a.ts', 'src/b.ts']);
  });

  it('does not count pointing a frame at a URL or opening a project tab as a changed file, on either harness (ONL-2857)', () => {
    const claude = makeLog();
    claude.log.beginTurn();
    claude.log.ensureToolStart('u1', SET_FRAME_URL_TOOL, { frameId: 'f', url: 'http://localhost:3000/about' }, 'in_progress', { source: 'hook' });
    claude.log.endTool('u1', 'completed');
    claude.log.ensureToolStart('t1', CREATE_PROJECT_TAB_TOOL, { name: 'Try' }, 'in_progress', { source: 'hook' });
    claude.log.endTool('t1', 'completed');
    claude.log.ensureToolStart('u2', SET_FRAME_URL_TOOL, { frameId: 'f', url: 'nope' }, 'in_progress', { source: 'hook' });
    claude.log.endTool('u2', 'failed');
    claude.log.ensureToolStart('e1', 'Edit', { file_path: `${CWD}/a.ts`, old_string: 'a', new_string: 'b' }, 'in_progress', { source: 'hook' });
    claude.log.endTool('e1', 'completed');

    const claudeTally = claude.log.turnTally();
    expect(claudeTally?.filesChanged).toBe(1);
    expect(claudeTally?.hadFailedEdit).toBe(false);
    expect(ofType(claude.emitted, 'tool.start').map((event) => event.kind)).toEqual(['edit', 'edit', 'edit', 'edit']);

    const codex = new EventLog({ sessionId: 's2', cwd: CWD, emit: () => undefined, presentation: APPSERVER_PRESENTATION });
    codex.beginTurn();
    codex.ensureToolStart('u1', 'dynamicToolCall', { tool: SET_FRAME_URL_TOOL_NAME, arguments: { frameId: 'f', url: '/about' } }, 'in_progress', { source: 'stream' });
    codex.endTool('u1', 'completed');
    codex.ensureToolStart('t1', 'dynamicToolCall', { tool: CREATE_PROJECT_TAB_TOOL_NAME, arguments: { name: 'Try' } }, 'in_progress', { source: 'stream' });
    codex.endTool('t1', 'completed');

    expect(codex.turnTally()?.filesChanged).toBe(0);
  });
});

describe('replay', () => {
  it('returns exactly the suffix after sinceSeq, and agrees with what was emitted', () => {
    const { log, emitted } = makeLog();
    for (let n = 1; n <= 5; n += 1) {
      log.push({ type: 'message.user', turnId: 't1', text: `${n}` });
    }

    expect(log.lastSeq).toBe(5);
    expect(log.since()).toEqual(emitted);

    expect(log.since(2).map((e) => e.seq)).toEqual([3, 4, 5]);
    expect(log.since(0).map((e) => e.seq)).toEqual([1, 2, 3, 4, 5]);

    expect(log.since(5)).toEqual([]);
    expect(log.since(99)).toEqual([]);
  });
});

describe('the wait a turn spends holding a question (ONL-2295)', () => {
  it('reports no anchor and a zero wait on a turn that never asked', () => {
    const { log } = makeLog();
    log.beginTurn();

    expect(log.questionParkedSince).toBeUndefined();
    expect(log.turnWaitedMs).toBe(0);
    expect(log.turnTally()?.waitedMs).toBe(0);
  });

  it('holds the anchor while parked and banks the wait on the answer', () => {
    const { log } = makeLog();
    log.beginTurn();

    log.parkQuestion(1_000);
    expect(log.questionParkedSince).toBe(1_000);
    // Still settled at zero mid-pause: the open interval is the anchor's to report, not the total's.
    expect(log.turnWaitedMs).toBe(0);

    log.unparkQuestion(91_000);
    expect(log.questionParkedSince).toBeUndefined();
    expect(log.turnWaitedMs).toBe(90_000);
  });

  it('keeps the earliest park when a second question arrives', () => {
    const { log } = makeLog();
    log.beginTurn();

    log.parkQuestion(1_000);
    log.parkQuestion(5_000);

    expect(log.questionParkedSince).toBe(1_000);
    log.unparkQuestion(11_000);
    expect(log.turnWaitedMs).toBe(10_000);
  });

  it('adds both waits of a turn that paused twice', () => {
    const { log } = makeLog();
    log.beginTurn();

    log.parkQuestion(1_000);
    log.unparkQuestion(4_000);
    log.parkQuestion(10_000);
    log.unparkQuestion(17_000);

    expect(log.turnWaitedMs).toBe(10_000);
  });

  it('starts the next turn at zero, so one turn cannot discount another', () => {
    const { log } = makeLog();
    log.beginTurn();
    log.parkQuestion(1_000);
    log.unparkQuestion(91_000);

    log.beginTurn();

    expect(log.turnWaitedMs).toBe(0);
    expect(log.questionParkedSince).toBeUndefined();
  });

  it('unparking what was never parked banks nothing', () => {
    const { log } = makeLog();
    log.beginTurn();

    log.unparkQuestion(50_000);

    expect(log.turnWaitedMs).toBe(0);
  });

  it('never banks a negative wait when the clock runs backwards', () => {
    const { log } = makeLog();
    log.beginTurn();

    log.parkQuestion(90_000);
    log.unparkQuestion(1_000);

    expect(log.turnWaitedMs).toBe(0);
  });
});

it('keeps a tool-call update that arrives while the call is ending', () => {
  const emitted: StudioEvent[] = [];
  let announceWhileEnding = false;
  const log: EventLog = new EventLog({
    sessionId: 'ending', cwd: CWD, emit: event => emitted.push(event),
    onToolFailed: () => {
      // Called from inside the terminal row's own write, which is the only moment the call is ending.
      if (announceWhileEnding) log.ensureToolStart('call', 'Bash', { command: 'npm run build --verbose' }, 'in_progress', { source: 'assistant' });
      return undefined;
    },
  });
  log.beginTurn();
  log.ensureToolStart('call', 'Bash', { command: 'npm run build' }, 'in_progress', { source: 'assistant' });
  announceWhileEnding = true;
  log.endTool('call', 'failed', { errorMessage: 'exit 1' });
  const updates = log.events.filter(event => event.type === 'tool.update');
  expect(updates).toHaveLength(1);
  expect(JSON.stringify(updates[0])).toContain('--verbose');
  // It refreshes the row and nothing else: no second lifecycle status, no second terminal row.
  expect(updates[0]).not.toHaveProperty('status');
  expect(log.events.filter(event => event.type === 'tool.start')).toHaveLength(1);
  expect(log.events.filter(event => event.type === 'tool.end')).toHaveLength(1);
  expect(log.openToolCalls()).toEqual([]);
  const calls = foldSessionState(log.events).items.flatMap(item => item.kind === 'tools' ? item.calls : []);
  expect(calls).toMatchObject([{ toolCallId: 'call', status: 'failed' }]);
  expect(foldSessionState(log.events).items).toEqual(foldSessionState(emitted).items);
});

it('answers a late tool-call update the same way before and after a turn starts', () => {
  const rowsAfterEnd = (startNextTurn: boolean): StudioEvent[] => {
    const log = new EventLog({ sessionId: 'late', cwd: CWD, emit: () => {} });
    log.beginTurn();
    log.ensureToolStart('call', 'Write', { file_path: '/tmp/example.txt', content: 'first body' }, 'in_progress', { source: 'assistant' });
    log.endTool('call', 'completed');
    const settled = log.events.length;
    if (startNextTurn) log.beginTurn();
    expect(log.hasEnded('call')).toBe(true);
    log.ensureToolStart('call', 'Write', { file_path: '/tmp/example.txt', content: 'late body' }, 'in_progress', { source: 'assistant' });
    // The file body never survives the announce, whichever side of the turn it lands on.
    expect(JSON.stringify(log.events)).not.toContain('late body');
    const calls = foldSessionState(log.events).items.flatMap(item => item.kind === 'tools' ? item.calls : []);
    expect(calls).toMatchObject([{ toolCallId: 'call', status: 'completed' }]);
    return log.events.slice(settled).map(row => ({ ...row, ts: 0, seq: 0, eventId: 'e' } as StudioEvent));
  };
  expect(rowsAfterEnd(false).map(row => row.type)).toEqual(['tool.update']);
  expect(rowsAfterEnd(true)).toEqual(rowsAfterEnd(false));
});

it('answers a replayed tool call the restore canceled with what became of it', () => {
  const log = new EventLog({ sessionId: 'resumed', cwd: CWD, emit: () => {} });
  log.restore([
    { type: 'message.user', turnId: 't1', text: 'Read the card.', sessionId: 'old', seq: 1, eventId: 'e1', ts: 1 },
    { type: 'tool.start', toolCallId: 'call', name: 'Write', kind: 'write', status: 'in_progress', title: 'Write', input: { file_path: '/tmp/card.tsx' }, source: 'assistant', sessionId: 'old', seq: 2, eventId: 'e2', ts: 2 },
  ] as StudioEvent[]);
  // Nothing ended that call, so the restore assumes a cancellation rather than reporting one.
  expect(log.events.at(-1)).toMatchObject({ type: 'tool.end', status: 'canceled' });
  expect(log.hasEnded('call')).toBe(false);
  const settled = log.events.length;
  // The resumed session replays the same call: it keeps its one row, and its real outcome lands on it.
  expect(log.ensureToolStart('call', 'Write', { file_path: '/tmp/card.tsx', content: 'a file body' }, 'in_progress', { source: 'assistant' })).toBe(false);
  // The call is still known by name, so the announce drops the body it carries.
  expect(JSON.stringify(log.events)).not.toContain('a file body');
  log.endTool('call', 'completed');
  expect(log.events.slice(settled).map(row => row.type)).toEqual(['tool.update', 'tool.end']);
  expect(log.events.filter(row => row.type === 'tool.start')).toHaveLength(1);
  expect(log.hasEnded('call')).toBe(true);
  const calls = foldSessionState(log.events).items.flatMap(item => item.kind === 'tools' ? item.calls : []);
  expect(calls).toMatchObject([{ toolCallId: 'call', status: 'completed', name: 'Write' }]);
});

it('does not restart a tool call the restored chat already finished', () => {
  const log = new EventLog({ sessionId: 'resumed', cwd: CWD, emit: () => {} });
  log.restore([
    { type: 'tool.start', toolCallId: 'call', name: 'Write', kind: 'write', status: 'in_progress', title: 'Write', input: { file_path: '/tmp/card.tsx' }, source: 'assistant', sessionId: 'old', seq: 1, eventId: 'e1', ts: 1 },
    { type: 'tool.end', toolCallId: 'call', status: 'completed', sessionId: 'old', seq: 2, eventId: 'e2', ts: 2 },
  ] as StudioEvent[]);
  const settled = log.events.length;
  expect(log.hasEnded('call')).toBe(true);
  expect(log.ensureToolStart('call', 'Write', { file_path: '/tmp/card.tsx', content: 'a file body' }, 'in_progress', { source: 'assistant' })).toBe(false);
  expect(log.events.slice(settled).map(row => row.type)).toEqual(['tool.update']);
  expect(JSON.stringify(log.events)).not.toContain('a file body');
  const calls = foldSessionState(log.events).items.flatMap(item => item.kind === 'tools' ? item.calls : []);
  expect(calls).toMatchObject([{ toolCallId: 'call', status: 'completed' }]);
});
