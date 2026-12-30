import { afterAll, afterEach, beforeEach, expect, it } from 'bun:test';
import { foldSessionState, type StudioEvent } from '@studio/events';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { canonicalPath, setCanonicalPathMapper } from '../lib/canonical-path.js';
import { readWithoutJournal } from './checkpoint-reader.test-support.js';
import { EventLog } from './event-log.js';
import { TranscriptClient } from './transcript-client.js';
import type { TranscriptOperation, TranscriptRoots } from './transcript-protocol.js';
import { TranscriptStorage, transcriptFilePath } from './transcript-storage.js';
import { clearTranscript, flushTranscripts, forgetProjectTranscripts, readAllTranscripts, readTranscript, reopenProjectTranscripts, resetTranscriptCache, restoredTranscript, transcriptRootsComplete, writeTranscript } from './transcript.js';

let root: string;
let project: string;
const savedStateRoot = process.env['STUDIO_STATE_ROOT'];

afterAll(() => {
  if (savedStateRoot === undefined) delete process.env['STUDIO_STATE_ROOT'];
  else process.env['STUDIO_STATE_ROOT'] = savedStateRoot;
});

beforeEach(() => {
  resetTranscriptCache();
  root = mkdtempSync(join(tmpdir(), 'studio-transcript-'));
  process.env['STUDIO_STATE_ROOT'] = root;
  project = join(root, 'project');
  mkdirSync(project);
});

afterEach(() => resetTranscriptCache());

function rows(count: number): StudioEvent[] {
  return Array.from({ length: count }, (_, index) => ({ type: 'message.user', seq: index + 1, text: 'prompt' } as StudioEvent));
}

it('transcript lookups use the shared canonical cache and release its old identity on reset', () => {
  let resolutions = 0;
  const mapper = () => { resolutions += 1; return undefined; };
  setCanonicalPathMapper(mapper);
  try {
    readTranscript(project, 'claude');
    readTranscript(project, 'claude');
    expect(resolutions).toBe(2);
    setCanonicalPathMapper(mapper);
    readTranscript(project, 'claude');
    expect(resolutions).toBe(4);
  } finally { setCanonicalPathMapper(() => undefined); }
});

it('appending a streamed chunk reads only the unwritten suffix of a long session', async () => {
  const events = rows(8_192);
  let reads = 0;
  const source = new Proxy(events, { get(target, key, receiver) {
    if (typeof key === 'string' && /^\d+$/.test(key)) reads += 1;
    return Reflect.get(target, key, receiver) as unknown;
  } });
  writeTranscript(project, 'claude', source);
  await flushTranscripts();
  reads = 0;
  events.push({ ...rows(1)[0]!, seq: 8_193 });
  writeTranscript(project, 'claude', source);
  expect(reads).toBeLessThanOrEqual(3);
  await flushTranscripts();
});

it('opens a long chat and streams a reply to a new prompt without rereading the session', async () => {
  const saved = Array.from({ length: 20_000 }, (_, index) => ({
    type: 'message.user', turnId: 't1', seq: index + 1, eventId: `e${String(index + 1)}`, text: 'An earlier prompt.',
  } as StudioEvent));
  const log = new EventLog({ sessionId: 'long', cwd: project, emit: event => {
    if (log.isRestoringTranscript || event.type === 'text.delta' || event.type === 'thinking.delta') return;
    writeTranscript(project, 'claude', log.events);
  } });
  let reads = 0;
  Reflect.set(log, 'events', new Proxy(log.events, { get(target, key, receiver) {
    if (typeof key === 'string' && /^\d+$/.test(key)) reads += 1;
    return Reflect.get(target, key, receiver) as unknown;
  } }));
  log.restore(saved);
  log.push({ type: 'message.user', turnId: 't2', text: 'Now make the header bigger.' });
  log.push({ type: 'turn.started', turnId: 't2' });
  log.push({ type: 'text.start', blockId: 'reply' });
  for (let chunk = 0; chunk < 200; chunk += 1) log.push({ type: 'text.delta', blockId: 'reply', delta: 'a word. ' });
  log.push({ type: 'text.end', blockId: 'reply', text: '' });
  log.push({ type: 'turn.ended', turnId: 't2' });
  // One pass over the chat, not one per row and never its square: that froze a long session (ONL-3441).
  expect(reads).toBeLessThan(saved.length * 1.5);
  await flushTranscripts();
  resetTranscriptCache();
  const stored = readTranscript(project, 'claude');
  expect(stored).toHaveLength(saved.length + 5);
  expect(stored.filter(event => event.type === 'text.delta')).toEqual([]);
  expect(stored.find(event => event.type === 'text.end')).toMatchObject({ text: 'a word. '.repeat(200) });
  expect(stored.at(-5)).toMatchObject({ type: 'message.user', text: 'Now make the header bigger.' });
});

