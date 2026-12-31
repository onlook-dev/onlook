import { afterAll, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { foldSessionState, type StudioEvent } from '@studio/events';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cleanupTempFixtures, makeStateRoot } from '@studio/fixtures';
import { canonicalPath } from '../lib/canonical-path.js';
import * as stateFiles from '../state/file.js';
import * as journalFiles from './transcript-journal.js';
import { readWithoutJournal } from './checkpoint-reader.test-support.js';
import { sweepStoredImages } from '../images/gc-worker.js';
import { readWith253 } from './journal-reader.test-support.js';
import { FOLD_AT_QUIT_BYTES, TranscriptStorage, transcriptFilePath } from './transcript-storage.js';

let root: string;
let project: string;
let other: string;

beforeEach(() => {
  root = canonicalPath(makeStateRoot({ name: 'transcript-storage' }));
  project = canonicalPath(join(root, 'project'));
  other = canonicalPath(join(root, 'other'));
});

afterAll(() => cleanupTempFixtures());

function rows(count: number): StudioEvent[] {
  return Array.from({ length: count }, (_, index) => ({ type: 'message.user', seq: index + 1, text: `prompt ${String(index)}` } as StudioEvent));
}

function setAside(): string[] {
  const directory = join(root, 'transcripts');
  return readdirSync(directory).filter(name => name.includes('.corrupt-')).map(name => readFileSync(join(directory, name), 'utf8'));
}

it.each(['claude', 'appserver'] as const)('keeps project definitions out of saved %s transcripts', (harness) => {
  const path = transcriptFilePath(root, project);
  const secrets = ['project-option-fixture', 'project-env-fixture', 'tools.example.test'];
  const metadata = { fingerprint: 'fixture-definition', enabled: false, supported: true };
  const event = { type: 'session.settings', sessionId: 'fixture-session', eventId: 'fixture-event-1', ts: 1, seq: 1, connectors: { servers: [
    { id: 'project-local', name: 'Local tools', state: 'off', project: { ...metadata, definition: { kind: 'command', command: 'node', args: [secrets[0]!], environment: [{ name: 'PALETTE', value: secrets[1]! }] } } },
    { id: 'project-remote', name: 'Remote tools', state: 'off', project: { ...metadata, host: secrets[2], definition: { kind: 'url', url: `https://${secrets[2]}/mcp`, headers: ['Authorization'] } } },
  ] } } satisfies StudioEvent;
  const storage = new TranscriptStorage(root);
  storage.patch(project, harness, 0, [event], 1);
  storage.flush();
  for (const file of [path, `${path}l`]) {
    if (existsSync(file)) for (const secret of secrets) expect(readFileSync(file, 'utf8')).not.toContain(secret);
  }
  expect(JSON.stringify(event)).toContain(secrets[1]!);
  const redacted = { ...event, connectors: { servers: event.connectors!.servers.map((server) => ({ ...server, project: metadata })) } };
  expect(new TranscriptStorage(root).read(project, harness)).toEqual([redacted]);

  const journalId = 'fixture-journal';
  writeFileSync(path, JSON.stringify({ version: 1, data: { cwd: project, journalId, byHarness: { [harness]: [event] } } }));
  const next = { eventId: 'fixture-event-2', seq: 2 };
  writeFileSync(`${path}l`, `${JSON.stringify({ version: 1, cwd: project, journalId, harness, start: 1, events: [{ ...event, ...next }] })}\n`);
  expect(new TranscriptStorage(root).read(project, harness)).toEqual([redacted, { ...redacted, ...next }]);
  expect(existsSync(`${path}l`)).toBe(false);
  for (const secret of secrets) expect(readFileSync(path, 'utf8')).not.toContain(secret);
});

