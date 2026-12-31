import type { StudioEvent } from '@studio/events';
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { existsSync, readFileSync, readdirSync, renameSync, rmSync, statSync, truncateSync } from 'node:fs';
import { basename, join } from 'node:path';
import { canonicalPath } from '../lib/canonical-path.js';
import { writeAtomicFile } from '../fs-atomic.js';
import { EventImageRoots } from '../images/event-roots.js';
import { log } from '../log/index.js';
import { canWriteStateFile, eraseStateFile, readStateFile, stateFileStamp, writeStateFile } from '../state/file.js';
import type { SessionHarness } from './backend.js';
import { isStoredHarness, STORED_HARNESSES } from './harness.js';
import { hasAgentAnswer, transcriptKey, type ProjectTranscripts } from './transcript-protocol.js';
import { appendJournal, compactCompletedBlocks, completedPrefix, DamagedJournal, JournalChanged, journalEndsAt, readJournal, type JournalRead, type JournalTransaction } from './transcript-journal.js';
import { decodeChatEvent, encodeChatEvent, type StoredChatEvent } from './chat-attachment-storage.js';

const logger = log('transcripts');

/** Unchanged on purpose: the journal rides beside the checkpoint so a build without it still reads the chat (ONL-3441). */
const TRANSCRIPT_FILE_VERSION = 1;
const PROJECT_QUARANTINE = /^[a-f0-9]{64}\.json\.corrupt-[a-f0-9-]+$/;