it('saves a prompt sent mid-reply beside the completed block, and no streamed chunk', async () => {
  const log = new EventLog({ sessionId: 'interjection', cwd: project, emit: event => {
    if (event.type !== 'text.delta' && event.type !== 'thinking.delta') writeTranscript(project, 'claude', log.events);
  } });
  log.push({ type: 'text.start', blockId: 'b1' });
  for (let index = 0; index < 100; index += 1) log.push({ type: 'text.delta', blockId: 'b1', delta: 'word ' });
  log.push({ type: 'message.user', turnId: 't1', text: 'Also widen the header.' });
  for (let index = 0; index < 100; index += 1) log.push({ type: 'text.delta', blockId: 'b1', delta: 'word ' });
  log.push({ type: 'text.end', blockId: 'b1', text: '' });
  await flushTranscripts();
  resetTranscriptCache();
  const saved = readTranscript(project, 'claude');
  expect(saved.map(event => event.type)).toEqual(['text.start', 'message.user', 'text.end']);
  expect(saved.at(-1)).toMatchObject({ text: 'word '.repeat(200) });
  expect(foldSessionState(saved).items).toEqual(foldSessionState(log.events).items);
});

it('resyncs after a worker gap without dropping the long session', async () => {
  const errors: string[] = [];
  const client = new TranscriptClient(root, new URL('./transcript-worker.ts', import.meta.url), error => errors.push(error));
  const events = rows(4_101);
  try {
    client.write(project, 'claude', events);
    await client.flush();
    const sync = Reflect.get(client, 'sync') as (operation: TranscriptOperation) => unknown;
    sync.call(client, { kind: 'clear', cwd: project, harness: 'claude' });
    events.push({ ...rows(1)[0]!, seq: 4_102 });
    client.write(project, 'claude', events);
    client.write(project, 'appserver', rows(2));
    await client.flush();
    expect(errors.some(error => error.includes('out of sequence'))).toBe(true);
    await client.release(project, 'claude', events);
    expect(client.read(project, 'claude')).toEqual(events);
    expect(client.read(project, 'appserver')).toEqual(rows(2));
  } finally { await client.close(); }
});

it('releases inactive snapshots and ignores stale writers and release completions', async () => {
  const client = new TranscriptClient(root, new URL('./transcript-worker.ts', import.meta.url), () => {});
  const old = rows(3);
  const fresh = rows(5);
  try {
    client.write(project, 'claude', old);
    const releasing = client.release(project, 'claude', old);
    client.write(project, 'claude', fresh);
    old.push(...rows(1));
    client.write(project, 'claude', old);
    await releasing;
    await client.flush();
    expect(client.read(project, 'claude')).toEqual(fresh);
    await client.release(project, 'claude', fresh);
    const snapshots = Reflect.get(client, 'snapshots') as Map<string, unknown>;
    expect(snapshots.size).toBe(0);
    client.all();
    expect(snapshots.size).toBe(0);
    expect(client.read(project, 'claude')).toEqual(fresh);
    expect(snapshots.size).toBe(0);
  } finally { await client.close(); }
});

it('rejects shutdown when only one resynced Project is acknowledged', async () => {
  const client = new TranscriptClient(root, new URL('./transcript-worker.ts', import.meta.url), () => {});
  const sibling = join(root, 'sibling');
  Reflect.set(client, 'start', () => undefined);
  Reflect.set(client, 'post', async () => ({}));
  client.write(project, 'claude', rows(1));
  client.write(sibling, 'claude', rows(1));
  await Promise.resolve();
  const snapshots = Reflect.get(client, 'snapshots') as Map<string, { cwd: string; phase: string; revision: number }>;
  for (const snapshot of snapshots.values()) snapshot.phase = 'resync';
  let flushes = 0;
  Reflect.set(client, 'post', async (operation: TranscriptOperation) => {
    if (operation.kind !== 'flush') return {};
    flushes += 1;
    if (flushes === 1) return {};
    const siblingOwner = [...snapshots.values()].find(snapshot => snapshot.cwd === sibling);
    return { [sibling]: siblingOwner?.revision };
  });
  await expect(client.close()).rejects.toThrow('not acknowledged');
  expect(client.status().pendingProjects).toBe(1);
  expect(client.rootsComplete()).toBe(false);
});