it('migrates Sample attachments in a legacy checkpoint and its journal without changing the restored chat', () => {
  const path = transcriptFilePath(root, project);
  const loadFixture = (name: string): string => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8')
    .replace('"PROJECT_PATH"', () => JSON.stringify(project));
  const checkpoint = loadFixture('legacy-sample-checkpoint.json');
  const journal = loadFixture('legacy-sample-checkpoint.jsonl');
  mkdirSync(join(root, 'transcripts'), { recursive: true });
  writeFileSync(path, checkpoint);
  writeFileSync(`${path}l`, journal);
  const original = (JSON.parse(checkpoint) as { data: { byHarness: Record<'claude' | 'appserver', StudioEvent[]> } }).data.byHarness;
  const tail = (JSON.parse(journal) as { events: StudioEvent[] }).events;
  const expected = [...original.claude, ...tail];

  const storage = new TranscriptStorage(root);
  expect(storage.read(project, 'claude')).toEqual(expected);
  expect(storage.read(project, 'appserver')).toEqual(original.appserver);
  expect(storage.roots()).toEqual(['aaaaaaaaaaaa-1']);
  expect(existsSync(`${path}l`)).toBe(false);
  const migrated = readFileSync(path, 'utf8');
  expect(migrated).not.toContain('"artifactId"');
  const saved = JSON.parse(migrated) as { version: number; data: { journalId: string; byHarness: unknown } };
  expect(saved.version).toBe(1);
  expect(saved.data.byHarness).toMatchObject({ claude: [
    { attachments: [{ kind: 'sample', sampleId: 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa', pagePath: 'pages/cart.html' }, { id: 'aaaaaaaaaaaa-1' }] },
    { attachments: [{ kind: 'sample', sampleId: 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb' }] },
  ], appserver: original.appserver });
  const inode = statSync(path).ino;
  expect(new TranscriptStorage(root).read(project, 'claude')).toEqual(expected);
  expect(statSync(path).ino).toBe(inode);

  const appended = { ...tail[0]!, eventId: 'next', seq: 3 };
  journalFiles.appendJournal(`${path}l`, 0, { cwd: project, journalId: saved.data.journalId, harness: 'claude', start: 2, events: [appended] });
  const freshJournal = readFileSync(`${path}l`, 'utf8');
  expect(JSON.parse(freshJournal)).toMatchObject({ events: [{ attachments: [{ kind: 'sample', sampleId: 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb' }] }] });
  expect(freshJournal).not.toContain('"artifactId"');
  expect(new TranscriptStorage(root).read(project, 'claude')).toEqual([...expected, appended]);
});

it('keeps the saved chat one copy however many times it is reopened', () => {
  const journal = `${transcriptFilePath(root, project)}l`;
  const saved = rows(200);
  const sizes: number[] = [];
  for (let launch = 0; launch < 4; launch += 1) {
    const storage = new TranscriptStorage(root);
    // A relaunch restores the chat into a fresh session, which rewrites the whole drawer.
    storage.patch(project, 'claude', 0, saved.map(row => ({ ...row })), launch + 1);
    storage.flush();
    expect(new TranscriptStorage(root).read(project, 'claude')).toEqual(saved);
    sizes.push(statSync(transcriptFilePath(root, project)).size + (existsSync(journal) ? statSync(journal).size : 0));
  }
  expect(sizes.every(size => size < sizes[0]! * 3)).toBe(true);
  expect(sizes.at(-1)).toBeLessThanOrEqual(sizes[1]!);
});

it('answers which saved chats an agent answered in without handing the chats over', () => {
  const storage = new TranscriptStorage(root);
  storage.patch(project, 'claude', 0, rows(2), 1);
  storage.patch(project, 'appserver', 0, [
    { type: 'message.user', seq: 1, turnId: 't1', text: 'a prompt nobody answered' },
  ] as StudioEvent[], 2);
  storage.flush();
  // One answer, however long the chats are: reading them to find out is what held the window (ONL-3441).
  expect(new TranscriptStorage(root).answered(project)).toEqual([]);
  storage.patch(project, 'appserver', 1, [
    { type: 'text.start', seq: 2, blockId: 'b1' },
    { type: 'text.end', seq: 3, blockId: 'b1', text: 'an answer' },
  ] as StudioEvent[], 3);
  storage.patch(project, 'claude', 2, [
    { type: 'tool.start', seq: 3, toolCallId: 'c1', name: 'Read', kind: 'read', status: 'in_progress', input: {}, source: 'assistant' },
  ] as StudioEvent[], 4);
  storage.flush();
  expect(new TranscriptStorage(root).answered(project)).toEqual(['claude', 'appserver']);
  expect(new TranscriptStorage(root).answered(other)).toEqual([]);
});

it('keeps the checkpointed chat when the journal beside it cannot be read', () => {
  const journal = `${transcriptFilePath(root, project)}l`;
  const first = new TranscriptStorage(root);
  first.patch(project, 'claude', 0, rows(3), 1);
  first.flush();
  first.settle();
  writeFileSync(journal, 'not a transcript journal\n');
  const restarted = new TranscriptStorage(root);
  expect(restarted.read(project, 'claude')).toEqual(rows(3));
  expect(readFileSync(journal, 'utf8')).toBe('');
  expect(readdirSync(join(root, 'transcripts')).some(name => name.includes('.corrupt-'))).toBe(true);
  restarted.patch(project, 'claude', 3, rows(1), 4);
  restarted.flush();
  expect(new TranscriptStorage(root).read(project, 'claude')).toEqual([...rows(3), ...rows(1)]);
});

it('takes a cleared chat out of the saved file, not only out of the chat', () => {
  const storage = new TranscriptStorage(root);
  storage.patch(project, 'claude', 0, [{ type: 'message.user', seq: 1, turnId: 't1', text: 'A line only this chat had.' } as StudioEvent], 1);
  storage.flush();
  storage.settle();
  expect(readFileSync(transcriptFilePath(root, project), 'utf8')).toContain('A line only this chat had.');
  storage.clear(project, 'claude');
  expect(new TranscriptStorage(root).read(project, 'claude')).toEqual([]);
  const files = readdirSync(join(root, 'transcripts')).map(name => readFileSync(join(root, 'transcripts', name), 'utf8'));
  expect(files.some(content => content.includes('A line only this chat had.'))).toBe(false);
});

it('leaves the other chat whole in the saved file when one of them is cleared', () => {
  const path = transcriptFilePath(root, project);
  const storage = new TranscriptStorage(root);
  storage.patch(project, 'appserver', 0, rows(2), 1);
  storage.patch(project, 'claude', 0, rows(1), 2);
  storage.flush();
  // Completed rows no save has appended a record for yet.
  storage.patch(project, 'appserver', 2, rows(2), 3);
  storage.clear(project, 'claude');
  // The clear rewrites the one file both chats live in, and takes the journal with it, so it carries
  // the other chat as it stands rather than as its last record left it (ONL-3441).
  expect(readWithoutJournal(path, 'appserver')).toEqual([...rows(2), ...rows(2)]);
  expect(new TranscriptStorage(root).read(project, 'appserver')).toEqual([...rows(2), ...rows(2)]);
  expect(new TranscriptStorage(root).read(project, 'claude')).toEqual([]);
});

for (const operation of ['append', 'clear'] as const) {
  it(`earns a journal epoch before its first ${operation} record, and the saved file stays readable without one`, () => {
    const path = transcriptFilePath(root, project);
    const byHarness = { claude: rows(2), appserver: rows(3) };
    stateFiles.writeStateFile(path, 1, { cwd: project, byHarness });
    expect(existsSync(join(root, 'transcripts.json'))).toBe(false);
    const storage = new TranscriptStorage(root);
    if (operation === 'append') {
      storage.patch(project, 'claude', 2, rows(1), 1);
      storage.patch(project, 'appserver', 3, rows(1), 2);
      storage.flush();
      storage.settle();
    } else storage.clear(project, 'claude');
    const file = stateFiles.readStateFile(path, 1) as { kind: string; data: { journalId?: string } };
    expect(file.kind).toBe('data');
    expect(typeof file.data.journalId).toBe('string');
    expect(readWithoutJournal(path, 'appserver')).toEqual(operation === 'append' ? [...rows(3), ...rows(1)] : rows(3));
    const restarted = new TranscriptStorage(root);
    expect(restarted.read(project, 'claude')).toEqual(operation === 'append' ? [...rows(2), ...rows(1)] : []);
    expect(restarted.read(project, 'appserver')).toEqual(operation === 'append' ? [...rows(3), ...rows(1)] : rows(3));
    restarted.patch(project, 'claude', operation === 'append' ? 3 : 0, rows(1), 3);
    restarted.flush();
    expect(new TranscriptStorage(root).read(project, 'claude')).toHaveLength(operation === 'append' ? 4 : 1);
  });

  for (const resume of ['retry', 'restart'] as const) {
    it(`preserves both drawers across an interrupted ${operation} record and ${resume}`, () => {
      const path = transcriptFilePath(root, project);
      const journalId = 'previous-epoch';
      stateFiles.writeStateFile(path, 1, { cwd: project, journalId, byHarness: { claude: rows(2), appserver: rows(3) } });
      const records = [
        { harness: 'claude', start: 2, events: rows(1) },
        { harness: 'appserver', start: 3, events: rows(1) },
        { harness: 'appserver', start: 0, events: [] },
        { harness: 'appserver', start: 0, events: rows(1) },
      ];
      const journal = records.map(record => JSON.stringify({ version: 1, cwd: project, journalId, ...record })).join('\n') + '\n';
      writeFileSync(`${path}l`, journal);
      const checkpoint = readFileSync(path, 'utf8');
      const storage = new TranscriptStorage(root);
      if (operation === 'append') storage.patch(project, 'claude', 3, rows(1), 1);
      const interrupted = spyOn(journalFiles, 'appendJournal').mockImplementationOnce(() => {
        throw new Error('interrupted before journal append');
      });
      try {
        expect(() => operation === 'append' ? storage.flush() : storage.clear(project, 'claude')).toThrow('interrupted before journal append');
      } finally {
        interrupted.mockRestore();
      }
      // An epoch the file already names is not rewritten, so neither file moved.
      expect(readFileSync(path, 'utf8')).toBe(checkpoint);
      expect(readFileSync(`${path}l`, 'utf8')).toBe(journal);
      const reopened = new TranscriptStorage(root);
      expect(reopened.read(project, 'claude')).toEqual([...rows(2), ...rows(1)]);
      expect(reopened.read(project, 'appserver')).toEqual(rows(1));
      const writer = resume === 'restart' ? reopened : storage;
      if (operation === 'append') {
        if (resume === 'restart') writer.patch(project, 'claude', 3, rows(1), 1);
        writer.flush();
      } else writer.clear(project, 'claude');
      const restored = new TranscriptStorage(root);
      expect(restored.read(project, 'claude')).toEqual(operation === 'append' ? [...rows(2), ...rows(1), ...rows(1)] : []);
      expect(restored.read(project, 'appserver')).toEqual(rows(1));
    });
  }
}

it('keeps the records a build that ignores them left unread, and never replays them over its chat', () => {
  const path = transcriptFilePath(root, project);
  const first = new TranscriptStorage(root);
  first.patch(project, 'claude', 0, rows(3), 1);
  first.flush();
  const records = readFileSync(`${path}l`, 'utf8');
  // What that build leaves: its own rows in the main file, no epoch, the journal untouched.
  stateFiles.writeStateFile(path, 1, { cwd: project, byHarness: { claude: rows(4) } });
  const reopened = new TranscriptStorage(root);
  expect(reopened.read(project, 'claude')).toEqual(rows(4));
  reopened.patch(project, 'claude', 4, rows(1), 3);
  reopened.flush();
  expect(new TranscriptStorage(root).read(project, 'claude')).toEqual([...rows(4), ...rows(1)]);
  expect(setAside()).toEqual([records]);
  expect(reopened.rootsComplete()).toBe(false);
});

it('saves a small row to a long chat without reading or rewriting the rest of it', () => {
  const path = transcriptFilePath(root, project);
  const chat = rows(200).map((row) => ({ ...row, text: 'a line of the conversation. '.repeat(400) } as StudioEvent));
  const earlier = new TranscriptStorage(root);
  earlier.patch(project, 'claude', 0, chat, 1);
  earlier.flush();
  earlier.settle();

  const storage = new TranscriptStorage(root);
  expect(storage.read(project, 'claude')).toHaveLength(200);
  const saved = statSync(path);
  const reads = spyOn(stateFiles, 'readStateFile');
  try {
    storage.patch(project, 'claude', 200, rows(1), 2);
    expect(storage.flush()).toEqual({ [project]: 2 });
    expect(statSync(path).ino).toBe(saved.ino);
    expect(statSync(`${path}l`).size).toBeLessThan(saved.size / 100);
    expect(reads.mock.calls.filter(([file]) => file === path)).toEqual([]);
  } finally { reads.mockRestore(); }
  expect(new TranscriptStorage(root).read(project, 'claude')).toHaveLength(201);
});

it('hands a chat saved here to a build that reads only the checkpoint', () => {
  const path = transcriptFilePath(root, project);
  const conversation = [
    { type: 'message.user', seq: 1, turnId: 't1', text: 'make the header sticky' },
    { type: 'text.start', seq: 2, blockId: 'b1' },
    { type: 'text.delta', seq: 3, blockId: 'b1', delta: 'Done: ' },
    { type: 'text.delta', seq: 4, blockId: 'b1', delta: 'the header stays put.' },
    { type: 'text.end', seq: 5, blockId: 'b1', text: '' },
    { type: 'message.user', seq: 6, turnId: 't2', text: 'and the footer' },
  ] as StudioEvent[];
  const storage = new TranscriptStorage(root);
  storage.patch(project, 'claude', 0, conversation, 1);
  storage.flush();
  storage.settle();
  const seen = readWithoutJournal(path);
  expect(seen.map(event => event.type)).toEqual(['message.user', 'text.start', 'text.end', 'message.user']);
  expect(seen.at(1)).toMatchObject({ type: 'text.start' });
  expect(seen.at(2)).toMatchObject({ type: 'text.end', text: 'Done: the header stays put.' });
  expect(foldSessionState(seen.map((event, index) => ({ ...event, sessionId: 's', eventId: `e${String(index)}`, ts: index } as StudioEvent))).items)
    .toEqual(foldSessionState(storage.read(project, 'claude').map((event, index) => ({ ...event, sessionId: 's', eventId: `e${String(index)}`, ts: index } as StudioEvent))).items);
});

for (const chat of ['a new chat', 'an existing chat'] as const) {
  it(`hands ${chat} to 2.5.3 whole after a crash`, () => {
    const path = transcriptFilePath(root, project);
    const earlier = [
      { type: 'message.user', seq: 1, turnId: 't0', text: 'open the card' },
      { type: 'text.start', seq: 2, blockId: 'b0' },
      { type: 'text.end', seq: 3, blockId: 'b0', text: 'Opened.' },
    ] as StudioEvent[];
    const storage = new TranscriptStorage(root);
    let stored = 0;
    if (chat === 'an existing chat') {
      storage.patch(project, 'claude', 0, earlier, 1);
      storage.flush();
      stored = earlier.length;
    }
    const turn = [
      { type: 'message.user', seq: 4, turnId: 't1', text: 'make the header sticky' },
      { type: 'text.start', seq: 5, blockId: 'b1' },
      { type: 'text.delta', seq: 6, blockId: 'b1', delta: 'Done: ' },
      { type: 'text.delta', seq: 7, blockId: 'b1', delta: 'the header stays put.' },
      { type: 'text.end', seq: 8, blockId: 'b1', text: '' },
      { type: 'tool.start', seq: 9, toolCallId: 'c1', name: 'Edit', kind: 'write', status: 'in_progress', input: { file_path: '/project/header.tsx' }, source: 'assistant' },
      { type: 'tool.end', seq: 10, toolCallId: 'c1', status: 'completed', result: 'one line changed' },
    ] as StudioEvent[];
    storage.patch(project, 'claude', stored, turn, 2);
    // The save is acknowledged and nothing else happens: no clean quit, no settle, no fold asked for.
    expect(storage.flush()[project]).toBe(2);

    const settled: Array<StudioEvent['type']> = [...(chat === 'an existing chat' ? ['message.user', 'text.start', 'text.end'] as const : []),
      'message.user', 'text.start', 'text.end', 'tool.start', 'tool.end'];
    const seen = readWith253(path);
    expect(seen.map(event => event.type)).toEqual(settled);
    expect(seen.find(event => event.type === 'text.end' && event.blockId === 'b1')).toMatchObject({ text: 'Done: the header stays put.' });

    // An older build still, which never reads the journal, takes a turn and saves it with no epoch.
    const theirs = [...readWithoutJournal(path), { type: 'message.user', seq: 11, turnId: 't2', text: 'and the footer' } as StudioEvent];
    stateFiles.writeStateFile(path, 1, { cwd: project, byHarness: { claude: theirs } });

    // Back here: its turn is the chat, and the rows it never saw are kept beside it.
    const upgraded = new TranscriptStorage(root);
    expect(upgraded.read(project, 'claude')).toEqual(theirs);
    upgraded.patch(project, 'claude', theirs.length, [
      { type: 'text.start', seq: 12, blockId: 'b2' },
      { type: 'text.end', seq: 13, blockId: 'b2', text: 'Footer too.' },
    ] as StudioEvent[], 3);
    upgraded.flush();
    expect(new TranscriptStorage(root).read(project, 'claude').map(event => event.type)).toEqual([...theirs.map(event => event.type), 'text.start', 'text.end']);
    expect(setAside().join('')).toContain('one line changed');
  });
}

for (const operation of ['flush', 'clear'] as const) {
  it(`does not checkpoint live block tails while earning an epoch for ${operation}`, () => {
    const path = transcriptFilePath(root, project);
    const baseline = { claude: rows(2), appserver: rows(3) };
    stateFiles.writeStateFile(path, 1, { cwd: project, byHarness: baseline });
    writeFileSync(`${path}l`, JSON.stringify({ version: 1, cwd: project, harness: 'claude', start: 2, events: rows(1) }) + '\n');
    const storage = new TranscriptStorage(root);
    const pending = [
      { type: 'message.user', seq: 4, text: 'next prompt' },
      { type: 'text.start', seq: 5, blockId: 'answer' },
      { type: 'text.delta', seq: 6, blockId: 'answer', delta: 'pending answer' },
    ] as StudioEvent[];
    storage.patch(project, 'claude', 3, pending, 1);
    storage.patch(project, 'appserver', 3, [
      { type: 'thinking.start', seq: 4, blockId: 'thought' },
      { type: 'thinking.delta', seq: 5, blockId: 'thought', delta: 'pending thought' },
    ] as StudioEvent[], 2);
    if (operation === 'flush') {
      storage.flush();
      storage.settle();
    } else storage.clear(project, 'claude');
    const checkpoint = JSON.parse(readFileSync(path, 'utf8')) as { version: number; data: { byHarness: unknown } };
    expect(checkpoint.version).toBe(1);
    // A clear hands the Project's history to the checkpoint, so its own drawer ends up empty there, not upgraded.
    expect(checkpoint.data.byHarness).toEqual({ claude: operation === 'flush' ? [...rows(2), ...rows(1), pending[0]!] : [], appserver: baseline.appserver });
    const reopened = new TranscriptStorage(root);
    expect(reopened.read(project, 'claude')).toEqual(operation === 'flush' ? [...rows(2), ...rows(1), pending[0]!] : []);
    expect(reopened.read(project, 'appserver')).toEqual(baseline.appserver);
    if (operation === 'flush') {
      storage.patch(project, 'claude', 6, [{ type: 'text.end', seq: 7, blockId: 'answer', text: '' } as StudioEvent], 3);
    }
    storage.patch(project, 'appserver', 5, [{ type: 'thinking.end', seq: 6, blockId: 'thought', text: '' } as StudioEvent], 4);
    storage.flush();
    const restored = new TranscriptStorage(root);
    expect(restored.read(project, 'appserver')).toEqual([
      ...baseline.appserver,
      { type: 'thinking.start', seq: 4, blockId: 'thought' },
      { type: 'thinking.end', seq: 6, blockId: 'thought', text: 'pending thought' },
    ] as StudioEvent[]);
    if (operation === 'flush') {
      expect(restored.read(project, 'claude')).toEqual([
        ...rows(2), ...rows(1), pending[0]!, pending[1]!,
        { type: 'text.end', seq: 7, blockId: 'answer', text: 'pending answer' },
      ] as StudioEvent[]);
    } else expect(restored.read(project, 'claude')).toEqual([]);
  });
}

it('does not append when the epoch checkpoint fails and retries without losing either drawer', () => {
  const path = transcriptFilePath(root, project);
  const byHarness = { claude: rows(2), appserver: rows(3) };
  stateFiles.writeStateFile(path, 1, { cwd: project, byHarness });
  const previous = readFileSync(path, 'utf8');
  const blocked = `${path}.${String(process.pid)}.tmp`;
  mkdirSync(blocked);
  const storage = new TranscriptStorage(root);
  storage.patch(project, 'claude', 2, rows(1), 1);
  expect(() => storage.flush()).toThrow();
  expect(readFileSync(path, 'utf8')).toBe(previous);
  expect(existsSync(`${path}l`)).toBe(false);
  expect(new TranscriptStorage(root).read(project, 'claude')).toEqual(rows(2));
  rmSync(blocked, { recursive: true });
  expect(storage.flush()[project]).toBe(1);
  const reopened = new TranscriptStorage(root);
  expect(reopened.read(project, 'claude')).toEqual([...rows(2), ...rows(1)]);
  expect(reopened.read(project, 'appserver')).toEqual(rows(3));
});

it('adopts the durable epoch on retry when the epoch checkpoint reports failure after replacing the file', () => {
  const path = transcriptFilePath(root, project);
  stateFiles.writeStateFile(path, 1, { cwd: project, byHarness: { claude: rows(2), appserver: rows(3) } });
  const storage = new TranscriptStorage(root);
  storage.patch(project, 'claude', 2, rows(1), 1);
  const write = stateFiles.writeStateFile;
  const interrupted = spyOn(stateFiles, 'writeStateFile').mockImplementationOnce((...args) => {
    expect(write(...args)).toBe(true);
    throw new Error('interrupted after checkpoint replacement');
  });
  try {
    expect(() => storage.flush()).toThrow('interrupted after checkpoint replacement');
  } finally {
    interrupted.mockRestore();
  }
  expect(stateFiles.readStateFile(path, 1).kind).toBe('data');
  expect(existsSync(`${path}l`)).toBe(false);
  expect(new TranscriptStorage(root).read(project, 'claude')).toEqual(rows(2));
  expect(storage.flush()[project]).toBe(1);
  const reopened = new TranscriptStorage(root);
  expect(reopened.read(project, 'claude')).toEqual([...rows(2), ...rows(1)]);
  expect(reopened.read(project, 'appserver')).toEqual(rows(3));
});

it('retries a completed append before accepting a replacement after a lost acknowledgement', () => {
  const storage = new TranscriptStorage(root);
  storage.patch(project, 'claude', 0, rows(3), 1);
  const append = journalFiles.appendJournal;
  const interrupted = spyOn(journalFiles, 'appendJournal').mockImplementationOnce((...args) => {
    append(...args);
    throw new Error('interrupted after append');
  });
  try {
    expect(() => storage.flush()).toThrow('interrupted after append');
  } finally {
    interrupted.mockRestore();
  }
  storage.patch(project, 'claude', 0, rows(4), 2);
  expect(storage.flush()[project]).toBe(2);
  expect(new TranscriptStorage(root).read(project, 'claude')).toEqual(rows(4));
  storage.settle();
  expect(readWithoutJournal(transcriptFilePath(root, project))).toEqual(rows(4));
  expect(existsSync(`${transcriptFilePath(root, project)}l`)).toBe(false);
});

it('appends completed blocks to the saved file and drops unfinished blocks after a crash', () => {
  const path = transcriptFilePath(root, project);
  const storage = new TranscriptStorage(root);
  const history = rows(4_101);
  storage.patch(project, 'claude', 0, history, 1);
  storage.flush();
  expect(readWith253(path)).toEqual(history);
  const start = { type: 'text.start', seq: 4_102, blockId: 'b1' } as StudioEvent;
  storage.patch(project, 'claude', history.length, [start, { type: 'text.delta', seq: 4_103, blockId: 'b1', delta: 'unfinished' } as StudioEvent], 2);
  storage.flush();
  // The block is still open, so nothing of it is stored.
  expect(new TranscriptStorage(root).read(project, 'claude')).toEqual(history);
  expect(readWith253(path)).toEqual(history);
  storage.patch(project, 'claude', history.length + 2, [{ type: 'text.end', seq: 4_104, blockId: 'b1', text: 'finished' } as StudioEvent], 3);
  storage.flush();
  const restored = new TranscriptStorage(root).read(project, 'claude');
  expect(restored.filter((event) => event.type === 'text.delta')).toEqual([]);
  expect(restored.at(-1)).toMatchObject({ type: 'text.end', text: 'finished' });
  expect(readWith253(path).at(-1)).toMatchObject({ type: 'text.end', text: 'finished' });
});

it('recovers a torn final JSONL transaction before appending again', () => {
  const journal = `${transcriptFilePath(root, project)}l`;
  const storage = new TranscriptStorage(root);
  storage.patch(project, 'claude', 0, rows(3), 1);
  storage.flush();
  // A kill during the next record leaves the bytes it got as far as writing.
  appendFileSync(journal, Buffer.from('{"events":["unfinished 🟢').subarray(0, -2));
  const recovered = new TranscriptStorage(root);
  expect(recovered.read(project, 'claude')).toEqual(rows(3));
  recovered.patch(project, 'claude', 3, rows(1), 2);
  recovered.flush();
  expect(readFileSync(journal, 'utf8')).not.toContain('unfinished');
  expect(new TranscriptStorage(root).read(project, 'claude')).toEqual([...rows(3), ...rows(1)]);
});

it('keeps an open block volatile and the finished block beside it durable', () => {
  const storage = new TranscriptStorage(root);
  const events = [
    { type: 'text.start', seq: 1, blockId: 'a' },
    { type: 'thinking.start', seq: 2, blockId: 'b' },
    { type: 'text.delta', seq: 3, blockId: 'a', delta: 'answer' },
    { type: 'text.end', seq: 4, blockId: 'a', text: 'answer' },
  ] as StudioEvent[];
  storage.patch(project, 'claude', 0, events, 1);
  storage.flush();
  // The open block reads as finished on its text so far; the block that did finish is not held back by it.
  expect(new TranscriptStorage(root).read(project, 'claude').map(event => event.type))
    .toEqual(['text.start', 'thinking.start', 'text.end', 'thinking.end']);
  expect(new TranscriptStorage(root).read(project, 'claude').at(-1)).toMatchObject({ type: 'thinking.end', text: '' });
  storage.patch(project, 'claude', 4, [{ type: 'thinking.end', seq: 5, blockId: 'b', text: 'thought' } as StudioEvent], 2);
  storage.flush();
  expect(new TranscriptStorage(root).read(project, 'claude').map(event => event.type)).toEqual(['text.start', 'thinking.start', 'text.end', 'thinking.end']);
});

it('refuses a newer journal without deleting or appending to it', () => {
  const storage = new TranscriptStorage(root);
  storage.patch(project, 'claude', 0, rows(1), 1);
  storage.flush();
  const journal = `${transcriptFilePath(root, project)}l`;
  appendFileSync(journal, '{"version":99}\n');
  const bytes = readFileSync(journal, 'utf8');
  storage.patch(project, 'claude', 1, rows(1), 2);
  expect(() => storage.flush()).toThrow('newer');
  expect(readFileSync(journal, 'utf8')).toBe(bytes);
  const reopened = new TranscriptStorage(root);
  expect(() => reopened.read(project, 'claude')).toThrow('newer');
  expect(reopened.rootsComplete()).toBe(false);
  expect(() => reopened.forget(project)).toThrow('newer');
  expect(readFileSync(journal, 'utf8')).toBe(bytes);
});

function legacy(version: number, byWorkspace: Record<string, StudioEvent[]>): string {
  const bytes = JSON.stringify({ version, data: { byWorkspace } });
  writeFileSync(join(root, 'transcripts.json'), bytes);
  return bytes;
}

it('migrates many version-one Projects without dropping long conversations', () => {
  const byWorkspace = Object.fromEntries(Array.from({ length: 24 }, (_, index) => [canonicalPath(join(root, `project-${String(index)}`)), rows(index + 1)]));
  byWorkspace[project] = rows(4_101);
  legacy(1, byWorkspace);
  const storage = new TranscriptStorage(root);
  storage.migrate();
  expect(existsSync(join(root, 'transcripts.json'))).toBe(false);
  expect(Object.keys(storage.all())).toHaveLength(25);
  const reopened = new TranscriptStorage(root);
  expect(reopened.read(project, 'claude')).toEqual(byWorkspace[project]);
  expect(statSync(transcriptFilePath(root, project)).mode & 0o777).toBe(0o600);
});

it('returns every conversation ending with the thread it closed, which is what marks a loss once (ONL-2925)', () => {
  const saved: StudioEvent[] = [
    { type: 'message.user', sessionId: 's1', cwd: project, eventId: 'e1', seq: 1, ts: 1, turnId: 't1', text: 'make the header blue' },
    { type: 'session.boundary', sessionId: 's1', cwd: project, eventId: 'e2', seq: 2, ts: 2, message: 'ChatGPT can’t continue this conversation. Your next message starts a new one.', threadId: 'thread-1' },
    { type: 'message.user', sessionId: 's2', cwd: project, eventId: 'e3', seq: 3, ts: 3, turnId: 't2', text: 'and the footer' },
    { type: 'session.boundary', sessionId: 's2', cwd: project, eventId: 'e4', seq: 4, ts: 4, message: 'ChatGPT can’t continue this conversation. Your next message starts a new one.', threadId: 'thread-2' },
  ];
  const storage = new TranscriptStorage(root);
  storage.patch(project, 'appserver', 0, saved, 1);
  storage.flush();
  const reopened = new TranscriptStorage(root).read(project, 'appserver');
  expect(reopened.flatMap((row) => (row.type === 'session.boundary' ? [row.threadId] : []))).toEqual(['thread-1', 'thread-2']);
  expect(foldSessionState(reopened).items.map((item) => item.kind)).toEqual(['user', 'boundary', 'user', 'boundary']);
});

it('retains a partial migration source and never resurrects a cleared drawer on retry or relaunch', () => {
  const source = legacy(2, {
    [`${project}::claude`]: rows(2),
    [`${project}::appserver`]: rows(3),
    [`${other}::claude`]: rows(4),
  });
  mkdirSync(join(root, 'transcripts'));
  const blocked = `${transcriptFilePath(root, other)}.${String(process.pid)}.tmp`;
  mkdirSync(blocked);
  const storage = new TranscriptStorage(root);
  expect(() => storage.migrate()).toThrow();
  expect(readFileSync(join(root, 'transcripts.json'), 'utf8')).toBe(source);
  expect(storage.read(other, 'claude')).toHaveLength(4);
  storage.clear(project, 'claude');
  const restarted = new TranscriptStorage(root);
  expect(() => restarted.migrate()).toThrow();
  expect(restarted.read(project, 'claude')).toEqual([]);
  expect(restarted.read(project, 'appserver')).toHaveLength(3);
  rmSync(blocked, { recursive: true });
  restarted.migrate();
  expect(existsSync(join(root, 'transcripts.json'))).toBe(false);
  expect(new TranscriptStorage(root).read(project, 'claude')).toEqual([]);
});

it('merges both legacy Harness drawers into an existing destination without dropping history', () => {
  const storage = new TranscriptStorage(root);
  storage.patch(project, 'appserver', 0, rows(1), 1);
  storage.flush();
  legacy(2, { [`${project}::claude`]: rows(2), [`${project}::appserver`]: rows(3) });
  const restarted = new TranscriptStorage(root);
  restarted.migrate();
  expect(restarted.read(project, 'claude')).toEqual(rows(2));
  expect(restarted.read(project, 'appserver')).toEqual(rows(3));
});

it('preserves a future destination and its legacy source through migration, save and teardown', () => {
  const source = legacy(2, { [`${project}::claude`]: rows(2), [`${other}::claude`]: rows(3) });
  mkdirSync(join(root, 'transcripts'));
  const destination = transcriptFilePath(root, project);
  const future = '{"version":42,"data":{"cwd":"future"}}\n';
  writeFileSync(destination, future);
  const storage = new TranscriptStorage(root);
  storage.migrate();
  expect(storage.rootsComplete()).toBe(false);
  expect(() => storage.patch(project, 'claude', 0, rows(1), 1)).toThrow('read-only');
  expect(() => storage.clear(project, 'claude')).toThrow('read-only');
  expect(() => storage.forget(project)).toThrow('read-only');
  storage.flush();
  expect(readFileSync(destination, 'utf8')).toBe(future);
  expect(readFileSync(join(root, 'transcripts.json'), 'utf8')).toBe(source);
  expect(storage.read(other, 'claude')).toHaveLength(3);
});

it('writes only the changed Project and retains dirty work after a real append failure', () => {
  const storage = new TranscriptStorage(root);
  storage.patch(project, 'claude', 0, rows(2), 1);
  storage.patch(other, 'claude', 0, rows(3), 2);
  storage.flush();
  storage.settle();
  const untouched = readFileSync(transcriptFilePath(root, other), 'utf8');
  const previous = readFileSync(transcriptFilePath(root, project), 'utf8');
  const blocked = `${transcriptFilePath(root, project)}l`;
  mkdirSync(blocked);
  storage.patch(project, 'claude', 2, rows(1), 3);
  expect(() => storage.flush()).toThrow();
  expect(readFileSync(transcriptFilePath(root, project), 'utf8')).toBe(previous);
  expect(readFileSync(transcriptFilePath(root, other), 'utf8')).toBe(untouched);
  rmSync(blocked, { recursive: true });
  expect(storage.flush()[project]).toBe(3);
  expect(new TranscriptStorage(root).read(project, 'claude')).toHaveLength(3);
});

it('seals both Harnesses on removal but leaves New Chat clears writable', () => {
  const storage = new TranscriptStorage(root);
  storage.patch(project, 'claude', 0, rows(2), 1);
  storage.patch(project, 'appserver', 0, rows(3), 2);
  storage.clear(project, 'claude');
  storage.patch(project, 'claude', 0, rows(1), 3);
  storage.flush();
  storage.forget(project);
  expect(existsSync(transcriptFilePath(root, project))).toBe(false);
  expect(() => storage.patch(project, 'claude', 0, rows(1), 4)).toThrow('forgotten');
  expect(() => storage.patch(project, 'appserver', 0, rows(1), 5)).toThrow('forgotten');
  storage.flush();
  expect(existsSync(transcriptFilePath(root, project))).toBe(false);
});

for (const version of [1, 2]) {
  it(`prunes only a removed Project from legacy v${String(version)} before erasing its files`, () => {
    mkdirSync(project);
    const alias = join(root, 'project-alias');
    symlinkSync(project, alias);
    const storage = new TranscriptStorage(root);
    storage.patch(project, 'claude', 0, rows(2), 1);
    storage.patch(project, 'appserver', 0, rows(3), 2);
    storage.flush();
    const remaining = {
      [version === 1 ? other : `${other}::claude`]: rows(4),
      [`${other}::appserver`]: rows(5),
      [`${project}-kept::claude`]: rows(1),
    };
    const data = {
      metadata: { retained: ['unchanged'] },
      byWorkspace: {
        [version === 1 ? alias : `${alias}::claude`]: rows(2),
        [`${project}::claude`]: rows(2),
        [`${alias}::appserver`]: rows(3),
        ...remaining,
      },
    };
    const sourcePath = join(root, 'transcripts.json');
    writeFileSync(sourcePath, JSON.stringify({ version, extra: { retained: true }, data }));
    const futurePath = transcriptFilePath(root, other);
    const future = '{ "version": 99, "data": { "untouched": "future chat bytes" } }\n';
    writeFileSync(futurePath, future);
    const destination = transcriptFilePath(root, project);
    const temporary = `${destination}.${String(process.pid)}.tmp`;
    const olderTemporary = `${destination}.987654321.tmp`;
    const otherTemporary = `${futurePath}.987654321.tmp`;
    writeFileSync(temporary, 'removed pending chat');
    writeFileSync(olderTemporary, 'removed interrupted chat');
    writeFileSync(otherTemporary, 'unrelated pending chat');
    storage.migrate();
    storage.patch(project, 'claude', 2, rows(1), 3);
    storage.forget(project);
    expect(JSON.parse(readFileSync(sourcePath, 'utf8'))).toEqual({
      version,
      extra: { retained: true },
      data: { ...data, byWorkspace: remaining },
    });
    expect(existsSync(destination)).toBe(false);
    expect(existsSync(temporary)).toBe(false);
    expect(existsSync(olderTemporary)).toBe(false);
    expect(readFileSync(futurePath, 'utf8')).toBe(future);
    expect(readFileSync(otherTemporary, 'utf8')).toBe('unrelated pending chat');
    for (const harness of ['claude', 'appserver'] as const) {
      expect(() => storage.patch(project, harness, 0, rows(1), 4)).toThrow('forgotten');
      expect(() => storage.clear(project, harness)).toThrow('forgotten');
    }
    expect(storage.flush()).toEqual({});
    const restarted = new TranscriptStorage(root);
    restarted.migrate();
    expect(restarted.read(project, 'claude')).toEqual([]);
    expect(restarted.read(project, 'appserver')).toEqual([]);
    expect(existsSync(destination)).toBe(false);
    expect(existsSync(sourcePath)).toBe(true);
    expect(restarted.rootsComplete()).toBe(false);
    expect(readFileSync(futurePath, 'utf8')).toBe(future);
    writeFileSync(futurePath, JSON.stringify({ version: 1, data: { cwd: other, byHarness: { claude: rows(4), appserver: rows(5) } } }));
    restarted.migrate();
    expect(existsSync(sourcePath)).toBe(false);
    expect(existsSync(destination)).toBe(false);
    expect(new TranscriptStorage(root).read(project, 'claude')).toEqual([]);
  });
}

it('preserves inline legacy fields and unrelated keys while pruning a removed Project', () => {
  const remaining = { [`${other}::claude`]: rows(3), [`${other}::unknown`]: { opaque: true } };
  const sourcePath = join(root, 'transcripts.json');
  writeFileSync(sourcePath, JSON.stringify({ version: 2, metadata: ['retained'], byWorkspace: { [`${project}::claude`]: rows(2), ...remaining } }));
  const storage = new TranscriptStorage(root);
  storage.forget(project);
  expect(JSON.parse(readFileSync(sourcePath, 'utf8'))).toEqual({ version: 2, metadata: ['retained'], byWorkspace: remaining });
  expect(existsSync(transcriptFilePath(root, project))).toBe(false);
});

it('durably prunes the source before attempting destination erasure and safely retries an interruption', () => {
  const storage = new TranscriptStorage(root);
  storage.patch(project, 'claude', 0, rows(2), 1);
  storage.flush();
  const destination = transcriptFilePath(root, project);
  const previous = readFileSync(destination, 'utf8');
  const remaining = { [`${other}::claude`]: rows(3) };
  legacy(2, { [`${project}::claude`]: rows(2), [`${project}::appserver`]: rows(4), ...remaining });
  writeFileSync(transcriptFilePath(root, other), '{"version":99,"data":{}}');
  storage.patch(project, 'claude', 2, rows(1), 2);
  const erasure = spyOn(stateFiles, 'eraseStateFile').mockImplementationOnce((path) => {
    expect(path).toBe(destination);
    expect(JSON.parse(readFileSync(join(root, 'transcripts.json'), 'utf8'))).toEqual({ version: 2, data: { byWorkspace: remaining } });
    expect(readFileSync(destination, 'utf8')).toBe(previous);
    throw new Error('interrupted before destination erasure');
  });
  try {
    expect(() => storage.forget(project)).toThrow('interrupted before destination erasure');
  } finally {
    erasure.mockRestore();
  }
  expect(storage.flush()).toEqual({});
  expect(readFileSync(destination, 'utf8')).toBe(previous);
  expect(() => storage.patch(project, 'claude', 0, rows(1), 3)).toThrow('forgotten');
  const restarted = new TranscriptStorage(root);
  restarted.forget(project);
  restarted.migrate();
  expect(existsSync(destination)).toBe(false);
  expect(restarted.read(project, 'claude')).toEqual([]);
  expect(restarted.read(project, 'appserver')).toEqual([]);
});

it('does not erase or seal the destination when atomic source pruning fails', () => {
  const storage = new TranscriptStorage(root);
  storage.patch(project, 'claude', 0, rows(2), 1);
  storage.flush();
  const destination = transcriptFilePath(root, project);
  const previous = readFileSync(destination, 'utf8');
  const source = legacy(2, { [`${project}::claude`]: rows(2), [`${other}::claude`]: rows(3) });
  const blocked = `${join(root, 'transcripts.json')}.${String(process.pid)}.tmp`;
  mkdirSync(blocked);
  expect(() => storage.forget(project)).toThrow();
  expect(readFileSync(destination, 'utf8')).toBe(previous);
  expect(readFileSync(join(root, 'transcripts.json'), 'utf8')).toBe(source);
  storage.patch(project, 'appserver', 0, rows(1), 2);
  rmSync(blocked, { recursive: true });
  storage.forget(project);
  expect(storage.flush()).toEqual({});
  expect(existsSync(destination)).toBe(false);
});

for (const source of [
  '{"version":99,"data":{"byWorkspace":{}}}',
  'not json',
  '{"version":0,"data":{"byWorkspace":{}}}',
  '{"version":2,"data":{"byWorkspace":[]}}',
]) {
  it(`refuses removal without changing destination or unreadable/unsupported source ${source}`, () => {
    const storage = new TranscriptStorage(root);
    storage.patch(project, 'claude', 0, rows(2), 1);
    storage.flush();
    const destination = transcriptFilePath(root, project);
    const previous = readFileSync(destination, 'utf8');
    const temporary = `${destination}.${String(process.pid)}.tmp`;
    writeFileSync(temporary, 'pending chat');
    writeFileSync(join(root, 'transcripts.json'), source);
    expect(() => storage.forget(project)).toThrow();
    expect(readFileSync(destination, 'utf8')).toBe(previous);
    expect(readFileSync(temporary, 'utf8')).toBe('pending chat');
    expect(readFileSync(join(root, 'transcripts.json'), 'utf8')).toBe(source);
    expect(() => storage.patch(project, 'appserver', 0, rows(1), 2)).not.toThrow();
  });
}

it('refuses an unopenable legacy source without erasing the Project or its temporaries', () => {
  const storage = new TranscriptStorage(root);
  storage.patch(project, 'claude', 0, rows(2), 1);
  storage.flush();
  const destination = transcriptFilePath(root, project);
  const previous = readFileSync(destination, 'utf8');
  const temporary = `${destination}.${String(process.pid)}.tmp`;
  writeFileSync(temporary, 'pending chat');
  const sourcePath = join(root, 'transcripts.json');
  mkdirSync(sourcePath);
  writeFileSync(join(sourcePath, 'retained'), 'unreadable source bytes');
  expect(() => storage.forget(project)).toThrow();
  expect(readFileSync(destination, 'utf8')).toBe(previous);
  expect(readFileSync(temporary, 'utf8')).toBe('pending chat');
  expect(readFileSync(join(sourcePath, 'retained'), 'utf8')).toBe('unreadable source bytes');
});

for (const damage of ['events', 'ownership', 'unopenable']) {
  it(`isolates a ${damage} destination from healthy reads, clears, patches and durable acknowledgements`, () => {
    const original = new TranscriptStorage(root);
    original.patch(project, 'claude', 0, rows(2), 1);
    original.patch(project, 'appserver', 0, rows(3), 2);
    original.flush();
    const damagedPath = transcriptFilePath(root, other);
    const damaged = JSON.stringify({
      version: 1,
      data: { cwd: damage === 'ownership' ? project : other, byHarness: { claude: damage === 'events' ? ['invalid event'] : rows(1) } },
    });
    const retainedPath = damage === 'unopenable' ? join(damagedPath, 'retained') : damagedPath;
    if (damage === 'unopenable') mkdirSync(damagedPath);
    writeFileSync(retainedPath, damaged);
    const source = legacy(2, { [`${project}::claude`]: rows(2), [`${other}::claude`]: rows(4) });
    const storage = new TranscriptStorage(root);
    expect(() => storage.migrate()).toThrow();
    expect(storage.read(project, 'claude')).toEqual(rows(2));
    expect(storage.all()[`${project}::claude`]).toEqual(rows(2));
    expect(storage.rootsComplete()).toBe(false);
    storage.clear(project, 'appserver');
    const added = [{ type: 'message.user', seq: 3, text: 'new prompt' } as StudioEvent];
    storage.patch(project, 'claude', 2, added, 3);
    expect(storage.flush()[project]).toBe(3);
    expect(() => storage.read(other, 'claude')).toThrow();
    expect(() => storage.patch(other, 'claude', 0, rows(1), 4)).toThrow();
    expect(() => storage.clear(other, 'claude')).toThrow();
    expect(readFileSync(retainedPath, 'utf8')).toBe(damaged);
    expect(readFileSync(join(root, 'transcripts.json'), 'utf8')).toBe(source);
    const restarted = new TranscriptStorage(root);
    expect(restarted.read(project, 'claude')).toEqual([...rows(2), ...added]);
    expect(restarted.read(project, 'appserver')).toEqual([]);
    expect(restarted.rootsComplete()).toBe(false);
    expect(readFileSync(retainedPath, 'utf8')).toBe(damaged);
  });
}

it('acknowledges a healthy dirty Project even when another dirty journal cannot be appended', () => {
  const storage = new TranscriptStorage(root);
  storage.patch(project, 'claude', 0, rows(2), 1);
  storage.patch(other, 'claude', 0, rows(3), 2);
  storage.flush();
  storage.settle();
  const previous = readFileSync(transcriptFilePath(root, other), 'utf8');
  const blocked = `${transcriptFilePath(root, other)}l`;
  mkdirSync(blocked);
  storage.patch(project, 'claude', 2, rows(1), 3);
  storage.patch(other, 'claude', 3, rows(1), 4);
  expect(storage.flush()).toEqual({ [project]: 3 });
  expect(new TranscriptStorage(root).read(project, 'claude')).toHaveLength(3);
  expect(readFileSync(transcriptFilePath(root, other), 'utf8')).toBe(previous);
  rmSync(blocked, { recursive: true });
  expect(storage.flush()).toEqual({ [other]: 4 });
  expect(new TranscriptStorage(root).read(other, 'claude')).toHaveLength(4);
});

it('acknowledges healthy saves despite a blocked legacy migration destination', () => {
  const source = legacy(2, { [`${other}::claude`]: rows(3) });
  mkdirSync(join(root, 'transcripts'));
  const blocked = `${transcriptFilePath(root, other)}.${String(process.pid)}.tmp`;
  mkdirSync(blocked);
  const storage = new TranscriptStorage(root);
  expect(() => storage.migrate()).toThrow();
  storage.patch(project, 'claude', 0, rows(2), 1);
  expect(storage.flush()).toEqual({ [project]: 1 });
  expect(new TranscriptStorage(root).read(project, 'claude')).toEqual(rows(2));
  expect(readFileSync(join(root, 'transcripts.json'), 'utf8')).toBe(source);
  rmSync(blocked, { recursive: true });
  storage.flush();
  expect(existsSync(join(root, 'transcripts.json'))).toBe(false);
});

for (const source of ['not json', '{"version":2,"data":{"byWorkspace":[]}}']) {
  it(`acknowledges healthy saves without replacing an invalid legacy source ${source}`, () => {
    writeFileSync(join(root, 'transcripts.json'), source);
    const storage = new TranscriptStorage(root);
    storage.patch(project, 'claude', 0, rows(2), 1);
    expect(storage.flush()).toEqual({ [project]: 1 });
    expect(new TranscriptStorage(root).read(project, 'claude')).toEqual(rows(2));
    expect(readFileSync(join(root, 'transcripts.json'), 'utf8')).toBe(source);
    expect(storage.rootsComplete()).toBe(false);
  });
}

for (const bytes of ['', '{"version":1,"data":{"cwd":']) {
  for (const operation of ['read', 'clear'] as const) {
    it(`quarantines interrupted Project bytes during ${operation} and permits durable writes: ${bytes}`, () => {
      mkdirSync(join(root, 'transcripts'));
      const destination = transcriptFilePath(root, project);
      writeFileSync(destination, bytes);
      const storage = new TranscriptStorage(root);
      if (operation === 'read') expect(storage.read(project, 'claude')).toEqual([]);
      else storage.clear(project, 'claude');
      const quarantines = readdirSync(join(root, 'transcripts')).filter((name) => name.includes('.corrupt-'));
      expect(quarantines).toHaveLength(1);
      expect(readFileSync(join(root, 'transcripts', quarantines[0]!), 'utf8')).toBe(bytes);
      expect(storage.rootsComplete()).toBe(false);
      storage.patch(project, 'claude', 0, rows(2), 1);
      expect(storage.flush()).toEqual({ [project]: 1 });
      const restarted = new TranscriptStorage(root);
      expect(restarted.read(project, 'claude')).toEqual(rows(2));
      expect(restarted.rootsComplete()).toBe(false);
      expect(readFileSync(join(root, 'transcripts', quarantines[0]!), 'utf8')).toBe(bytes);
      restarted.forget(project);
      expect(existsSync(join(root, 'transcripts', quarantines[0]!))).toBe(false);
      expect(restarted.rootsComplete()).toBe(true);
    });
  }

  it(`explicitly forgets interrupted Project bytes and prunes only its legacy history: ${bytes}`, () => {
    mkdirSync(join(root, 'transcripts'));
    const destination = transcriptFilePath(root, project);
    writeFileSync(destination, bytes);
    const remaining = { [`${other}::claude`]: rows(3), [`${other}::unknown`]: rows(1) };
    legacy(2, { [`${project}::claude`]: rows(2), ...remaining });
    const storage = new TranscriptStorage(root);
    expect(stateFiles.canWriteStateFile(destination, 1)).toBe(true);
    storage.forget(project);
    expect(existsSync(destination)).toBe(false);
    expect(JSON.parse(readFileSync(join(root, 'transcripts.json'), 'utf8'))).toEqual({ version: 2, data: { byWorkspace: remaining } });
    expect(storage.flush()).toEqual({});
    expect(() => storage.patch(project, 'claude', 0, rows(1), 1)).toThrow('forgotten');
    expect(existsSync(destination)).toBe(false);
  });
}

it('forgets malformed supported Project data without interpreting it as a newer version', () => {
  mkdirSync(join(root, 'transcripts'));
  const destination = transcriptFilePath(root, project);
  writeFileSync(destination, '{"version":1,"data":{"byHarness":"invalid"}}');
  const storage = new TranscriptStorage(root);
  storage.forget(project);
  expect(existsSync(destination)).toBe(false);
});

it('forgets only its own quarantine siblings and leaves another unresolved history protected', () => {
  mkdirSync(join(root, 'transcripts'));
  for (const cwd of [project, other]) writeFileSync(transcriptFilePath(root, cwd), '{"interrupted":');
  const storage = new TranscriptStorage(root);
  storage.read(project, 'claude');
  storage.read(other, 'claude');
  const otherPrefix = transcriptFilePath(root, other).split('/').at(-1)!;
  storage.forget(project);
  const remaining = readdirSync(join(root, 'transcripts'));
  expect(remaining).toHaveLength(1);
  expect(remaining[0]!.startsWith(`${otherPrefix}.corrupt-`)).toBe(true);
  expect(readFileSync(join(root, 'transcripts', remaining[0]!), 'utf8')).toBe('{"interrupted":');
  expect(new TranscriptStorage(root).rootsComplete()).toBe(false);
});

it('preflights a newer quarantine before pruning legacy history or deleting its destination', () => {
  const storage = new TranscriptStorage(root);
  storage.patch(project, 'claude', 0, rows(2), 1);
  storage.flush();
  const destination = transcriptFilePath(root, project);
  const previous = readFileSync(destination, 'utf8');
  const source = legacy(2, { [`${project}::claude`]: rows(3) });
  const quarantine = `${destination}.corrupt-00000000-0000-0000-0000-000000000000`;
  const bytes = '{"version":99,"data":{"futureRecovery":true}}\n';
  writeFileSync(quarantine, bytes);
  expect(() => storage.forget(project)).toThrow('read-only');
  expect(readFileSync(quarantine, 'utf8')).toBe(bytes);
  expect(readFileSync(destination, 'utf8')).toBe(previous);
  expect(readFileSync(join(root, 'transcripts.json'), 'utf8')).toBe(source);
});

it('protects a newer Project that replaced the cached file before a clear or forget', () => {
  const storage = new TranscriptStorage(root);
  storage.patch(project, 'claude', 0, rows(2), 1);
  storage.flush();
  const source = legacy(2, { [`${project}::claude`]: rows(3) });
  const destination = transcriptFilePath(root, project);
  const future = '{"version":42,"data":{"invalid":"newer schema"}}\n';
  writeFileSync(destination, future);
  expect(() => storage.clear(project, 'claude')).toThrow('read-only');
  expect(() => storage.forget(project)).toThrow('read-only');
  expect(readFileSync(destination, 'utf8')).toBe(future);
  expect(readFileSync(join(root, 'transcripts.json'), 'utf8')).toBe(source);
  expect(readdirSync(join(root, 'transcripts')).filter((name) => name.includes('.corrupt-'))).toEqual([]);
});

it('isolates invalid legacy Harnesses and events while retaining the complete raw source across retries', () => {
  const byWorkspace = {
    [`${project}::claude`]: rows(2),
    [`${other}::appserver`]: rows(3),
    [join(root, 'a::b')]: rows(4),
    [`${project}::appserver`]: ['invalid event'],
  };
  const source = JSON.stringify({ version: 2, extra: { retained: true }, data: { byWorkspace } });
  writeFileSync(join(root, 'transcripts.json'), source);
  const storage = new TranscriptStorage(root);
  storage.migrate();
  expect(storage.read(project, 'claude')).toEqual(rows(2));
  expect(storage.read(other, 'appserver')).toEqual(rows(3));
  expect(storage.rootsComplete()).toBe(false);
  for (const current of [storage, new TranscriptStorage(root)]) {
    current.migrate();
    current.flush();
    expect(current.read(project, 'claude')).toEqual(rows(2));
    expect(current.read(other, 'appserver')).toEqual(rows(3));
    expect(readFileSync(join(root, 'transcripts.json'), 'utf8')).toBe(source);
  }
  legacy(2, { [`${project}::claude`]: rows(2), [`${other}::appserver`]: rows(3) });
  storage.migrate();
  expect(existsSync(join(root, 'transcripts.json'))).toBe(false);
  expect(new TranscriptStorage(root).read(project, 'claude')).toEqual(rows(2));
});

function message(eventId: string, text: string, seq: number, sessionId = 'old-session'): StudioEvent {
  return { type: 'message.user', eventId, messageId: eventId, turnId: eventId, sessionId, text, seq, ts: seq };
}

it('merges preserved legacy and new destination events in order without changing event or message identities', () => {
  const old = [message('old-1', 'old first', 1), message('old-2', 'old second', 2)];
  const updated = { ...old[1]!, seq: 1 };
  const added = message('new-1', 'new chat', 2, 'new-session');
  const initial = new TranscriptStorage(root);
  initial.patch(project, 'claude', 0, [updated, added], 1);
  initial.patch(project, 'appserver', 0, rows(1), 2);
  initial.flush();
  const source = legacy(2, { [`${project}::claude`]: old, [`${other}::unknown`]: rows(1) });
  const expected = [old[0], { ...updated, seq: 2 }, { ...added, seq: 3 }];
  for (const storage of [new TranscriptStorage(root), new TranscriptStorage(root)]) {
    storage.migrate();
    expect(storage.read(project, 'claude')).toEqual(expected);
    expect(storage.read(project, 'appserver')).toEqual(rows(1));
    storage.migrate();
    expect(storage.read(project, 'claude')).toEqual(expected);
    expect(readFileSync(join(root, 'transcripts.json'), 'utf8')).toBe(source);
  }
});

it('prepends old history to a disjoint new session and preserves a cleared drawer after later writes and relaunch', () => {
  const old = [message('old-1', 'old history', 1)];
  const added = [message('new-1', 'new history', 1, 'new-session')];
  const initial = new TranscriptStorage(root);
  initial.patch(project, 'claude', 0, added, 1);
  initial.flush();
  legacy(2, { [`${project}::claude`]: old, [`${other}::unknown`]: rows(1) });
  const storage = new TranscriptStorage(root);
  storage.migrate();
  expect(storage.read(project, 'claude')).toEqual([old[0], { ...added[0], seq: 2 }]);
  storage.clear(project, 'claude');
  storage.patch(project, 'claude', 0, added, 2);
  storage.flush();
  const restarted = new TranscriptStorage(root);
  restarted.migrate();
  expect(restarted.read(project, 'claude')).toEqual(added);
  expect(JSON.parse(readFileSync(join(root, 'transcripts.json'), 'utf8'))).toEqual({
    version: 2, data: { byWorkspace: { [`${other}::unknown`]: rows(1) } },
  });
});

it('keeps a chat that moved in after its file was set aside', () => {
  legacy(2, { [`${project}::claude`]: rows(3) });
  const storage = new TranscriptStorage(root);
  storage.migrate();
  storage.setAside(project);
  storage.patch(project, 'claude', 0, rows(1), 1);
  storage.flush();
  expect(new TranscriptStorage(root).read(project, 'claude')).toHaveLength(1);
  const kept = readdirSync(join(root, 'transcripts')).filter(name => name.includes('.corrupt-'));
  expect(kept.map(name => (JSON.parse(readFileSync(join(root, 'transcripts', name), 'utf8')) as { data: { byHarness: { claude: unknown[] } } }).data.byHarness.claude.length)).toEqual([3]);
});

it('retains conflicting history instead of choosing an order that reverses an existing conversation', () => {
  const old = [message('old-1', 'first', 1), message('old-2', 'second', 2)];
  const storage = new TranscriptStorage(root);
  storage.patch(project, 'claude', 0, [old[1]!, old[0]!], 1);
  storage.flush();
  const destination = transcriptFilePath(root, project);
  const previous = readFileSync(destination, 'utf8');
  const source = legacy(2, { [`${project}::claude`]: old, [`${other}::claude`]: rows(2) });
  expect(() => storage.migrate()).toThrow('conflicting transcript migration order');
  expect(storage.read(other, 'claude')).toEqual(rows(2));
  expect(readFileSync(destination, 'utf8')).toBe(previous);
  expect(readFileSync(join(root, 'transcripts.json'), 'utf8')).toBe(source);
  expect(storage.rootsComplete()).toBe(false);
  const restarted = new TranscriptStorage(root);
  expect(() => restarted.migrate()).toThrow('conflicting transcript migration order');
  expect(restarted.rootsComplete()).toBe(false);
  restarted.clear(project, 'claude');
  restarted.migrate();
  expect(restarted.rootsComplete()).toBe(true);
});

it('reopens a removed Project for a fresh registration without reviving forgotten or pending history', () => {
  const storage = new TranscriptStorage(root);
  storage.patch(project, 'claude', 0, rows(2), 1);
  storage.patch(project, 'appserver', 0, rows(3), 2);
  storage.flush();
  storage.patch(project, 'claude', 2, rows(1), 3);
  storage.forget(project);
  expect(() => storage.clear(project, 'claude')).toThrow('forgotten');
  storage.reopen(project);
  for (const harness of ['claude', 'appserver'] as const) {
    expect(storage.read(project, harness)).toEqual([]);
    storage.clear(project, harness);
    storage.patch(project, harness, 0, rows(1), 4);
  }
  storage.reopen(project);
  expect(storage.flush()).toEqual({ [project]: 4 });
  const restarted = new TranscriptStorage(root);
  expect(restarted.read(project, 'claude')).toEqual(rows(1));
  expect(restarted.read(project, 'appserver')).toEqual(rows(1));
});

for (const collision of ['event', 'turn', 'block', 'message', 'tool', 'request', 'parent-tool']) {
  it(`refuses independent old and new chats with reused ${collision} identities without changing either history`, () => {
    const old: StudioEvent[] = [
      { ...message('e1', 'old prompt', 1), turnId: 't1' } as StudioEvent,
      { type: 'text.start', eventId: 'old-start', sessionId: 'old-session', seq: 2, ts: 2, blockId: 'b1' },
      { type: 'text.end', eventId: 'old-end', sessionId: 'old-session', seq: 3, ts: 3, blockId: 'b1', text: 'old answer' },
    ];
    const added: StudioEvent[] = [
      { ...message('e4', 'new prompt', 1, 'new-session'), turnId: 't2' } as StudioEvent,
      { type: 'text.start', eventId: 'new-start', sessionId: 'new-session', seq: 2, ts: 4, blockId: 'b2' },
      { type: 'text.end', eventId: 'new-end', sessionId: 'new-session', seq: 3, ts: 5, blockId: 'b2', text: 'new answer' },
    ];
    const oldMessage = old[0]!;
    const newMessage = added[0]!;
    if (collision === 'event') added[0] = { ...newMessage, eventId: oldMessage.eventId };
    if (collision === 'turn') added[0] = { ...newMessage, turnId: 't1' } as StudioEvent;
    if (collision === 'message') added[0] = { ...newMessage, messageId: 'e1' } as StudioEvent;
    if (collision === 'block') {
      added[1] = { ...added[1]!, blockId: 'b1' } as StudioEvent;
      added[2] = { ...added[2]!, blockId: 'b1' } as StudioEvent;
    }
    if (collision === 'tool' || collision === 'parent-tool' || collision === 'request') {
      old.push({ type: 'permission.requested', eventId: 'old-permission', sessionId: 'old-session', seq: 4, ts: 4, requestId: 'r1', toolCallId: 'tool1', toolName: 'Read', options: [] });
      if (collision === 'parent-tool') added[1] = { ...added[1]!, parentToolUseId: 'tool1' } as StudioEvent;
      else added.push({ type: 'permission.resolved', eventId: 'new-permission', sessionId: 'new-session', seq: 4, ts: 6, requestId: collision === 'request' ? 'r1' : 'r2', toolCallId: collision === 'tool' ? 'tool1' : 'tool2', outcome: 'allow_once' });
    }
    const storage = new TranscriptStorage(root);
    storage.patch(project, 'claude', 0, added, 1);
    storage.flush();
    const destination = transcriptFilePath(root, project);
    const previous = readFileSync(destination, 'utf8');
    const source = legacy(2, { [`${project}::claude`]: old, [`${other}::claude`]: rows(2), [`${other}::unknown`]: rows(1) });
    expect(() => storage.migrate()).toThrow('conflicting transcript migration identity');
    expect(storage.read(project, 'claude')).toEqual(added);
    expect(storage.read(other, 'claude')).toEqual(rows(2));
    expect(readFileSync(destination, 'utf8')).toBe(previous);
    expect(readFileSync(join(root, 'transcripts.json'), 'utf8')).toBe(source);
    expect(foldSessionState(storage.read(project, 'claude')).items.filter((item) => item.kind === 'assistant-text')).toMatchObject([{ text: 'new answer' }]);
    expect(foldSessionState(old).items.filter((item) => item.kind === 'assistant-text')).toMatchObject([{ text: 'old answer' }]);
  });
}

it('answers incomplete roots for future sources, malformed stores and unlistable directories', () => {
  legacy(99, {});
  expect(new TranscriptStorage(root).rootsComplete()).toBe(false);
  writeFileSync(join(root, 'transcripts.json'), 'not json');
  expect(new TranscriptStorage(root).rootsComplete()).toBe(false);
  rmSync(join(root, 'transcripts.json'));
  writeFileSync(join(root, 'transcripts'), 'not a directory');
  expect(new TranscriptStorage(root).rootsComplete()).toBe(false);
});

it('saves every Project it can when one of them cannot be written', () => {
  const storage = new TranscriptStorage(root);
  storage.patch(project, 'claude', 0, rows(2), 1);
  storage.patch(other, 'claude', 0, rows(3), 2);
  storage.flush();
  // A file from a build this one does not know: its own Project is read-only, the one beside it is not.
  writeFileSync(transcriptFilePath(root, project), JSON.stringify({ version: 99, data: { cwd: project, byHarness: {} } }));
  storage.patch(project, 'claude', 2, rows(1), 3);
  storage.patch(other, 'claude', 3, rows(1), 4);
  expect(storage.flush()).toEqual({ [other]: 4 });
  expect(readWith253(transcriptFilePath(root, other))).toEqual([...rows(3), ...rows(1)]);
  storage.settle();
  expect(existsSync(`${transcriptFilePath(root, other)}l`)).toBe(false);
  expect(readWithoutJournal(transcriptFilePath(root, other))).toEqual([...rows(3), ...rows(1)]);
});

it('keeps a prompt sent while two blocks are open, and settles both later', () => {
  const storage = new TranscriptStorage(root);
  storage.patch(project, 'claude', 0, [
    { type: 'text.start', seq: 1, blockId: 'a' },
    { type: 'thinking.start', seq: 2, blockId: 'b' },
    { type: 'text.delta', seq: 3, blockId: 'a', delta: 'half an answer' },
    { type: 'thinking.delta', seq: 4, blockId: 'b', delta: 'half a thought' },
    { type: 'message.user', seq: 5, turnId: 't1', text: 'Also widen the header.' },
  ] as StudioEvent[], 1);
  storage.flush();
  const held = new TranscriptStorage(root).read(project, 'claude');
  expect(held.map(event => event.type)).toEqual(['text.start', 'thinking.start', 'message.user', 'text.end', 'thinking.end']);
  expect(held.at(-2)).toMatchObject({ type: 'text.end', text: 'half an answer' });
  expect(held.at(-1)).toMatchObject({ type: 'thinking.end', text: 'half a thought' });
  storage.patch(project, 'claude', 5, [
    { type: 'text.end', seq: 6, blockId: 'a', text: 'a whole answer' },
    { type: 'thinking.end', seq: 7, blockId: 'b', text: 'a whole thought' },
  ] as StudioEvent[], 2);
  storage.flush();
  // The record under them replaces the held rows rather than adding to them.
  const settled = new TranscriptStorage(root).read(project, 'claude');
  expect(settled.map(event => event.type)).toEqual(['text.start', 'thinking.start', 'message.user', 'text.end', 'thinking.end']);
  expect(settled.at(-2)).toMatchObject({ text: 'a whole answer' });
  expect(settled.at(-1)).toMatchObject({ text: 'a whole thought' });
});

it('keeps every row before a journal line it cannot read, and the whole journal beside them', () => {
  const journal = `${transcriptFilePath(root, project)}l`;
  const storage = new TranscriptStorage(root);
  for (let count = 0; count < 9; count += 1) {
    storage.patch(project, 'claude', count, rows(9).slice(count, count + 1), count + 1);
    storage.flush();
  }
  const lines = readFileSync(journal, 'utf8').split('\n');
  lines[5] = lines[5]!.slice(0, -4);
  const damaged = lines.join('\n');
  writeFileSync(journal, damaged);
  const reopened = new TranscriptStorage(root);
  expect(reopened.read(project, 'claude')).toEqual(rows(5));
  expect(setAside()).toEqual([damaged]);
  reopened.patch(project, 'claude', 5, rows(1), 10);
  reopened.flush();
  expect(new TranscriptStorage(root).read(project, 'claude')).toEqual([...rows(5), ...rows(1)]);
  expect(setAside()).toEqual([damaged]);
});

it('refuses to load a damaged main file, and keeps both files when a save replaces it', () => {
  const path = transcriptFilePath(root, project);
  const storage = new TranscriptStorage(root);
  storage.patch(project, 'claude', 0, rows(5), 1);
  storage.flush();
  const records = readFileSync(`${path}l`, 'utf8');
  writeFileSync(path, '{"version":1,"da');
  const reopened = new TranscriptStorage(root);
  expect(() => reopened.read(project, 'claude', 'refuse')).toThrow();
  expect(readFileSync(`${path}l`, 'utf8')).toBe(records);
  reopened.patch(project, 'claude', 0, rows(1), 2);
  reopened.flush();
  expect(setAside().sort()).toEqual(['{"version":1,"da', records].sort());
  expect(new TranscriptStorage(root).read(project, 'claude')).toEqual(rows(1));
});

it('writes the whole chat again when its main file is removed while it is loaded', () => {
  const path = transcriptFilePath(root, project);
  const storage = new TranscriptStorage(root);
  storage.patch(project, 'claude', 0, rows(3), 1);
  storage.flush();
  storage.settle();
  rmSync(path);
  storage.patch(project, 'claude', 3, rows(1), 2);
  storage.flush();
  expect(new TranscriptStorage(root).read(project, 'claude')).toEqual([...rows(3), ...rows(1)]);
});

it('adds only its new rows to the journal while a block stays open', () => {
  const path = transcriptFilePath(root, project);
  const journal = `${path}l`;
  const row = (seq: number, rest: object): StudioEvent => ({ sessionId: 's', eventId: `e${String(seq)}`, seq, ts: seq, ...rest } as StudioEvent);
  const events = [row(1, { type: 'text.start', blockId: 'b' }), row(2, { type: 'text.delta', blockId: 'b', delta: 'so far' })];
  const storage = new TranscriptStorage(root);
  storage.patch(project, 'claude', 0, events, 1);
  let smallest = Infinity;
  let largest = 0;
  for (let index = 0; index < 40; index += 1) {
    const before = existsSync(journal) ? statSync(journal).size : 0;
    events.push(row(events.length + 1, { type: 'message.user', turnId: 't1', text: 'x'.repeat(1_000) }));
    storage.patch(project, 'claude', events.length - 1, events.slice(-1), index + 2);
    storage.flush();
    if (index === 0) continue;
    smallest = Math.min(smallest, statSync(journal).size - before);
    largest = Math.max(largest, statSync(journal).size - before);
  }
  expect(largest).toBeLessThan(smallest * 1.1);
  const settled = [events[0]!, ...events.slice(2)];
  expect(readWith253(path)).toMatchObject([...settled, { type: 'text.end', text: 'so far' }]);
  // The event log drops a block's chunks when it ends, so every row after its start arrives again.
  const end = row(events.length + 1, { type: 'text.end', blockId: 'b', text: 'whole' });
  storage.patch(project, 'claude', 1, [...settled.slice(1), end], 99);
  const before = statSync(journal).size;
  storage.flush();
  expect(statSync(journal).size - before).toBeLessThan(1_000);
  expect(readWith253(path)).toEqual([...settled, end]);
  expect(new TranscriptStorage(root).read(project, 'claude')).toEqual([...settled, end]);
});

it('keeps every row whichever step of a fold a kill lands on', () => {
  const path = transcriptFilePath(root, project);
  const temporary = `${path}.${String(process.pid)}.tmp`;
  const storage = new TranscriptStorage(root);
  storage.patch(project, 'claude', 0, rows(3), 1);
  storage.flush();
  storage.settle();
  storage.patch(project, 'claude', 3, rows(4).slice(3), 2);
  storage.flush();
  const before = { main: readFileSync(path), journal: readFileSync(`${path}l`) };
  storage.settle();
  const folded = readFileSync(path);
  expect(existsSync(`${path}l`)).toBe(false);
  const steps = [
    { main: before.main, journal: before.journal, temporary: folded.subarray(0, 40) },
    { main: before.main, journal: before.journal, temporary: folded },
    { main: folded, journal: before.journal, temporary: undefined },
    { main: folded, journal: undefined, temporary: undefined },
  ];
  for (const step of steps) {
    for (const [file, bytes] of [[path, step.main], [`${path}l`, step.journal], [temporary, step.temporary]] as const) {
      if (bytes === undefined) rmSync(file, { force: true });
      else writeFileSync(file, bytes);
    }
    const reopened = new TranscriptStorage(root);
    expect(reopened.read(project, 'claude')).toEqual(rows(4));
    reopened.patch(project, 'claude', 4, rows(5).slice(4), 3);
    reopened.flush();
    expect(new TranscriptStorage(root).read(project, 'claude')).toEqual(rows(5));
    expect(readWith253(path)).toEqual(rows(5));
  }
  expect(setAside()).toEqual([]);
});

it('folds the small chats at quit and leaves a large one whole in its two files', () => {
  const storage = new TranscriptStorage(root);
  const large = [{ type: 'message.user', seq: 1, text: 'x'.repeat(FOLD_AT_QUIT_BYTES) } as StudioEvent];
  storage.patch(project, 'claude', 0, large, 1);
  storage.patch(other, 'claude', 0, rows(3), 2);
  storage.flush();
  storage.settle();
  expect(existsSync(`${transcriptFilePath(root, project)}l`)).toBe(true);
  expect(existsSync(`${transcriptFilePath(root, other)}l`)).toBe(false);
  expect(readWithoutJournal(transcriptFilePath(root, other))).toEqual(rows(3));
  const reopened = new TranscriptStorage(root);
  expect(reopened.read(project, 'claude')).toEqual(large);
  expect(reopened.read(other, 'claude')).toEqual(rows(3));
});

it('leaves a newer journal alone while the old shared file still holds rows for its chat', () => {
  const path = transcriptFilePath(root, project);
  const storage = new TranscriptStorage(root);
  storage.patch(project, 'claude', 0, rows(2), 1);
  storage.flush();
  appendFileSync(`${path}l`, '{"version":99}\n');
  const saved = [readFileSync(path, 'utf8'), readFileSync(`${path}l`, 'utf8')];
  legacy(2, { [`${project}::appserver`]: rows(3) });
  expect(() => new TranscriptStorage(root).migrate()).toThrow('newer');
  expect([readFileSync(path, 'utf8'), readFileSync(`${path}l`, 'utf8')]).toEqual(saved);
  expect(existsSync(join(root, 'transcripts.json'))).toBe(true);
});

it('replaces rows written past an open block when another session reuses their ids', () => {
  const row = (seq: number, rest: object): StudioEvent => ({ sessionId: 's', eventId: `e${String(seq)}`, seq, ts: seq, ...rest } as StudioEvent);
  const storage = new TranscriptStorage(root);
  storage.patch(project, 'claude', 0, [row(1, { type: 'text.start', blockId: 'b' }), row(2, { type: 'message.user', turnId: 't1', text: 'first' })], 1);
  storage.flush();
  const replacement = [row(1, { type: 'message.user', turnId: 't1', text: 'second' }), row(2, { type: 'message.user', turnId: 't2', text: 'third' })];
  storage.patch(project, 'claude', 0, replacement, 2);
  storage.flush();
  expect(new TranscriptStorage(root).read(project, 'claude')).toEqual(replacement);
});

it('saves without rewriting the chat while the old shared file keeps an entry nothing can move', () => {
  const path = transcriptFilePath(root, project);
  legacy(2, { [`${project}::claude`]: rows(3), [`${other}::unknown`]: rows(1) });
  const storage = new TranscriptStorage(root);
  storage.migrate();
  const { ino } = statSync(path);
  for (let count = 3; count < 6; count += 1) {
    // A row from main carries its absent fields as undefined, and the saved one leaves them out.
    storage.patch(project, 'claude', count, [{ ...rows(count + 1)[count]!, raw: undefined } as StudioEvent], count);
    storage.flush();
  }
  expect(statSync(path).ino).toBe(ino);
  expect(existsSync(join(root, 'transcripts.json'))).toBe(true);
  expect(new TranscriptStorage(root).read(project, 'claude')).toEqual(rows(6));
});

it('keeps a journal whose main file is gone when old rows move in beside it', () => {
  const path = transcriptFilePath(root, project);
  const storage = new TranscriptStorage(root);
  storage.patch(project, 'claude', 0, rows(4), 1);
  storage.flush();
  const records = readFileSync(`${path}l`, 'utf8');
  rmSync(path);
  legacy(2, { [`${project}::claude`]: rows(2) });
  new TranscriptStorage(root).migrate();
  expect(new TranscriptStorage(root).read(project, 'claude')).toEqual(rows(2));
  expect(setAside()).toEqual([records]);
});

it('answers that the chats it holds are all accounted for without reading them again', () => {
  const path = transcriptFilePath(root, project);
  const storage = new TranscriptStorage(root);
  storage.patch(project, 'claude', 0, rows(3), 1);
  storage.flush();
  const reads = spyOn(stateFiles, 'readStateFile');
  try {
    expect(storage.rootsComplete()).toBe(true);
    expect(reads.mock.calls.filter(([file]) => file === path)).toEqual([]);
  } finally { reads.mockRestore(); }
});

const PICTURE = 'aaaaaaaaaaaa-11111111-1111-4111-8111-111111111111';

function picture(seq: number): StudioEvent {
  return { ...rows(seq)[seq - 1]!, attachments: [{ id: PICTURE }] } as StudioEvent;
}

/** Runs the real cleanup over one stored picture and answers whether it is still there. */
function keepsPicture(storage: TranscriptStorage): boolean {
  const directory = join(root, 'image-blobs', PICTURE.slice(0, 12));
  const file = join(directory, PICTURE.slice(13));
  mkdirSync(directory, { recursive: true });
  writeFileSync(file, 'picture');
  const request = { root, canvasDir: join(root, 'canvas'), roots: [], signal: new SharedArrayBuffer(4), version: 0 };
  sweepStoredImages(request, () => ({ roots: storage.roots(), complete: storage.rootsComplete() }));
  return existsSync(file);
}

function savedChat(): { path: string; storage: TranscriptStorage } {
  const storage = new TranscriptStorage(root);
  // A row from main carries its absent fields as undefined, and the saved one leaves them out.
  storage.patch(project, 'claude', 0, rows(2).map(row => ({ ...row, raw: undefined }) as StudioEvent), 1);
  storage.flush();
  return { path: transcriptFilePath(root, project), storage };
}

it('deletes only a picture no chat names, a journal a kill cut short included', () => {
  const { path, storage } = savedChat();
  expect(keepsPicture(storage)).toBe(false);
  appendFileSync(`${path}l`, '{"events":["unfinished');
  expect(keepsPicture(new TranscriptStorage(root))).toBe(false);
  storage.patch(project, 'claude', 2, [picture(3)], 2);
  expect(storage.rootsComplete()).toBe(true);
  expect(keepsPicture(storage)).toBe(true);
});

it('deletes no picture once something else has written a chat it holds, the next save included', () => {
  const { path, storage } = savedChat();
  storage.settle();
  stateFiles.writeStateFile(path, 1, { cwd: project, journalId: 'theirs', byHarness: { claude: [...rows(2), picture(3)] } });
  expect(keepsPicture(storage)).toBe(true);
  storage.patch(project, 'claude', 2, rows(3).slice(2), 2);
  expect(storage.flush()).toEqual({ [project]: 2 });
  expect(keepsPicture(storage)).toBe(true);
});

it('deletes no picture once something else has added to or emptied the journal of a chat it holds', () => {
  const { storage } = savedChat();
  const theirs = new TranscriptStorage(root);
  theirs.patch(project, 'claude', 2, [picture(3)], 1);
  theirs.flush();
  expect(keepsPicture(storage)).toBe(true);
  writeFileSync(`${transcriptFilePath(root, project)}l`, '');
  expect(keepsPicture(storage)).toBe(true);
});

it('deletes no picture beside a chat that appeared after it started', () => {
  const { storage } = savedChat();
  storage.roots();
  const theirs = new TranscriptStorage(root);
  theirs.patch(other, 'claude', 0, [picture(1)], 1);
  theirs.flush();
  expect(keepsPicture(storage)).toBe(true);
});

it('deletes no picture while a chat cannot be read, whether it was loaded before or not', () => {
  const { path, storage } = savedChat();
  writeFileSync(path, '{"version":1,"da');
  expect(keepsPicture(storage)).toBe(true);
  expect(keepsPicture(new TranscriptStorage(root))).toBe(true);
});

it('deletes no picture while rows are set aside from a journal it could not read', () => {
  const { path } = savedChat();
  appendFileSync(`${path}l`, `{"broken ${PICTURE}\n`);
  const reopened = new TranscriptStorage(root);
  expect(reopened.read(project, 'claude')).toEqual(rows(2));
  expect(setAside()).toHaveLength(1);
  expect(keepsPicture(reopened)).toBe(true);
  reopened.settle();
  expect(keepsPicture(new TranscriptStorage(root))).toBe(true);
});

it('deletes no picture beside a journal whose main file is gone', () => {
  const { path, storage } = savedChat();
  rmSync(path);
  expect(keepsPicture(storage)).toBe(true);
  expect(keepsPicture(new TranscriptStorage(root))).toBe(true);
});

it('knows a chat it has just moved out of the old shared file', () => {
  legacy(2, { [`${project}::claude`]: rows(2) });
  const storage = new TranscriptStorage(root);
  storage.migrate();
  expect(storage.rootsComplete()).toBe(true);
});

it('saves a chat that could not be read at startup once the old shared file is moved', () => {
  savedChat();
  legacy(2, { [`${project}::claude`]: rows(1), [`${other}::unknown`]: rows(1) });
  const path = transcriptFilePath(root, project);
  const read = stateFiles.readStateFile;
  let refused = false;
  const reads = spyOn(stateFiles, 'readStateFile').mockImplementation((file, ...rest) => {
    if (file !== path || refused) return read(file, ...rest);
    refused = true;
    throw new Error('EIO');
  });
  try {
    const storage = new TranscriptStorage(root);
    storage.migrate();
    storage.patch(project, 'claude', 2, rows(3).slice(2), 2);
    expect(storage.flush()).toEqual({ [project]: 2 });
  } finally { reads.mockRestore(); }
  expect(new TranscriptStorage(root).read(project, 'claude')).toEqual(rows(3));
});

function alsoOpen(): TranscriptStorage {
  const theirs = new TranscriptStorage(root);
  theirs.read(project, 'claude');
  return theirs;
}

function rowsSetAside(): StudioEvent[] {
  const files = setAside().filter(text => text.startsWith('{')).map(text => JSON.parse(text) as { data: { byHarness: { claude?: StudioEvent[] } } });
  return files.flatMap(file => file.data.byHarness.claude ?? []);
}

const theirRow = { ...rows(3)[2]!, text: 'theirs' } as StudioEvent;

describe.each<[string, (path: string) => void, StudioEvent[]]>([
  ['its journal is deleted', path => rmSync(`${path}l`), []],
  ['its main file is deleted', path => rmSync(path), []],
  ['a second Onlook folds its journal away', () => alsoOpen().settle(), []],
  ['a second Onlook saves into it', () => {
    const theirs = alsoOpen();
    theirs.patch(project, 'claude', 2, [theirRow], 1);
    theirs.flush();
  }, [theirRow]],
  ['a second Onlook saves into it and quits', () => {
    const theirs = alsoOpen();
    theirs.patch(project, 'claude', 2, [theirRow], 1);
    theirs.flush();
    theirs.settle();
  }, [theirRow]],
  ['its main file is replaced by a shorter one', path => {
    stateFiles.writeStateFile(path, 1, { cwd: project, journalId: 'theirs', byHarness: { claude: rows(1) } });
  }, []],
  ['its journal is overwritten with something else', path => writeFileSync(`${path}l`, `${'x'.repeat(4000)}\n`), []],
])('while a chat is open and %s', (_name, change, onlyTheirs) => {
  it('saves every row, and keeps the ones only the other writer had', () => {
    const { path, storage } = savedChat();
    storage.patch(project, 'appserver', 0, rows(2), 1);
    storage.flush();
    change(path);
    for (let count = 3; count < 6; count += 1) {
      storage.patch(project, 'claude', count - 1, rows(count).slice(-1), count);
      expect(storage.flush()).toEqual({ [project]: count });
    }
    const reopened = new TranscriptStorage(root);
    expect(reopened.read(project, 'claude')).toEqual(rows(5));
    expect(reopened.read(project, 'appserver')).toEqual(rows(2));
    expect(rowsSetAside()).toEqual(onlyTheirs);
  });

  it('starts a new chat', () => {
    const { path, storage } = savedChat();
    storage.patch(project, 'appserver', 0, rows(2), 1);
    storage.flush();
    change(path);
    storage.clear(project, 'claude');
    const reopened = new TranscriptStorage(root);
    expect(reopened.read(project, 'claude')).toEqual([]);
    expect(reopened.read(project, 'appserver')).toEqual(rows(2));
    expect(rowsSetAside()).toEqual(onlyTheirs);
  });
});

it.each(['main file', 'journal'])('leaves a chat alone once a newer Onlook has written its %s', (file) => {
  const { path, storage } = savedChat();
  if (file === 'journal') appendFileSync(`${path}l`, '{"version":99}\n');
  else writeFileSync(path, '{"version":99,"data":{}}');
  const saved = [readFileSync(path, 'utf8'), readFileSync(`${path}l`, 'utf8')];
  storage.patch(project, 'claude', 2, rows(3).slice(2), 2);
  expect(() => storage.flush()).toThrow('newer');
  expect([readFileSync(path, 'utf8'), readFileSync(`${path}l`, 'utf8')]).toEqual(saved);
  expect(setAside()).toEqual([]);
});

it('never writes over a chat it could not load', () => {
  const { path } = savedChat();
  const saved = [readFileSync(path, 'utf8'), readFileSync(`${path}l`, 'utf8')];
  const storage = new TranscriptStorage(root);
  const journal = spyOn(journalFiles, 'readJournal').mockImplementation(() => { throw new Error('EIO'); });
  try {
    expect(() => { storage.patch(project, 'claude', 0, rows(1), 1); }).toThrow('EIO');
    expect(storage.flush()).toEqual({});
    storage.settle();
  } finally { journal.mockRestore(); }
  expect([readFileSync(path, 'utf8'), readFileSync(`${path}l`, 'utf8')]).toEqual(saved);
});

it('folds the other chats at quit when one cannot be folded', () => {
  const { path, storage } = savedChat();
  storage.patch(other, 'claude', 0, rows(20), 1);
  storage.flush();
  mkdirSync(`${path}.${String(process.pid)}.tmp`);
  storage.settle();
  expect(existsSync(`${path}l`)).toBe(true);
  expect(existsSync(`${transcriptFilePath(root, other)}l`)).toBe(false);
  const reopened = new TranscriptStorage(root);
  expect(reopened.read(project, 'claude')).toEqual(rows(2));
  expect(reopened.read(other, 'claude')).toEqual(rows(20));
});

it('saves without reading the chat again while the old shared file keeps an entry nothing can move', () => {
  const path = transcriptFilePath(root, project);
  legacy(2, { [`${project}::claude`]: rows(2), [`${other}::unknown`]: rows(1) });
  const storage = new TranscriptStorage(root);
  storage.migrate();
  const reads = spyOn(stateFiles, 'readStateFile');
  try {
    storage.patch(project, 'claude', 2, rows(3).slice(2), 1);
    storage.flush();
    expect(reads.mock.calls.filter(([file]) => file === path)).toEqual([]);
  } finally { reads.mockRestore(); }
  legacy(2, { [`${other}::claude`]: rows(4) });
  storage.patch(project, 'claude', 3, rows(4).slice(3), 2);
  storage.flush();
  expect(new TranscriptStorage(root).read(other, 'claude')).toEqual(rows(4));
});

it('keeps a journal it cannot read before writing the chat over it', () => {
  const { path, storage } = savedChat();
  const unreadable = `${'x'.repeat(4000)}\n`;
  writeFileSync(`${path}l`, unreadable);
  storage.patch(project, 'claude', 2, rows(3).slice(2), 2);
  storage.flush();
  expect(setAside()).toEqual([unreadable]);
});

it('keeps what a second Onlook added when this one quits or writes the whole chat', () => {
  const { path, storage } = savedChat();
  const theirs = alsoOpen();
  theirs.patch(project, 'claude', 2, [theirRow], 1);
  theirs.flush();
  const saved = readFileSync(`${path}l`, 'utf8');
  storage.settle();
  expect(readFileSync(`${path}l`, 'utf8')).toBe(saved);
  storage.patch(project, 'claude', 0, rows(3), 2);
  storage.flush();
  expect(new TranscriptStorage(root).read(project, 'claude')).toEqual(rows(3));
  expect(setAside().join()).toContain('"text":"theirs"');
});