function transcriptProjectPaths(root: string, cwd: string): string[] {
  const path = transcriptFilePath(root, cwd);
  const directory = join(root, 'transcripts');
  let names: string[];
  try {
    names = readdirSync(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [path];
    throw error;
  }
  return [path, `${path}l`, ...names.filter(name => name.startsWith(`${basename(path)}.corrupt-`) && PROJECT_QUARANTINE.test(name))
    .map(name => join(directory, name))];
}
export const TRANSCRIPT_SAVE_DELAY_MS = 1_500;
/** All the chats a quit folds, together: a chat it leaves out keeps its newest rows in the journal, which 2.1.0 and earlier never read (ONL-3797). */
export const FOLD_AT_QUIT_BYTES = 16 << 20;

export function transcriptFilePath(root: string, cwd: string): string {
  const hash = createHash('sha256').update(cwd).digest('hex');
  return join(root, 'transcripts', `${hash}.json`);
}

function eventsFrom(value: unknown, onLegacy?: () => void): StudioEvent[] {
  if (!Array.isArray(value)) throw new Error('invalid transcript events');
  if (!value.every((event: unknown) => typeof event === 'object' && event !== null &&
    typeof (event as StudioEvent).seq === 'number' && typeof (event as StudioEvent).type === 'string')) {
    throw new Error('invalid transcript event');
  }
  return (value as StoredChatEvent[]).map(event => decodeChatEvent(event, onLegacy));
}

function projectFrom(value: unknown, onLegacy?: () => void): ProjectTranscripts {
  if (typeof value !== 'object' || value === null) throw new Error('invalid transcript Project');
  const data = value as Partial<ProjectTranscripts>;
  if (typeof data.cwd !== 'string' || typeof data.byHarness !== 'object' || data.byHarness === null) {
    throw new Error('invalid transcript ownership');
  }
  const byHarness: ProjectTranscripts['byHarness'] = {};
  for (const harness of STORED_HARNESSES) {
    const rows = data.byHarness[harness];
    if (rows !== undefined) byHarness[harness] = eventsFrom(rows, onLegacy);
  }
  return { cwd: data.cwd, byHarness, ...(typeof data.journalId === 'string' ? { journalId: data.journalId } : {}) };
}

function writeProjectCheckpoint(path: string, project: ProjectTranscripts): boolean {
  const byHarness: Partial<Record<SessionHarness, StoredChatEvent[]>> = {};
  for (const harness of STORED_HARNESSES) {
    const events = project.byHarness[harness];
    if (events !== undefined) byHarness[harness] = events.map(encodeChatEvent);
  }
  return writeStateFile(path, TRANSCRIPT_FILE_VERSION, { ...project, byHarness });
}

export function canForgetProjectTranscripts(root: string, cwd: string): boolean {
  try {
    if (!transcriptProjectPaths(root, cwd).filter(path => !path.endsWith('.jsonl')).every(path => canWriteStateFile(path, TRANSCRIPT_FILE_VERSION))) return false;
    let project: ProjectTranscripts = { cwd, byHarness: {} };
    try {
      const file = readStateFile(transcriptFilePath(root, cwd), TRANSCRIPT_FILE_VERSION);
      if (file.kind === 'data') project = projectFrom(file.data);
    } catch (error) {
      if (!(error instanceof SyntaxError) && !(error instanceof Error && error.message.startsWith('invalid transcript'))) throw error;
    }
    readJournal(`${transcriptFilePath(root, cwd)}l`, project);
    return true;
  } catch { return false; }
}

/** Whether a chat that failed to load has anything saved to fail on. */
export function mayHoldTranscript(root: string, cwd: string): boolean {
  const path = transcriptFilePath(root, cwd);
  return existsSync(path) || existsSync(`${path}l`) || isNamedInSharedFile(root, cwd);
}

/** A guess, by text, since parsing the file may be what kills the worker: it misses a folder renamed since, so a chat must survive a wrong answer (ONL-3812). */
function isNamedInSharedFile(root: string, cwd: string): boolean {
  let bytes: Buffer;
  try {
    bytes = readFileSync(join(root, 'transcripts.json'));
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ENOENT';
  }
  const name = JSON.stringify(/[\\/][^\\/]+[\\/][^\\/]+$/.exec(cwd)?.[0] ?? cwd).slice(1, -1);
  return bytes.includes(`${name}"`) || bytes.includes(`${name}::`);
}

/** Whether the Project's own chat already holds every row of its entry in the old shared file, though a restore gives rows new ids. */
function holdsRows(saved: StudioEvent[], entry: unknown): boolean {
  const said = (rows: StudioEvent[]): string[] => eventKeys(rows.map(row => ({ ...row, eventId: '', sessionId: '' })));
  try {
    const kept = new Set(said(saved));
    return said(compactCompletedBlocks(eventsFrom(entry))).every(row => kept.has(row));
  } catch {
    return false;
  }
}

function holdsEveryRow(stored: ProjectTranscripts | undefined, legacy: ProjectTranscripts): boolean {
  return STORED_HARNESSES.every((harness) => {
    const kept = new Set(eventKeys(stored?.byHarness[harness] ?? []));
    return eventKeys(legacy.byHarness[harness] ?? []).every(key => kept.has(key));
  });
}

function rowsOnlyIn(theirs: ProjectTranscripts, ours: ProjectTranscripts): ProjectTranscripts['byHarness'] {
  const only: ProjectTranscripts['byHarness'] = {};
  for (const harness of STORED_HARNESSES) {
    const rows = theirs.byHarness[harness] ?? [];
    const prefix = completedPrefix(ours.byHarness[harness] ?? [], 0);
    const kept = new Set(eventKeys([...prefix.events, ...prefix.provisional]));
    const keys = eventKeys(rows);
    const missing = rows.filter((_row, index) => !kept.has(keys[index]!));
    if (missing.length > 0) only[harness] = missing;
  }
  return only;
}

/** Whether a load can go ahead of the move out of the old shared file: only once that move killed a worker, and for a chat with a file of its own to show (ONL-3812). */
export function canLoadBeforeMove(root: string, cwd: string, isRetry: boolean): boolean {
  return !existsSync(join(root, 'transcripts.json')) || (isRetry && existsSync(transcriptFilePath(root, cwd)) && !isNamedInSharedFile(root, cwd));
}

/** Under the quarantine name, so the image sweep and a removed Project both still count it (ONL-3812). */
export function setAsideProjectTranscripts(root: string, cwd: string): void {
  const path = transcriptFilePath(root, cwd);
  for (const file of [path, `${path}l`]) {
    if (existsSync(file)) renameSync(file, `${path}.corrupt-${randomUUID()}`);
  }
}

function recoverProjectFile(path: string): ReturnType<typeof readStateFile> {
  try {
    return readStateFile(path, TRANSCRIPT_FILE_VERSION);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    renameSync(path, `${path}.corrupt-${randomUUID()}`);
    return { kind: 'missing' };
  }
}

/** Kept under the quarantine name rather than deleted: it may be a chat's only copy (ONL-3797). */
function setJournalAside(path: string): void {
  renameSync(`${path}l`, `${path}.corrupt-${randomUUID()}`);
}

function rowKey(event: StudioEvent): string | undefined {
  return event.eventId === undefined ? undefined : `${event.sessionId}:${event.eventId}`;
}

interface Cursor {
  phase: 'ready' | 'resync';
  input: number;
  output: number;
  /** Completed rows written past an open block. */
  held: number;
  /** Every row written past an open block, by key, so the next record adds only what follows them (ONL-3797). */
  heldRows: Array<string | undefined>;
}

function cursorAt(length: number): Cursor {
  return { phase: 'ready', input: length, output: length, held: 0, heldRows: [] };
}

function resyncCursor(): Cursor {
  return { ...cursorAt(0), phase: 'resync' };
}

function eventContent(event: StudioEvent): string {
  return JSON.stringify(Object.entries(encodeChatEvent(event)).filter(([key, value]) => key !== 'seq' && value !== undefined).sort(([left], [right]) => left.localeCompare(right)));
}

function eventKeys(events: StudioEvent[]): string[] {
  const occurrences = new Map<string, number>();
  return events.map((event) => {
    const identity = eventContent(event);
    const occurrence = occurrences.get(identity) ?? 0;
    occurrences.set(identity, occurrence + 1);
    return JSON.stringify([identity, occurrence]);
  });
}

function wireReferences(event: StudioEvent): string[] {
  const references: string[] = [];
  if ('turnId' in event) references.push(`turn:${event.turnId}`);
  if ('blockId' in event) references.push(`block:${event.blockId}`);
  if ('toolCallId' in event) references.push(`tool:${event.toolCallId}`);
  if ('parentToolUseId' in event && event.parentToolUseId !== undefined) references.push(`tool:${event.parentToolUseId}`);
  if ('messageId' in event && event.messageId !== undefined) references.push(`message:${event.messageId}`);
  if ('requestId' in event) references.push(`request:${event.requestId}`);
  if ('agentId' in event && event.agentId !== undefined) references.push(`agent:${event.agentId}`);
  return references;
}

function mergeEvents(legacy: StudioEvent[], current: StudioEvent[]): StudioEvent[] {
  const legacyKeys = eventKeys(legacy);
  const currentKeys = eventKeys(current);
  const legacyKeySet = new Set(legacyKeys);
  const currentKeySet = new Set(currentKeys);
  const legacyReferences = new Set(legacy.flatMap((event, index) => currentKeySet.has(legacyKeys[index]!) ? [] : wireReferences(event)));
  for (const [index, event] of current.entries()) {
    if (!legacyKeySet.has(currentKeys[index]!) && wireReferences(event).some((reference) => legacyReferences.has(reference))) {
      throw new Error('conflicting transcript migration identity');
    }
  }
  const eventIds = new Map<string, string>();
  for (const events of [legacy, current]) {
    for (const event of events) {
      if (typeof event.eventId !== 'string') continue;
      const content = eventContent(event);
      const previous = eventIds.get(event.eventId);
      if (previous !== undefined && previous !== content) throw new Error('conflicting transcript migration identity');
      eventIds.set(event.eventId, content);
    }
  }
  const currentIndices = new Map(currentKeys.map((key, index) => [key, index]));
  const merged: StudioEvent[] = [];
  const append = (events: StudioEvent[], start: number, end: number): void => {
    for (let index = start; index < end; index++) {
      const event = events[index];
      if (event !== undefined) merged.push(event);
    }
  };
  let legacyStart = 0;
  let currentStart = 0;
  for (const [index, key] of legacyKeys.entries()) {
    const currentIndex = currentIndices.get(key);
    if (currentIndex === undefined) continue;
    if (currentIndex < currentStart) throw new Error('conflicting transcript migration order');
    append(legacy, legacyStart, index);
    append(current, currentStart, currentIndex + 1);
    legacyStart = index + 1;
    currentStart = currentIndex + 1;
  }
  append(legacy, legacyStart, legacy.length);
  append(current, currentStart, current.length);
  let previous = -1;
  return merged.map((event) => {
    const seq = Math.max(event.seq, previous + 1);
    previous = seq;
    return seq === event.seq ? event : { ...event, seq };
  });
}

/** A person's load refuses, so they are told; a save quarantines, so it is not lost (ONL-3812). */
type DamagedFile = 'quarantine' | 'refuse';

export class TranscriptStorage {
  private readonly root: string;
  private readonly projects = new Map<string, ProjectTranscripts>();
  private readonly dirty = new Map<string, number>();
  private readonly sealed = new Set<string>();
  private readonly journals = new Map<string, { phase: 'ready'; length: number } | { phase: 'retry'; length: number; record: Omit<JournalTransaction, 'version'> }>();
  private readonly cursors = new Map<string, Cursor>();
  /** Each main file as this thread last read or wrote it, so a save knows it without reading it again (ONL-3797). */
  private readonly stamps = new Map<string, string>();
  /** The old shared file as the last move left it, so a save doesn't read every chat it names again (ONL-3797). */
  private movedFrom: string | undefined;
  private readonly imageRoots = new Map<string, EventImageRoots>();
  private readonly converted = new Set<string>();
  /** Open without what the old shared file may still hold for them: the next save would write over rows moved in now, so they stay in that file (ONL-3812). */
  private readonly opened = new Set<string>();
  private loaded = false;

  constructor(root: string) {
    this.root = root;
  }

  private loadProject(cwd: string, damaged: DamagedFile = 'quarantine'): ProjectTranscripts {
    const cached = this.projects.get(cwd);
    if (cached !== undefined) return cached;
    const path = transcriptFilePath(this.root, cwd);
    const stamp = stateFileStamp(path);
    const file = damaged === 'refuse' ? readStateFile(path, TRANSCRIPT_FILE_VERSION) : recoverProjectFile(path);
    if (file.kind === 'future') throw new Error('newer transcript Project is read-only');
    let needsCheckpoint = false;
    const onLegacy = (): void => { needsCheckpoint = true; };
    const project: ProjectTranscripts = file.kind === 'missing' ? { cwd, byHarness: {}, journalId: randomUUID() } : projectFrom(file.data, onLegacy);
    if (project.cwd !== cwd) throw new Error('transcript ownership mismatch');
    this.journals.set(cwd, { phase: 'ready', length: this.replayJournal(path, project, file.kind === 'missing' || project.journalId === undefined, onLegacy) });
    if (stamp !== undefined && file.kind === 'data') this.stamps.set(cwd, stamp);
    for (const harness of STORED_HARNESSES) {
      const length = project.byHarness[harness]?.length ?? 0;
      this.cursors.set(transcriptKey(cwd, harness), cursorAt(length));
      this.replaceRoots(cwd, harness, project.byHarness[harness] ?? []);
    }
    this.projects.set(cwd, project);
    if (needsCheckpoint) {
      try { this.checkpointProject(cwd, project, new Set()); }
      catch (error) { logger.error('Transcript migration could not be saved', { error }); }
    }
    return project;
  }

  private replayJournal(path: string, project: ProjectTranscripts, isUnowned: boolean, onLegacy: () => void): number {
    let read: JournalRead;
    let isDamaged = false;
    try {
      read = readJournal(`${path}l`, project, onLegacy);
    } catch (error) {
      if (!(error instanceof DamagedJournal)) throw error;
      read = error.read;
      isDamaged = true;
    }
    if (isUnowned && (isDamaged || read.skipped > 0)) {
      setJournalAside(path);
      return 0;
    }
    if (isDamaged) {
      writeAtomicFile(`${path}.corrupt-${randomUUID()}`, readFileSync(`${path}l`), { mode: 0o600 });
      truncateSync(`${path}l`, read.length);
    }
    return read.length;
  }

  private initialise(): void {
    if (this.loaded) return;
    let names: string[];
    try {
      names = readdirSync(join(this.root, 'transcripts'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      names = [];
    }
    const loaded = new Set([...this.projects.keys()].map(cwd => transcriptFilePath(this.root, cwd)));
    for (const name of names) {
      if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
      try {
        const path = join(this.root, 'transcripts', name);
        if (loaded.has(path)) continue;
        const file = readStateFile(path, TRANSCRIPT_FILE_VERSION);
        if (file.kind !== 'data') continue;
        const project = projectFrom(file.data);
        if (transcriptFilePath(this.root, project.cwd) !== path) throw new Error('transcript filename ownership mismatch');
        this.loadProject(project.cwd);
      } catch {
        continue;
      }
    }
    this.loaded = true;
  }

  migrate(): void {
    this.initialise();
    const source = join(this.root, 'transcripts.json');
    const sourceStamp = stateFileStamp(source);
    const legacy = readStateFile(source, 2);
    if (legacy.kind === 'missing') { this.retireTombstones(); return; }
    if (legacy.kind === 'future') return;
    if (legacy.version !== 1 && legacy.version !== 2) throw new Error('unsupported legacy transcript version');
    const data = legacy.data as { byWorkspace?: unknown } | null;
    if (typeof data?.byWorkspace !== 'object' || data.byWorkspace === null || Array.isArray(data.byWorkspace)) {
      throw new Error('invalid legacy transcripts');
    }
    const destinations = new Map<string, ProjectTranscripts>();
    let complete = true;
    for (const [key, value] of Object.entries(data.byWorkspace)) {
      try {
        const delimiter = key.lastIndexOf('::');
        const suffix = delimiter < 0 ? 'claude' : key.slice(delimiter + 2);
        if (!isStoredHarness(suffix)) throw new Error('invalid legacy transcript Harness');
        const cwd = canonicalPath(delimiter < 0 ? key : key.slice(0, delimiter));
        const project = destinations.get(cwd) ?? { cwd, byHarness: {} };
        project.byHarness[suffix] = mergeEvents(project.byHarness[suffix] ?? [], eventsFrom(value));
        destinations.set(cwd, project);
      } catch {
        complete = false;
      }
    }
    let failure: unknown;
    for (const [cwd, legacyProject] of destinations) {
      try {
        const path = transcriptFilePath(this.root, cwd);
        if (this.sealed.has(cwd)) {
          complete = false;
          continue;
        }
        const existing = readStateFile(path, TRANSCRIPT_FILE_VERSION);
        if (existing.kind === 'future') {
          complete = false;
          continue;
        }
        const stored = existing.kind === 'missing' ? undefined : projectFrom(existing.data);
        if (stored !== undefined && stored.cwd !== cwd) throw new Error('transcript migration ownership mismatch');
        // The rest of the chat may be in the journal, and one this build can't read leaves both files alone (ONL-3797).
        if (stored !== undefined) readJournal(`${path}l`, stored);
        const current = this.projects.get(cwd) ?? (stored === undefined ? undefined : this.loadProject(cwd));
        const project: ProjectTranscripts = { cwd, byHarness: { ...current?.byHarness }, ...(current?.journalId === undefined ? {} : { journalId: current.journalId }) };
        for (const harness of STORED_HARNESSES) {
          const rows = legacyProject.byHarness[harness];
          if (rows !== undefined) project.byHarness[harness] = mergeEvents(rows, current?.byHarness[harness] ?? []);
        }
        if (this.opened.has(cwd) && !isDeepStrictEqual(current, project)) {
          complete = false;
          continue;
        }
        this.projects.set(cwd, project);
        if (!isDeepStrictEqual(current, project)) {
          for (const harness of STORED_HARNESSES) {
            this.cursors.set(transcriptKey(cwd, harness), resyncCursor());
            this.replaceRoots(cwd, harness, project.byHarness[harness] ?? []);
          }
        }
        if (isDeepStrictEqual(stored, project)) continue;
        if (isDeepStrictEqual(current, project) && holdsEveryRow(stored, legacyProject)) continue;
        if (stored === undefined && existsSync(`${path}l`)) setJournalAside(path);
        const checkpoint = { ...project, journalId: randomUUID() };
        if (!writeProjectCheckpoint(path, checkpoint)) { complete = false; continue; }
        this.projects.set(cwd, checkpoint);
        for (const harness of STORED_HARNESSES) {
          const length = checkpoint.byHarness[harness]?.length ?? 0;
          this.cursors.set(transcriptKey(cwd, harness), cursorAt(length));
          this.replaceRoots(cwd, harness, checkpoint.byHarness[harness] ?? []);
        }
        const stamp = stateFileStamp(path);
        const verified = readStateFile(path, TRANSCRIPT_FILE_VERSION);
        if (verified.kind !== 'data') throw new Error('transcript migration destination did not persist');
        if (!isDeepStrictEqual(projectFrom(verified.data), checkpoint)) {
          throw new Error('transcript migration verification mismatch');
        }
        rmSync(`${path}l`, { force: true });
        this.journals.set(cwd, { phase: 'ready', length: 0 });
        this.rememberStamp(cwd, stamp);
      } catch (error) {
        complete = false;
        failure = error;
      }
    }
    this.movedFrom = failure === undefined ? sourceStamp : undefined;
    if (complete) {
      if (!eraseStateFile(source, 2)) throw new Error('newer transcript migration source is read-only');
      this.retireTombstones();
    }
    if (failure !== undefined) throw failure;
  }

  private retireTombstones(): void {
    for (const [cwd, project] of this.projects) {
      if (Object.keys(project.byHarness).length !== 0 || this.dirty.has(cwd)) continue;
      if (!eraseStateFile(transcriptFilePath(this.root, cwd), TRANSCRIPT_FILE_VERSION)) continue;
      this.projects.delete(cwd);
    }
  }

  read(cwd: string, harness: SessionHarness, damaged?: DamagedFile): StudioEvent[] {
    const project = this.loadProject(cwd, damaged);
    const stored = project.byHarness[harness];
    if (stored === undefined) return [];
    const folded = compactCompletedBlocks(stored);
    if (folded.length === stored.length) return stored;
    // Saved back here, so the next launch has nothing left to convert (ONL-3441).
    project.byHarness[harness] = folded;
    this.replaceRoots(cwd, harness, folded);
    this.cursors.set(transcriptKey(cwd, harness), resyncCursor());
    this.converted.add(cwd);
    this.dirty.set(cwd, this.dirty.get(cwd) ?? 0);
    return folded;
  }

  /** Answered here: handing a whole chat over to ask which runtime ran in it holds the window (ONL-3441). */
  answered(cwd: string, damaged?: DamagedFile): SessionHarness[] {
    const project = this.loadProject(cwd, damaged);
    return STORED_HARNESSES.filter(harness => hasAgentAnswer(project.byHarness[harness] ?? []));
  }

  all(): Record<string, StudioEvent[]> {
    this.initialise();
    const result: Record<string, StudioEvent[]> = {};
    for (const project of this.projects.values()) {
      for (const harness of STORED_HARNESSES) {
        const rows = project.byHarness[harness];
        if (rows !== undefined) result[transcriptKey(project.cwd, harness)] = rows;
      }
    }
    return result;
  }

  /** A chat's pictures are all in `roots()` only while its files are the ones this thread read or wrote (ONL-3797). */
  rootsComplete(): boolean {
    try {
      if (readStateFile(join(this.root, 'transcripts.json'), 2).kind !== 'missing') return false;
      this.initialise();
      let names: string[];
      try {
        names = readdirSync(join(this.root, 'transcripts'));
      } catch (error) {
        return (error as NodeJS.ErrnoException).code === 'ENOENT';
      }
      const owners = new Map([...this.projects.keys()].map(cwd => [transcriptFilePath(this.root, cwd), cwd]));
      return names.every((name) => {
        if (PROJECT_QUARANTINE.test(name)) return false;
        if (/^[a-f0-9]{64}\.jsonl$/.test(name)) return names.includes(name.slice(0, -1));
        if (!/^[a-f0-9]{64}\.json$/.test(name)) return true;
        const path = join(this.root, 'transcripts', name);
        const cwd = owners.get(path);
        return cwd !== undefined && this.leftAsWritten(cwd);
      });
    } catch {
      return false;
    }
  }

  roots(): string[] {
    this.initialise();
    return [...new Set([...this.imageRoots.values()].flatMap(roots => [...roots.ids]))];
  }

  private replaceRoots(cwd: string, harness: SessionHarness, events: readonly StudioEvent[]): void {
    const roots = new EventImageRoots();
    roots.append(events);
    this.imageRoots.set(transcriptKey(cwd, harness), roots);
  }

  patch(cwd: string, harness: SessionHarness, start: number, rows: StudioEvent[], revision: number): void {
    this.initialise();
    if (this.sealed.has(cwd)) throw new Error('transcript Project was forgotten');
    const project = this.loadProject(cwd);
    const current = project.byHarness[harness] ?? [];
    if (!Number.isInteger(start) || start < 0 || start > current.length) throw new Error('transcript suffix is out of sequence');
    const suffix = eventsFrom(rows);
    const appended = start === current.length;
    current.length = start;
    for (const event of suffix) current.push(event);
    project.byHarness[harness] = current;
    const key = transcriptKey(cwd, harness);
    if (appended && this.imageRoots.has(key)) this.imageRoots.get(key)!.append(suffix);
    else this.replaceRoots(cwd, harness, current);
    const cursor = this.cursors.get(key);
    if (cursor !== undefined && (start < cursor.input || (start === 0 && cursor.heldRows.length > 0))) this.cursors.set(key, resyncCursor());
    this.dirty.set(cwd, revision);
  }

  clear(cwd: string, harness: SessionHarness): void {
    this.initialise();
    if (this.sealed.has(cwd)) throw new Error('transcript Project was forgotten');
    const path = transcriptFilePath(this.root, cwd);
    if (recoverProjectFile(path).kind === 'future') throw new Error('newer transcript Project is read-only');
    const project = this.loadProject(cwd);
    this.pruneLegacy(cwd, { harness, saved: project.byHarness[harness] ?? [] });
    this.prepareJournal(cwd, project);
    if (!this.append(cwd, { cwd, journalId: project.journalId, harness, start: 0, events: [] })) this.checkpointProject(cwd, project, new Set(STORED_HARNESSES));
    project.byHarness[harness] = [];
    this.replaceRoots(cwd, harness, []);
    this.cursors.set(transcriptKey(cwd, harness), cursorAt(0));
    // The record makes the clear durable; the fold takes the cleared rows out of the file, and carries both drawers (ONL-3441).
    this.checkpointProject(cwd, project, new Set(STORED_HARNESSES));
    this.dirty.delete(cwd);
  }

  private pruneLegacy(cwd: string, cleared?: { harness: SessionHarness; saved: StudioEvent[] }): void {
    const sourcePath = join(this.root, 'transcripts.json');
    const source = readStateFile(sourcePath, 2);
    if (source.kind === 'future') {
      if (cleared !== undefined) return;
      throw new Error('newer transcript source is read-only');
    }
    if (source.kind === 'data') {
      if (source.version !== 1 && source.version !== 2) throw new Error('unsupported legacy transcript version');
      const data = source.data as Record<string, unknown> | null;
      if (typeof data?.byWorkspace !== 'object' || data.byWorkspace === null || Array.isArray(data.byWorkspace)) {
        throw new Error('invalid legacy transcripts');
      }
      const canonical = canonicalPath(cwd);
      const byWorkspace = Object.fromEntries(Object.entries(data.byWorkspace).filter(([key]) => {
        const delimiter = key.lastIndexOf('::');
        const harness = delimiter < 0 ? 'claude' : key.slice(delimiter + 2);
        if (!isStoredHarness(harness)) return true;
        if (cleared !== undefined && harness !== cleared.harness) return true;
        return canonicalPath(delimiter < 0 ? key : key.slice(0, delimiter)) !== canonical;
      }));
      if (Object.keys(byWorkspace).length !== Object.keys(data.byWorkspace).length) {
        // An entry that never moved is a chat's only copy (ONL-3812).
        const unmoved = cleared === undefined ? [] : Object.entries(data.byWorkspace).filter(([key, rows]) => !(key in byWorkspace) && !holdsRows(cleared.saved, rows));
        if (unmoved.length > 0) {
          const aside = `${transcriptFilePath(this.root, cwd)}.corrupt-${randomUUID()}`;
          writeStateFile(aside, TRANSCRIPT_FILE_VERSION, { byWorkspace: Object.fromEntries(unmoved) });
        }
        const record = JSON.parse(readFileSync(sourcePath, 'utf8')) as Record<string, unknown>;
        const pruned = 'data' in record ? { ...record, data: { ...data, byWorkspace } } : { ...record, byWorkspace };
        if (!writeStateFile(sourcePath, source.version, pruned, { inline: true })) throw new Error('transcript source pruning refused');
      }
    }
  }

  open(cwd: string): void {
    this.opened.add(cwd);
  }

  /** Again, on this thread: the move out of the shared file may have written the chat since the first rename (ONL-3812). */
  setAside(cwd: string): void {
    setAsideProjectTranscripts(this.root, cwd);
    this.unload(cwd);
    this.open(cwd);
  }

  private unload(cwd: string): void {
    this.projects.delete(cwd);
    this.journals.delete(cwd);
    this.stamps.delete(cwd);
    this.converted.delete(cwd);
    this.dirty.delete(cwd);
    for (const harness of STORED_HARNESSES) {
      this.cursors.delete(transcriptKey(cwd, harness));
      this.imageRoots.delete(transcriptKey(cwd, harness));
    }
  }

  reopen(cwd: string): void {
    this.sealed.delete(cwd);
  }

  forget(cwd: string): void {
    this.initialise();
    const paths = transcriptProjectPaths(this.root, cwd);
    if (!canForgetProjectTranscripts(this.root, cwd)) throw new Error('newer transcript Project is read-only');
    this.pruneLegacy(cwd);
    this.sealed.add(cwd);
    this.unload(cwd);
    for (const path of paths) {
      if (path.endsWith('.jsonl')) { rmSync(path, { force: true }); continue; }
      if (!eraseStateFile(path, TRANSCRIPT_FILE_VERSION)) throw new Error('transcript forget refused');
    }
  }

  flush(): Record<string, number> {
    this.initialise();
    const revisions: Record<string, number> = {};
    let failure: unknown;
    for (const [cwd, revision] of this.dirty) {
      try {
        this.persistProject(cwd);
        this.dirty.delete(cwd);
        revisions[cwd] = revision;
      } catch (error) {
        failure = error;
      }
    }
    if (failure !== undefined && Object.keys(revisions).length === 0) throw failure;
    try {
      const source = stateFileStamp(join(this.root, 'transcripts.json'));
      if (source === undefined || source !== this.movedFrom) this.migrate();
    } catch {
      return revisions;
    }
    return revisions;
  }

  /** False when the journal isn't the one this thread wrote, so the caller writes the whole chat instead (ONL-3797). */
  private append(cwd: string, record: Omit<JournalTransaction, 'version'>): boolean {
    try {
      this.appendRecord(cwd, record);
      return true;
    } catch (error) {
      if (!(error instanceof JournalChanged)) throw error;
      return false;
    }
  }

  private appendRecord(cwd: string, record: Omit<JournalTransaction, 'version'>): void {
    const path = `${transcriptFilePath(this.root, cwd)}l`;
    let owner = this.journals.get(cwd) ?? { phase: 'ready' as const, length: 0 };
    if (owner.phase === 'retry') {
      owner = { phase: 'ready', length: appendJournal(path, owner.length, owner.record) };
      this.journals.set(cwd, owner);
    }
    this.journals.set(cwd, { phase: 'retry', length: owner.length, record });
    const length = appendJournal(path, owner.length, record);
    this.journals.set(cwd, { phase: 'ready', length });
  }

  private prepareJournal(cwd: string, project: ProjectTranscripts): void {
    const path = transcriptFilePath(this.root, cwd);
    const stamp = stateFileStamp(path);
    if (project.journalId !== undefined && stamp !== undefined && stamp === this.stamps.get(cwd)) return;
    if (stamp === undefined && !this.stamps.has(cwd)) {
      if (!writeProjectCheckpoint(path, { cwd, journalId: project.journalId, byHarness: {} })) throw new Error('newer transcript Project is read-only');
      this.rememberStamp(cwd, stateFileStamp(path));
      return;
    }
    this.checkpointProject(cwd, project, new Set());
  }

  private leftAsWritten(cwd: string): boolean {
    const path = transcriptFilePath(this.root, cwd);
    return stateFileStamp(path) === this.stamps.get(cwd) && journalEndsAt(`${path}l`, this.journals.get(cwd)?.length ?? 0);
  }

  /** Rows only the changed files hold go under the quarantine name, since the chat is about to be written over them (ONL-3797). */
  private keepForeignRows(cwd: string, project: ProjectTranscripts): void {
    const path = transcriptFilePath(this.root, cwd);
    const file = recoverProjectFile(path);
    if (file.kind === 'future') throw new Error('newer transcript Project is read-only');
    const theirs: ProjectTranscripts = file.kind === 'data' ? projectFrom(file.data) : { cwd, journalId: project.journalId, byHarness: {} };
    let isUnread: boolean;
    try {
      isUnread = readJournal(`${path}l`, theirs).skipped > 0;
    } catch (error) {
      if (!(error instanceof DamagedJournal)) throw error;
      isUnread = true;
    }
    if (isUnread && !journalEndsAt(`${path}l`, this.journals.get(cwd)?.length ?? 0)) {
      writeAtomicFile(`${path}.corrupt-${randomUUID()}`, readFileSync(`${path}l`), { mode: 0o600 });
    }
    const byHarness = rowsOnlyIn(theirs, project);
    if (Object.keys(byHarness).length > 0) writeProjectCheckpoint(`${path}.corrupt-${randomUUID()}`, { cwd, byHarness });
  }

  private rememberStamp(cwd: string, stamp: string | undefined): void {
    if (stamp === undefined) this.stamps.delete(cwd);
    else this.stamps.set(cwd, stamp);
  }

  private persistProject(cwd: string): void {
    const project = this.projects.get(cwd);
    if (project === undefined) throw new Error('missing pending transcript');
    this.prepareJournal(cwd, project);
    // The chat was folded on the way out of this thread, so the file it came from is rewritten once.
    if (this.converted.has(cwd)) {
      this.checkpointProject(cwd, project, new Set(STORED_HARNESSES));
      this.converted.delete(cwd);
      return;
    }
    const due: Array<{ harness: SessionHarness; cursor: Cursor; prefix: ReturnType<typeof completedPrefix> }> = [];
    for (const harness of STORED_HARNESSES) {
      const events = project.byHarness[harness];
      if (events === undefined) continue;
      const cursor = this.cursors.get(transcriptKey(cwd, harness)) ?? cursorAt(0);
      const prefix = completedPrefix(events, cursor.input);
      // Rows above the cursor only ever arrive, so a count that has not grown means nothing new (ONL-3441).
      if (prefix.through === cursor.input && cursor.phase === 'ready' && prefix.stranded <= cursor.held) continue;
      due.push({ harness, cursor, prefix });
    }
    // Appended, a whole drawer sent again would add another copy of the chat to the journal (ONL-3441).
    if (due.some(entry => entry.cursor.phase === 'resync') && (this.journals.get(cwd)?.length ?? 0) > 0) {
      this.checkpointProject(cwd, project, new Set(due.map(entry => entry.harness)));
      return;
    }
    for (const { harness, cursor, prefix } of due) {
      const rows = [...prefix.events, ...prefix.provisional];
      let written = 0;
      while (written < cursor.heldRows.length && cursor.heldRows[written] !== undefined && cursor.heldRows[written] === rowKey(rows[written]!)) written += 1;
      if (!this.append(cwd, { cwd, journalId: project.journalId, harness, start: cursor.output + written, events: rows.slice(written) })) {
        this.checkpointProject(cwd, project, new Set(STORED_HARNESSES));
        return;
      }
      this.cursors.set(transcriptKey(cwd, harness), {
        phase: 'ready', input: prefix.through, output: cursor.output + prefix.events.length,
        held: prefix.stranded, heldRows: prefix.provisional.slice(0, prefix.kept).map(rowKey),
      });
    }
  }

  /** Folds small journals into their main files at quit; every row is already saved, so a chat left out loses nothing (ONL-3797). */
  settle(): void {
    const sizes: Array<{ cwd: string; project: ProjectTranscripts; bytes: number }> = [];
    for (const [cwd, project] of this.projects) {
      const length = this.journals.get(cwd)?.length ?? 0;
      if (length === 0 || !this.leftAsWritten(cwd)) continue;
      sizes.push({ cwd, project, bytes: length + (statSync(transcriptFilePath(this.root, cwd), { throwIfNoEntry: false })?.size ?? 0) });
    }
    let folded = 0;
    for (const { cwd, project, bytes } of sizes.sort((left, right) => left.bytes - right.bytes)) {
      folded += bytes;
      if (folded > FOLD_AT_QUIT_BYTES) return;
      try { this.checkpointProject(cwd, project, new Set()); }
      catch (error) { logger.warn('a chat could not be folded at quit', { error }); }
    }
  }

  /** Both drawers, because one journal serves the Project: a drawer left out of the checkpoint loses its history. */
  private checkpointProject(cwd: string, project: ProjectTranscripts, rewriting: ReadonlySet<SessionHarness>): void {
    if (!this.leftAsWritten(cwd)) this.keepForeignRows(cwd, project);
    const byHarness: ProjectTranscripts['byHarness'] = {};
    const marks = new Map<SessionHarness, Cursor>();
    for (const harness of STORED_HARNESSES) {
      const events = project.byHarness[harness];
      if (events === undefined) continue;
      const cursor = this.cursors.get(transcriptKey(cwd, harness)) ?? cursorAt(0);
      // Equal marks on a settled drawer mean no row was ever dropped from it, so it is already stored as it stands.
      const settled = !rewriting.has(harness) && cursor.phase === 'ready' && cursor.output === cursor.input && cursor.held === 0
        ? { through: cursor.input, events: events.slice(0, cursor.input), provisional: [], kept: 0, stranded: 0 }
        : completedPrefix(events, 0);
      // It absorbs the journal, so it carries what the journal carried, held rows included.
      byHarness[harness] = [...settled.events, ...settled.provisional];
      marks.set(harness, { phase: 'ready', input: settled.through, output: settled.events.length, held: settled.stranded, heldRows: settled.provisional.slice(0, settled.kept).map(rowKey) });
    }
    const path = transcriptFilePath(this.root, cwd);
    const checkpoint: ProjectTranscripts = { cwd, byHarness, journalId: randomUUID() };
    if (!writeProjectCheckpoint(path, checkpoint)) throw new Error('newer transcript Project is read-only');
    const stamp = stateFileStamp(path);
    // Read back before the journal goes: it is the only other copy of what the checkpoint now owns.
    const verified = readStateFile(path, TRANSCRIPT_FILE_VERSION);
    const stored = verified.kind === 'data' ? projectFrom(verified.data) : undefined;
    if (stored === undefined || stored.journalId !== checkpoint.journalId ||
      STORED_HARNESSES.some(harness => (stored.byHarness[harness]?.length ?? 0) !== (byHarness[harness]?.length ?? 0))) {
      throw new Error('transcript checkpoint did not persist');
    }
    rmSync(`${path}l`, { force: true });
    this.journals.set(cwd, { phase: 'ready', length: 0 });
    this.rememberStamp(cwd, stamp);
    project.journalId = checkpoint.journalId;
    for (const [harness, mark] of marks) this.cursors.set(transcriptKey(cwd, harness), mark);
  }
}