it('does not wait for a different Project written after a flush begins', async () => {
  const client = new TranscriptClient(root, new URL('./transcript-worker.ts', import.meta.url), () => {});
  const sibling = join(root, 'sibling');
  Reflect.set(client, 'start', () => undefined);
  Reflect.set(client, 'post', async () => ({}));
  client.write(project, 'claude', rows(1));
  let phase: 'waiting' | 'later-write' = 'waiting';
  Reflect.set(client, 'post', async (operation: TranscriptOperation) => {
    if (operation.kind !== 'flush') return {};
    if (phase === 'waiting') {
      phase = 'later-write';
      client.write(sibling, 'claude', rows(1));
      return { [project]: 1 };
    }
    return { [sibling]: 2 };
  });
  await client.flush();
  expect(client.status().pendingProjects).toBe(1);
  await client.close();
  expect(client.status().pendingProjects).toBe(0);
});

it('keeps inactive image references without retaining transcript snapshots or accepting stale inventories', async () => {
  const client = new TranscriptClient(root, new URL('./transcript-worker.ts', import.meta.url), () => {});
  const events = [{ ...rows(1)[0]!, attachments: [{ id: 'saved-image', mediaType: 'image/png' }] } as StudioEvent];
  try {
    client.write(project, 'claude', events);
    await client.release(project, 'claude', events);
    expect(client.imageRoots()).toEqual(['saved-image']);
    expect((Reflect.get(client, 'snapshots') as Map<string, unknown>).size).toBe(0);
    const version = Reflect.get(client, 'rootVersion') as number;
    const accept = Reflect.get(client, 'acceptRoots') as (roots: TranscriptRoots) => void;
    accept.call(client, { version: version - 1, imageRoots: [], rootsComplete: true });
    expect(client.imageRoots()).toEqual(['saved-image']);
    client.clear(project, 'claude');
    client.all();
    accept.call(client, { version, imageRoots: ['saved-image'], rootsComplete: true });
    expect(client.imageRoots()).toEqual([]);
  } finally { await client.close(); }
});

it('reopens both drawers without accepting a removed producer or losing a sibling', async () => {
  const sibling = join(root, 'sibling');
  mkdirSync(sibling);
  const stopped = rows(2);
  writeTranscript(project, 'claude', stopped);
  writeTranscript(sibling, 'claude', rows(4));
  forgetProjectTranscripts(project);
  reopenProjectTranscripts(project);
  writeTranscript(project, 'claude', rows(3));
  writeTranscript(project, 'appserver', rows(5));
  stopped.push(...rows(1));
  writeTranscript(project, 'claude', stopped);
  await flushTranscripts();
  expect(readTranscript(project, 'claude')).toHaveLength(3);
  expect(readTranscript(project, 'claude').at(-1)?.seq).toBe(3);
  expect(readTranscript(project, 'appserver')).toHaveLength(5);
  expect(readTranscript(sibling, 'claude')).toHaveLength(4);
  resetTranscriptCache();
  expect(readTranscript(project, 'claude')).toHaveLength(3);
  expect(readTranscript(project, 'claude').at(-1)?.seq).toBe(3);
  expect(readTranscript(project, 'appserver')).toHaveLength(5);
  expect(readTranscript(sibling, 'claude')).toHaveLength(4);
});

it('preserves both ends of a conversation beyond 4,000 events across synchronous reset', () => {
  writeTranscript(project, 'claude', rows(4_101));
  resetTranscriptCache();
  const saved = readTranscript(project, 'claude');
  expect(saved).toHaveLength(4_101);
  expect(saved[0]?.seq).toBe(1);
  expect(saved.at(-1)?.seq).toBe(4_101);
});

it('migrates old Projects and keeps both Harness drawers and unloaded image roots', async () => {
  const other = join(root, 'unloaded');
  mkdirSync(other);
  writeFileSync(join(root, 'transcripts.json'), JSON.stringify({ version: 2, data: { byWorkspace: {
    [`${canonicalPath(project)}::claude`]: rows(2),
    [`${canonicalPath(project)}::appserver`]: rows(3),
    [`${canonicalPath(other)}::claude`]: rows(4),
  } } }));
  expect(readTranscript(project, 'claude')).toHaveLength(2);
  expect(readTranscript(project, 'appserver')).toHaveLength(3);
  expect(readAllTranscripts()[`${canonicalPath(other)}::claude`]).toHaveLength(4);
  await clearTranscript(project, 'claude');
  resetTranscriptCache();
  expect(readTranscript(project, 'claude')).toEqual([]);
  expect(readTranscript(project, 'appserver')).toHaveLength(3);
});

it('leaves future shared source bytes unchanged on reads, saves, clear and reset', async () => {
  const source = join(root, 'transcripts.json');
  const bytes = '{"version":99,"data":{"byWorkspace":{}}}\n';
  writeFileSync(source, bytes);
  expect(readTranscript(project, 'claude')).toEqual([]);
  expect(transcriptRootsComplete()).toBe(false);
  writeTranscript(project, 'claude', rows(2));
  await clearTranscript(project, 'claude');
  resetTranscriptCache();
  expect(readFileSync(source, 'utf8')).toBe(bytes);
});

