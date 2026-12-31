import { afterAll, beforeEach, expect, it, spyOn } from 'bun:test';
import { foldSessionState, type StudioEvent } from '@studio/events';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cleanupTempFixtures, makeStateRoot } from '@studio/fixtures';
import { canonicalPath } from '../lib/canonical-path.js';
import * as stateFiles from '../state/file.js';
import * as journalFiles from './transcript-journal.js';
import { readWithoutJournal } from './checkpoint-reader.test-support.js';
import { TranscriptStorage, transcriptFilePath } from './transcript-storage.js';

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
  // What a crash between a record and the fold that absorbs it leaves, except unreadable.
  writeFileSync(journal, 'not a transcript journal\n');
  const restarted = new TranscriptStorage(root);
  expect(restarted.read(project, 'claude')).toEqual(rows(3));
  expect(existsSync(journal)).toBe(false);
  expect(readdirSync(join(root, 'transcripts')).some(name => name.includes('.corrupt-'))).toBe(true);
  restarted.patch(project, 'claude', 3, rows(1), 4);
  restarted.flush();
  expect(new TranscriptStorage(root).read(project, 'claude')).toEqual([...rows(3), ...rows(1)]);
});

it('takes a cleared chat out of the saved file, not only out of the chat', () => {
  const storage = new TranscriptStorage(root);
  storage.patch(project, 'claude', 0, [{ type: 'message.user', seq: 1, turnId: 't1', text: 'A line only this chat had.' } as StudioEvent], 1);
  storage.flush();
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

it('ignores records an older build left behind when it rewrote the checkpoint without the epoch', () => {
  const path = transcriptFilePath(root, project);
  const first = new TranscriptStorage(root);
  first.patch(project, 'claude', 0, rows(2), 1);
  first.flush();
  first.patch(project, 'claude', 2, rows(1), 2);
  first.flush();
  const epoch = (stateFiles.readStateFile(path, 1) as { data: { journalId?: string } }).data.journalId;
  // What a crash between a record and the fold that absorbs it leaves behind, written by its own writer.
  journalFiles.appendJournal(`${path}l`, 0, { cwd: project, journalId: epoch, harness: 'claude', start: 3, events: rows(1) });
  // What a build that ignores the journal leaves: its own rows in the checkpoint, no epoch, the journal untouched.
  stateFiles.writeStateFile(path, 1, { cwd: project, byHarness: { claude: [...rows(2), ...rows(1), ...rows(1)] } });
  const reopened = new TranscriptStorage(root);
  expect(reopened.read(project, 'claude')).toHaveLength(4);
  reopened.patch(project, 'claude', 4, rows(1), 3);
  reopened.flush();
  expect(new TranscriptStorage(root).read(project, 'claude')).toHaveLength(5);
  // The records it left are gone with the fold that replaced them, never replayed over the chat.
  expect(existsSync(`${path}l`)).toBe(false);
  expect(readWithoutJournal(path)).toHaveLength(5);
});

it('folds a record an interrupted fold left behind before the next save answers', () => {
  const path = transcriptFilePath(root, project);
  const first = new TranscriptStorage(root);
  first.patch(project, 'claude', 0, rows(3), 1);
  first.flush();
  const epoch = (stateFiles.readStateFile(path, 1) as { data: { journalId?: string } }).data.journalId;
  // A completed row the journal took, and the fold behind it never absorbed.
  journalFiles.appendJournal(`${path}l`, 0, { cwd: project, journalId: epoch, harness: 'claude', start: 3, events: rows(1) });
  const reopened = new TranscriptStorage(root);
  expect(reopened.read(project, 'claude')).toEqual([...rows(3), ...rows(1)]);
  // A save with nothing of its own to append: the chat is mid-block, so no record is due.
  reopened.patch(project, 'claude', 4, [
    { type: 'text.start', seq: 5, blockId: 'b1' },
    { type: 'text.delta', seq: 6, blockId: 'b1', delta: 'still writing' },
  ] as StudioEvent[], 2);
  expect(reopened.flush()).toEqual({ [project]: 2 });
  // Whatever this save called saved is in the file a build without the journal reads.
  expect(readWithoutJournal(path)).toEqual([...rows(3), ...rows(1)]);
  expect(existsSync(`${path}l`)).toBe(false);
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
  it(`hands ${chat} to a build that reads only the checkpoint after a crash`, () => {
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
    const seen = readWithoutJournal(path);
    expect(seen.map(event => event.type)).toEqual(settled);
    expect(seen.find(event => event.type === 'text.end' && event.blockId === 'b1')).toMatchObject({ text: 'Done: the header stays put.' });

    // That build takes a turn of its own and saves it the only way it knows: the checkpoint, no epoch.
    const theirs = [...seen, { type: 'message.user', seq: 11, turnId: 't2', text: 'and the footer' } as StudioEvent];
    stateFiles.writeStateFile(path, 1, { cwd: project, byHarness: { claude: theirs } });

    // Back on this build: everything either of them saved is still in the chat and still in the file.
    const upgraded = new TranscriptStorage(root);
    expect(upgraded.read(project, 'claude')).toEqual(theirs);
    upgraded.patch(project, 'claude', theirs.length, [
      { type: 'text.start', seq: 12, blockId: 'b2' },
      { type: 'text.end', seq: 13, blockId: 'b2', text: 'Footer too.' },
    ] as StudioEvent[], 3);
    upgraded.flush();
    expect(readWithoutJournal(path).map(event => event.type)).toEqual([...settled, 'message.user', 'text.start', 'text.end']);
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
    if (operation === 'flush') storage.flush();
    else storage.clear(project, 'claude');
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
  // The record it retried is in the saved file, once, and the journal that carried it is gone.
  expect(readWithoutJournal(transcriptFilePath(root, project))).toEqual(rows(4));
  expect(existsSync(`${transcriptFilePath(root, project)}l`)).toBe(false);
});

it('appends completed blocks to the saved file and drops unfinished blocks after a crash', () => {
  const path = transcriptFilePath(root, project);
  const storage = new TranscriptStorage(root);
  const history = rows(4_101);
  storage.patch(project, 'claude', 0, history, 1);
  storage.flush();
  expect(readWithoutJournal(path)).toEqual(history);
  const start = { type: 'text.start', seq: 4_102, blockId: 'b1' } as StudioEvent;
  storage.patch(project, 'claude', history.length, [start, { type: 'text.delta', seq: 4_103, blockId: 'b1', delta: 'unfinished' } as StudioEvent], 2);
  storage.flush();
  // The block is still open, so nothing of it is stored and the file has not moved.
  expect(new TranscriptStorage(root).read(project, 'claude')).toEqual(history);
  expect(readWithoutJournal(path)).toEqual(history);
  storage.patch(project, 'claude', history.length + 2, [{ type: 'text.end', seq: 4_104, blockId: 'b1', text: 'finished' } as StudioEvent], 3);
  storage.flush();
  const restored = new TranscriptStorage(root).read(project, 'claude');
  expect(restored.filter((event) => event.type === 'text.delta')).toEqual([]);
  expect(restored.at(-1)).toMatchObject({ type: 'text.end', text: 'finished' });
  expect(readWithoutJournal(path).at(-1)).toMatchObject({ type: 'text.end', text: 'finished' });
});

it('recovers a torn final JSONL transaction before appending again', () => {
  const path = transcriptFilePath(root, project);
  const storage = new TranscriptStorage(root);
  storage.patch(project, 'claude', 0, rows(3), 1);
  storage.flush();
  const journal = `${path}l`;
  const epoch = (stateFiles.readStateFile(path, 1) as { data: { journalId?: string } }).data.journalId;
  // A crash during the record after this one leaves the bytes it got as far as writing.
  journalFiles.appendJournal(journal, 0, { cwd: project, journalId: epoch, harness: 'claude', start: 3, events: rows(1) });
  appendFileSync(journal, Buffer.from('{"events":["unfinished 🟢').subarray(0, -2));
  const recovered = new TranscriptStorage(root);
  expect(recovered.read(project, 'claude')).toEqual([...rows(3), ...rows(1)]);
  recovered.patch(project, 'claude', 4, rows(1), 2);
  recovered.flush();
  expect(readFileSync(path, 'utf8')).not.toContain('unfinished');
  expect(new TranscriptStorage(root).read(project, 'claude')).toEqual([...rows(3), ...rows(1), ...rows(1)]);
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
  expect(readWithoutJournal(transcriptFilePath(root, other))).toEqual([...rows(3), ...rows(1)]);
  expect(() => storage.settle()).toThrow('newer');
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

it('folds the journal into the checkpoint before it outgrows the chat', () => {
  const storage = new TranscriptStorage(root);
  const journal = `${transcriptFilePath(root, project)}l`;
  const sizes: number[] = [];
  for (let turn = 1; turn <= 12; turn += 1) {
    storage.patch(project, 'claude', turn - 1, [{
      type: 'message.user', seq: turn, turnId: `t${String(turn)}`, text: 'a line of the conversation. '.repeat(4_000),
    } as StudioEvent], turn);
    storage.flush();
    sizes.push(existsSync(journal) ? statSync(journal).size : 0);
  }
  // Folded at least once on the way, and never allowed to reach twice its bound.
  expect(sizes.slice(1).includes(0)).toBe(true);
  expect(Math.max(...sizes)).toBeLessThan(2 << 20);
  expect(new TranscriptStorage(root).read(project, 'claude')).toHaveLength(12);
  expect(readWithoutJournal(transcriptFilePath(root, project)).length).toBeGreaterThan(0);
});