it('keeps a prompt sent mid-reply when nothing ever ends that reply', async () => {
  const log = new EventLog({ sessionId: 'killed', cwd: project, emit: event => {
    if (event.type !== 'text.delta' && event.type !== 'thinking.delta') writeTranscript(project, 'claude', log.events, log.storedRows);
  } });
  log.push({ type: 'turn.started', turnId: 't1' });
  log.push({ type: 'text.start', blockId: 'b1' });
  for (let index = 0; index < 50; index += 1) log.push({ type: 'text.delta', blockId: 'b1', delta: 'word ' });
  log.push({ type: 'message.user', turnId: 't1', text: 'Also widen the header.' });
  for (let index = 0; index < 50; index += 1) log.push({ type: 'text.delta', blockId: 'b1', delta: 'word ' });
  // Everything durable by now: the reply never ends, because the app goes away here.
  await flushTranscripts();
  resetTranscriptCache();
  const saved = readTranscript(project, 'claude');
  expect(saved.find(event => event.type === 'message.user')).toMatchObject({ text: 'Also widen the header.' });
  expect(saved.filter(event => event.type === 'text.delta')).toEqual([]);
  expect(saved.map(event => event.type)).toEqual(['turn.started', 'text.start', 'message.user', 'text.end']);
  expect(saved.at(-1)).toMatchObject({ type: 'text.end', text: 'word '.repeat(50) });
  expect(foldSessionState(saved).items.map(item => item.kind)).toEqual(['assistant-text', 'user']);
});

it('hands a force-quit chat to a build that reads only the checkpoint', async () => {
  const path = transcriptFilePath(root, canonicalPath(project));
  const log = new EventLog({ sessionId: 'killed', cwd: project, emit: event => {
    if (event.type !== 'text.delta' && event.type !== 'thinking.delta') writeTranscript(project, 'claude', log.events, log.storedRows);
  } });
  log.push({ type: 'turn.started', turnId: 't1' });
  log.push({ type: 'message.user', turnId: 't1', text: 'Make the header sticky.' });
  log.push({ type: 'text.start', blockId: 'b1' });
  for (let index = 0; index < 50; index += 1) log.push({ type: 'text.delta', blockId: 'b1', delta: 'word ' });
  log.push({ type: 'text.end', blockId: 'b1', text: '' });
  log.push({ type: 'tool.start', toolCallId: 'c1', name: 'Edit', kind: 'edit', title: 'Edit', status: 'in_progress', input: { file_path: join(project, 'header.tsx') }, source: 'assistant' });
  log.push({ type: 'tool.end', toolCallId: 'c1', status: 'completed', result: 'one line changed' });
  log.push({ type: 'message.user', turnId: 't2', text: 'And the footer.' });
  log.push({ type: 'text.start', blockId: 'b2' });
  for (let index = 0; index < 50; index += 1) log.push({ type: 'text.delta', blockId: 'b2', delta: 'more ' });
  // Acknowledged, and then the app is killed: no clean quit, with a reply still streaming.
  await flushTranscripts();

  const seen = readWithoutJournal(path);
  // Every row that finished, and none of the open block's chunks: those were never durable.
  expect(seen.map(event => event.type)).toEqual([
    'turn.started', 'message.user', 'text.start', 'text.end', 'tool.start', 'tool.end', 'message.user',
  ]);
  expect(seen.filter(event => event.type === 'text.delta')).toEqual([]);
  expect(seen.at(3)).toMatchObject({ type: 'text.end', text: 'word '.repeat(50) });
  expect(seen.at(-1)).toMatchObject({ type: 'message.user', text: 'And the footer.' });
  expect(foldSessionState(seen).items.map(item => item.kind)).toEqual(['user', 'assistant-text', 'tools', 'user']);
});

it('appends to the chat a launch opened instead of rewriting it', async () => {
  const path = transcriptFilePath(root, canonicalPath(project));
  const first = new EventLog({ sessionId: 'first', cwd: project, emit: event => {
    if (event.type !== 'text.delta') writeTranscript(project, 'claude', first.events, first.storedRows);
  } });
  for (let turn = 1; turn <= 20; turn += 1) {
    first.push({ type: 'message.user', turnId: `t${String(turn)}`, text: 'An earlier prompt.' });
    first.push({ type: 'text.start', blockId: `b${String(turn)}` });
    first.push({ type: 'text.delta', blockId: `b${String(turn)}`, delta: 'An earlier answer. ' });
    first.push({ type: 'text.end', blockId: `b${String(turn)}`, text: '' });
    first.push({ type: 'turn.ended', turnId: `t${String(turn)}` });
  }
  await flushTranscripts();
  // A clean quit folds the journal into the checkpoint, so the whole chat is in the one file.
  resetTranscriptCache();
  expect(existsSync(`${path}l`)).toBe(false);
  const restored = await restoredTranscript(project, 'claude');
  expect(restored).toHaveLength(80);
  const checkpoint = readFileSync(path, 'utf8');

  const second = new EventLog({ sessionId: 'second', cwd: project, emit: event => {
    if (second.isRestoringTranscript || event.type === 'text.delta') return;
    writeTranscript(project, 'claude', second.events, second.storedRows);
  } });
  second.restore(restored);
  expect(second.storedRows).toBe(restored.length);
  // The save a restore makes, the way the open does it.
  writeTranscript(project, 'claude', second.events, second.storedRows);
  await flushTranscripts();
  // Opening the chat rewrote nothing: the saved file is byte for byte what the launch read.
  expect(readFileSync(path, 'utf8')).toBe(checkpoint);
  second.push({ type: 'message.user', turnId: 't21', text: 'One more change.' });
  await flushTranscripts();
  resetTranscriptCache();
  const saved = readTranscript(project, 'claude');
  expect(saved).toHaveLength(81);
  expect(saved.at(-1)).toMatchObject({ type: 'message.user', text: 'One more change.' });
  // The rows the launch read are the rows still saved, stamps included: nothing was written over them.
  expect(saved.slice(0, 80)).toEqual(restored);
});

it('folds a chat saved in the old format off the thread the chat runs on', async () => {
  const path = transcriptFilePath(root, canonicalPath(project));
  const old: StudioEvent[] = [];
  const add = (event: Record<string, unknown>): void => {
    old.push({ sessionId: 'old', seq: old.length + 1, eventId: `e${String(old.length + 1)}`, ts: old.length + 1, ...event } as unknown as StudioEvent);
  };
  for (let turn = 1; turn <= 40; turn += 1) {
    add({ type: 'message.user', turnId: `t${String(turn)}`, text: 'An earlier prompt.' });
    add({ type: 'text.start', blockId: `b${String(turn)}` });
    for (let chunk = 0; chunk < 100; chunk += 1) add({ type: 'text.delta', blockId: `b${String(turn)}`, delta: 'word ' });
    add({ type: 'text.end', blockId: `b${String(turn)}`, text: '' });
  }
  mkdirSync(join(root, 'transcripts'), { recursive: true });
  writeFileSync(path, `${JSON.stringify({ version: 1, data: { cwd: canonicalPath(project), byHarness: { claude: old } } })}\n`);

  const restored = await restoredTranscript(project, 'claude');
  expect(old).toHaveLength(40 * 103);
  expect(restored).toHaveLength(120);
  expect(restored.filter(event => event.type === 'text.delta')).toEqual([]);
  expect(restored.find(event => event.type === 'text.end')).toMatchObject({ text: 'word '.repeat(100) });
  const log = new EventLog({ sessionId: 'updated', cwd: project, emit: event => {
    if (log.isRestoringTranscript || event.type === 'text.delta') return;
    writeTranscript(project, 'claude', log.events, log.storedRows);
  } });
  log.restore(restored);
  // Nothing left to convert on this thread: the rows arrived folded, so the next save appends.
  expect(log.storedRows).toBe(restored.length);
  log.push({ type: 'message.user', turnId: 't41', text: 'One more change.' });
  await flushTranscripts();
  resetTranscriptCache();
  expect(readTranscript(project, 'claude')).toHaveLength(121);
  expect((JSON.parse(readFileSync(path, 'utf8')) as { version: number }).version).toBe(1);
  expect(new TranscriptStorage(root).read(canonicalPath(project), 'claude')).toHaveLength(121);
});

it('reports a chat it could not read instead of passing it off as empty', async () => {
  const errors: string[] = [];
  mkdirSync(join(root, 'transcripts'), { recursive: true });
  const path = transcriptFilePath(root, canonicalPath(project));
  writeFileSync(path, JSON.stringify({ version: 99, data: { cwd: canonicalPath(project), byHarness: {} } }));
  const client = new TranscriptClient(root, new URL('./transcript-worker.ts', import.meta.url), error => errors.push(error));
  try {
    await expect(client.readRestore(canonicalPath(project), 'claude')).rejects.toThrow('newer');
    expect(errors.some(error => error.includes('newer'))).toBe(true);
    expect(client.status().readOnlyProjects).toEqual([canonicalPath(project)]);
  } finally { await client.close().catch(() => undefined); }
});

const realWorker = new URL('./transcript-worker.ts', import.meta.url);
/** The real worker with `setup` run first; `deaths` counts them so far, across the workers of one test. */
function rigged(setup: string): URL {
  const path = join(root, 'rigged.mjs');
  writeFileSync(path, `
    import { existsSync, readFileSync, writeFileSync } from 'node:fs';
    import { parentPort } from 'node:worker_threads';
    import { TranscriptStorage } from ${JSON.stringify(new URL('./transcript-storage.ts', import.meta.url).href)};
    const count = ${JSON.stringify(join(root, 'deaths'))};
    const deaths = existsSync(count) ? Number(readFileSync(count, 'utf8')) : 0;
    const die = () => { writeFileSync(count, String(deaths + 1)); process.exit(1); };
    const before = (method, check) => {
      const real = TranscriptStorage.prototype[method];
      TranscriptStorage.prototype[method] = function (...args) { if (check(...args)) die(); return real.apply(this, args); };
    };
    ${setup}
    await import(${JSON.stringify(realWorker.href)});
  `);
  return pathToFileURL(path);
}
const deaths = (): number => Number(readFileSync(join(root, 'deaths'), 'utf8'));

function otherProject(): string {
  const path = join(root, 'other');
  mkdirSync(path);
  return canonicalPath(path);
}

async function saveChat(cwd: string, saved: StudioEvent[]): Promise<string> {
  const client = new TranscriptClient(root, realWorker, error => { throw new Error(error); });
  client.write(cwd, 'claude', saved);
  await client.close();
  return transcriptFilePath(root, cwd);
}

it('loads a chat whose first read went down with the worker', async () => {
  const cwd = canonicalPath(project);
  await saveChat(cwd, rows(3));
  const client = new TranscriptClient(root, rigged(`before('read', () => deaths === 0);`), () => {});
  try { expect(await client.readRestore(cwd, 'claude')).toEqual(rows(3)); }
  finally { await client.close(); }
  expect(deaths()).toBe(1);
});

it('loads a healthy chat opened beside one that kills the worker every time it is read', async () => {
  const cwd = canonicalPath(project);
  const healthy = otherProject();
  const path = await saveChat(cwd, rows(3));
  const bytes = readFileSync(path, 'utf8');
  await saveChat(healthy, rows(2));
  const client = new TranscriptClient(root, rigged(`before('read', cwd => cwd === ${JSON.stringify(cwd)});`), () => {});
  try {
    const [bad, good] = await Promise.allSettled([client.readRestore(cwd, 'claude'), client.readRestore(healthy, 'claude')]);
    expect(bad.status).toBe('rejected');
    expect(good).toEqual({ status: 'fulfilled', value: rows(2) });
  } finally { await client.close(); }
  expect(readFileSync(path, 'utf8')).toBe(bytes);
});

it('loads a healthy chat while another chat’s unsaved rows kill every worker they are sent to', async () => {
  const cwd = canonicalPath(project);
  const healthy = otherProject();
  await saveChat(healthy, rows(2));
  const died = Promise.withResolvers<string>();
  const client = new TranscriptClient(root, rigged(`before('patch', cwd => cwd === ${JSON.stringify(cwd)});`), error => died.resolve(error));
  try {
    client.write(cwd, 'claude', rows(3));
    expect(await died.promise).toContain('exited');
    expect(await client.readRestore(healthy, 'claude')).toEqual(rows(2));
  } finally { await client.close().catch(() => undefined); }
});

it('loads a healthy chat when the worker cannot finish starting', async () => {
  const cwd = canonicalPath(project);
  await saveChat(cwd, rows(2));
  const client = new TranscriptClient(root, rigged(`before('migrate', () => true);`), () => {});
  try { expect(await client.readRestore(cwd, 'claude')).toEqual(rows(2)); }
  finally { await client.close().catch(() => undefined); }
});

it('keeps rows only the journal holds when the load is retried beside an old shared file', async () => {
  const cwd = canonicalPath(project);
  const path = await saveChat(cwd, rows(3));
  const { data } = JSON.parse(readFileSync(path, 'utf8')) as { data: { journalId: string } };
  const late = { type: 'message.user', seq: 9, turnId: 't9', text: 'Only in the journal.', eventId: 'e9', ts: 9 } as StudioEvent;
  appendFileSync(`${path}l`, `${JSON.stringify({ version: 1, cwd, journalId: data.journalId, harness: 'claude', start: 3, events: [late] })}\n`);
  writeFileSync(join(root, 'transcripts.json'), JSON.stringify({ version: 2, data: { byWorkspace: { [`${cwd}::claude`]: rows(3), '/gone::nonsense': [] } } }));
  const client = new TranscriptClient(root, rigged(`before('read', () => deaths === 0);`), () => {});
  try {
    const opened = await client.readRestore(cwd, 'claude');
    expect(opened.map(event => 'text' in event ? event.text : '')).toEqual(['prompt', 'prompt', 'prompt', 'Only in the journal.']);
    client.write(cwd, 'claude', [...opened, { ...late, seq: 10, turnId: 't10', eventId: 'e10', text: 'And one more.' } as StudioEvent]);
    await client.flush();
  } finally { await client.close(); }
  expect((await restoredTranscript(project, 'claude')).slice(-2).map(event => 'text' in event ? event.text : '')).toEqual(['Only in the journal.', 'And one more.']);
});

it('loads a chat still in the old shared file on the first question a worker answers', async () => {
  const cwd = canonicalPath(project);
  writeFileSync(join(root, 'transcripts.json'), JSON.stringify({ version: 2, data: { byWorkspace: { [`${cwd}::claude`]: rows(3) } } }));
  const client = new TranscriptClient(root, realWorker, () => {});
  try { expect(await client.readRestore(cwd, 'claude')).toEqual(rows(3)); }
  finally { await client.close(); }
});

it.each(['claude', 'appserver'] as const)('loads a chat the old shared file keeps under a name its folder no longer has (%s)', async (harness) => {
  const cwd = canonicalPath(project);
  symlinkSync(cwd, join(root, 'old-name'));
  writeFileSync(join(root, 'transcripts.json'), JSON.stringify({ version: 2, data: { byWorkspace: { [`${join(root, 'old-name')}::${harness}`]: rows(3) } } }));
  const client = new TranscriptClient(root, realWorker, () => {});
  try { expect(await client.readRestore(cwd, harness)).toEqual(rows(3)); }
  finally { await client.close(); }
});

it('leaves rows it missed in the old shared file, and saves over neither chat', async () => {
  const cwd = canonicalPath(project);
  const said = (text: string, seq: number): StudioEvent => ({ type: 'message.user', turnId: `t${String(seq)}`, eventId: `e${String(seq)}`, seq, ts: seq, text }) as StudioEvent;
  const texts = (events: StudioEvent[]) => events.map(event => 'text' in event ? event.text : '');
  await saveChat(cwd, [said('own', 1)]);
  symlinkSync(cwd, join(root, 'old-name'));
  writeFileSync(join(root, 'transcripts.json'), JSON.stringify({ version: 2, data: { byWorkspace: { [`${join(root, 'old-name')}::claude`]: [said('missed', 1)] } } }));
  const client = new TranscriptClient(root, rigged(`before('migrate', () => deaths === 0);`), () => {});
  try {
    const restored = await client.readRestore(cwd, 'claude');
    expect(texts(restored)).toEqual(['own']);
    client.write(cwd, 'claude', [...restored, said('today', 2)], restored.length);
    await client.flush();
  } finally { await client.close(); }
  expect(texts(await restoredTranscript(project, 'claude'))).toEqual(['own', 'today']);
  expect(readFileSync(join(root, 'transcripts.json'), 'utf8')).toContain('missed');
});

it('keeps a chat it could not tell was in the old shared file, through a message typed in its place', async () => {
  const cwd = canonicalPath(project);
  const said = (text: string): StudioEvent => ({ type: 'message.user', turnId: 't1', eventId: 'e1', seq: 1, ts: 1, text }) as StudioEvent;
  symlinkSync(cwd, join(root, 'old-name'));
  writeFileSync(join(root, 'transcripts.json'), JSON.stringify({ version: 2, data: { byWorkspace: { [`${join(root, 'old-name')}::claude`]: [said('missed')] } } }));
  const client = new TranscriptClient(root, rigged(`before('migrate', () => deaths < 2);`), () => {});
  try {
    expect(await client.readRestore(cwd, 'claude')).toEqual([]);
    client.write(cwd, 'claude', [said('today')]);
    await client.flush();
  } finally { await client.close(); }
  expect((await restoredTranscript(project, 'claude')).map(event => 'text' in event ? event.text : '')).toEqual(['today']);
  expect(readFileSync(join(root, 'transcripts.json'), 'utf8')).toContain('missed');
});

it('opens empty when the worker is down and nothing was ever saved there', async () => {
  const cwd = canonicalPath(project);
  const client = new TranscriptClient(root, rigged(`before('read', () => true);`), () => {});
  try { expect(await client.readRestore(cwd, 'claude')).toEqual([]); }
  finally { await client.close().catch(() => undefined); }
});

it('leaves a damaged chat file where it is, then moves it aside whole when the person leaves it', async () => {
  const cwd = canonicalPath(project);
  const path = await saveChat(cwd, rows(3));
  const bytes = readFileSync(path, 'utf8').slice(0, -20);
  writeFileSync(path, bytes);
  const client = new TranscriptClient(root, realWorker, () => {});
  try {
    await expect(client.readRestore(cwd, 'claude')).rejects.toThrow();
    await expect(client.answered(cwd)).rejects.toThrow();
    expect(readFileSync(path, 'utf8')).toBe(bytes);
    await client.setAside(cwd);
    client.write(cwd, 'claude', rows(1));
  } finally { await client.close(); }
  expect(await restoredTranscript(project, 'claude')).toEqual(rows(1));
  const kept = readdirSync(join(root, 'transcripts')).filter(name => name.includes('.corrupt-'));
  expect(kept.map(name => readFileSync(join(root, 'transcripts', name), 'utf8'))).toEqual([bytes]);
  // Still counted, so the image sweep never takes what that chat shows.
  expect(transcriptRootsComplete()).toBe(false);
});

it('refuses a damaged chat opened after another has already loaded', async () => {
  const cwd = canonicalPath(project);
  const healthy = otherProject();
  await saveChat(healthy, rows(2));
  const path = await saveChat(cwd, rows(3));
  const bytes = readFileSync(path, 'utf8').slice(0, -20);
  writeFileSync(path, bytes);
  const client = new TranscriptClient(root, realWorker, () => {});
  try {
    expect(await client.readRestore(healthy, 'claude')).toEqual(rows(2));
    await client.flush();
    const [load] = await Promise.allSettled([client.readRestore(cwd, 'claude')]);
    expect(load.status).toBe('rejected');
  } finally { await client.close(); }
  expect(readFileSync(path, 'utf8')).toBe(bytes);
});

it('counts a journal with no chat file beside it as a saved chat, and moves it aside too', async () => {
  const cwd = canonicalPath(project);
  const path = await saveChat(cwd, rows(3));
  const { data } = JSON.parse(readFileSync(path, 'utf8')) as { data: { journalId: string } };
  const journal = `${JSON.stringify({ version: 1, cwd, journalId: data.journalId, harness: 'claude', start: 0, events: rows(1) })}\n`;
  writeFileSync(`${path}l`, journal);
  const chat = readFileSync(path, 'utf8');
  const kept = () => readdirSync(join(root, 'transcripts')).filter(name => name.includes('.corrupt-')).map(name => readFileSync(join(root, 'transcripts', name), 'utf8')).sort();
  const client = new TranscriptClient(root, rigged(`before('read', () => true);`), () => {});
  try {
    await client.setAside(cwd);
    expect(kept()).toEqual([chat, journal].sort());
    writeFileSync(`${path}l`, journal);
    const [load] = await Promise.allSettled([client.readRestore(cwd, 'claude')]);
    expect(load.status).toBe('rejected');
  } finally { await client.close().catch(() => undefined); }
});

it('saves again in a Project whose newer chat was set aside', async () => {
  const cwd = canonicalPath(project);
  mkdirSync(join(root, 'transcripts'), { recursive: true });
  writeFileSync(transcriptFilePath(root, cwd), JSON.stringify({ version: 99, data: { cwd, byHarness: {} } }));
  const client = new TranscriptClient(root, realWorker, () => {});
  try {
    const [load] = await Promise.allSettled([client.readRestore(cwd, 'claude')]);
    expect(load.status).toBe('rejected');
    await client.setAside(cwd);
    expect(client.status().readOnlyProjects).toEqual([]);
  } finally { await client.close(); }
});

it('starts clean after a chat the worker had since loaded is set aside', async () => {
  const cwd = canonicalPath(project);
  await saveChat(cwd, rows(3));
  const client = new TranscriptClient(root, realWorker, () => {});
  try {
    await client.readRestore(cwd, 'claude');
    await client.setAside(cwd);
    expect(await client.readRestore(cwd, 'claude')).toEqual([]);
  } finally { await client.close(); }
});

it('saves a session that opened before it restored, leading row and all', async () => {
  const client = new TranscriptClient(root, new URL('./transcript-worker.ts', import.meta.url), error => { throw new Error(error); });
  try {
    client.write(project, 'claude', rows(3));
    await client.flush();
    const restored = await client.readRestore(project, 'claude');
    const log = new EventLog({ sessionId: 'reopened', cwd: project, emit: () => {} });
    // A prompt typed during startup sits above the conversation it continues (ONL-2925).
    log.push({ type: 'message.user', turnId: 't1', text: 'Carry on where we left off.' });
    log.restore(restored);
    // The saved rows are no longer this session's leading rows, so the save rewrites rather than appends.
    expect(log.storedRows).toBe(0);
    client.write(project, 'claude', log.events, log.storedRows);
    await client.flush();
    const saved = client.read(project, 'claude');
    expect(saved).toHaveLength(log.events.length);
    expect(saved[0]).toMatchObject({ type: 'message.user', text: 'Carry on where we left off.' });
  } finally { await client.close(); }
});
