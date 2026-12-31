import type { StudioEvent } from '@studio/events';
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { existsSync, readFileSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { basename, join } from 'node:path';
import { canonicalPath } from '../lib/canonical-path.js';
import { EventImageRoots } from '../images/event-roots.js';
import { log } from '../log/index.js';
import { canWriteStateFile, eraseStateFile, readStateFile, writeStateFile } from '../state/file.js';
import type { SessionHarness } from './backend.js';
import { isStoredHarness, STORED_HARNESSES } from './harness.js';
import { hasAgentAnswer, transcriptKey, type ProjectTranscripts } from './transcript-protocol.js';
import { appendJournal, compactCompletedBlocks, completedPrefix, readJournal, type JournalTransaction } from './transcript-journal.js';
import { decodeChatEvent, encodeChatEvent, type StoredChatEvent } from './chat-attachment-storage.js';

const logger = log('transcripts');

/** Unchanged on purpose: the journal rides beside the checkpoint so a build without it still reads the chat (ONL-3441). */
const TRANSCRIPT_FILE_VERSION = 1;
const PROJECT_QUARANTINE = /^[a-f0-9]{64}\.json\.corrupt-[a-f0-9-]+$/;
const CORRUPT_JOURNAL: ReadonlySet<string> = new Set(['invalid transcript journal', 'transcript journal is out of sequence']);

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

function eventContent(event: StudioEvent): string {
  return JSON.stringify(Object.entries(encodeChatEvent(event)).filter(([key]) => key !== 'seq').sort(([left], [right]) => left.localeCompare(right)));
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
  /** `held` counts the rows written past an open block, which the next record replaces. */
  private readonly cursors = new Map<string, { phase: 'ready' | 'resync'; input: number; output: number; held: number }>();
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
    const file = damaged === 'refuse' ? readStateFile(path, TRANSCRIPT_FILE_VERSION) : recoverProjectFile(path);
    if (file.kind === 'future') throw new Error('newer transcript Project is read-only');
    let needsCheckpoint = false;
    const onLegacy = (): void => { needsCheckpoint = true; };
    const stored = (): ProjectTranscripts => file.kind === 'missing' ? { cwd, byHarness: {}, journalId: randomUUID() } : projectFrom(file.data, onLegacy);
    let project = stored();
    if (project.cwd !== cwd) throw new Error('transcript ownership mismatch');
    let length = 0;
    try {
      length = readJournal(`${path}l`, project, onLegacy);
    } catch (error) {
      // Unreadable content only: a newer journal and an I/O failure both stay the caller's problem.
      if (!(error instanceof SyntaxError) && !(error instanceof Error && CORRUPT_JOURNAL.has(error.message))) throw error;
      // Quarantined beside the Project's own bytes, so unreadable records cost the chat its newest
      // blocks rather than every block the checkpoint still holds (ONL-3441).
      renameSync(`${path}l`, `${path}.corrupt-${randomUUID()}`);
      project = stored();
    }
    this.journals.set(cwd, { phase: 'ready', length });
    for (const harness of STORED_HARNESSES) {
      const length = project.byHarness[harness]?.length ?? 0;
      this.cursors.set(transcriptKey(cwd, harness), { phase: 'ready', input: length, output: length, held: 0 });
      this.replaceRoots(cwd, harness, project.byHarness[harness] ?? []);
    }
    this.projects.set(cwd, project);
    if (needsCheckpoint) {
      try { this.checkpointProject(cwd, project, new Set()); }
      catch (error) { logger.error('Transcript migration could not be saved', { error }); }
    }
    return project;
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
    for (const name of names) {
      if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
      try {
        const path = join(this.root, 'transcripts', name);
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
        const current = this.projects.get(cwd) ?? stored;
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
            this.cursors.set(transcriptKey(cwd, harness), { phase: 'resync', input: 0, output: 0, held: 0 });
            this.replaceRoots(cwd, harness, project.byHarness[harness] ?? []);
          }
        }
        if (isDeepStrictEqual(stored, project)) continue;
        const checkpoint = { ...project, journalId: randomUUID() };
        if (!writeProjectCheckpoint(path, checkpoint)) { complete = false; continue; }
        this.projects.set(cwd, checkpoint);
        for (const harness of STORED_HARNESSES) {
          const length = checkpoint.byHarness[harness]?.length ?? 0;
          this.cursors.set(transcriptKey(cwd, harness), { phase: 'ready', input: length, output: length, held: 0 });
          this.replaceRoots(cwd, harness, checkpoint.byHarness[harness] ?? []);
        }
        const verified = readStateFile(path, TRANSCRIPT_FILE_VERSION);
        if (verified.kind !== 'data') throw new Error('transcript migration destination did not persist');
        if (!isDeepStrictEqual(projectFrom(verified.data), checkpoint)) {
          throw new Error('transcript migration verification mismatch');
        }
        rmSync(`${path}l`, { force: true });
        this.journals.set(cwd, { phase: 'ready', length: 0 });
      } catch (error) {
        complete = false;
        failure = error;
      }
    }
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
    // Folded and saved here rather than in the chat's own thread, so the next launch has nothing
    // left to convert (ONL-3441).
    project.byHarness[harness] = folded;
    this.replaceRoots(cwd, harness, folded);
    this.cursors.set(transcriptKey(cwd, harness), { phase: 'resync', input: 0, output: 0, held: 0 });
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

  rootsComplete(): boolean {
    try {
      const source = readStateFile(join(this.root, 'transcripts.json'), 2);
      if (source.kind !== 'missing') return false;
      let names: string[];
      try {
        names = readdirSync(join(this.root, 'transcripts'));
      } catch (error) {
        return (error as NodeJS.ErrnoException).code === 'ENOENT';
      }
      for (const name of names) {
        if (/^[a-f0-9]{64}\.jsonl$/.test(name) && !names.includes(name.slice(0, -1))) return false;
        if (PROJECT_QUARANTINE.test(name)) return false;
        if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
        const path = join(this.root, 'transcripts', name);
        const file = readStateFile(path, TRANSCRIPT_FILE_VERSION);
        if (file.kind !== 'data' || file.version < 1) return false;
        const project = projectFrom(file.data);
        if (transcriptFilePath(this.root, project.cwd) !== path) return false;
        readJournal(`${path}l`, project);
      }
      return true;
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
    if (cursor !== undefined && start < cursor.input) {
      cursor.phase = 'resync';
      cursor.input = 0;
      cursor.output = 0;
      cursor.held = 0;
    }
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
    this.append(cwd, { cwd, journalId: project.journalId, harness, start: 0, events: [] });
    project.byHarness[harness] = [];
    this.replaceRoots(cwd, harness, []);
    this.cursors.set(transcriptKey(cwd, harness), { phase: 'ready', input: 0, output: 0, held: 0 });
    // That record makes the clear durable but only hides the rows behind it; handing the Project's
    // history to the checkpoint is what takes the cleared chat out of the file. Every drawer from
    // scratch: the file this writes is the other chat's only copy once the journal goes (ONL-3441).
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
      this.migrate();
    } catch {
      return revisions;
    }
    return revisions;
  }

  private append(cwd: string, record: Omit<JournalTransaction, 'version'>): void {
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
    const file = readStateFile(path, TRANSCRIPT_FILE_VERSION);
    if (file.kind === 'future') throw new Error('newer transcript Project is read-only');
    if (file.kind === 'missing') {
      if (!writeProjectCheckpoint(path, { cwd, journalId: project.journalId, byHarness: {} })) throw new Error('newer transcript Project is read-only');
      return;
    }
    const checkpoint = projectFrom(file.data);
    if (checkpoint.cwd !== cwd) throw new Error('transcript ownership mismatch');
    // Written without one by a build that ignores the journal, so the records beside it name an epoch
    // that file no longer claims: the Project earns a new one before the next record (ONL-3441).
    if (checkpoint.journalId === undefined) {
      this.checkpointProject(cwd, project, new Set());
      return;
    }
    project.journalId = checkpoint.journalId;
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
    const due: Array<{ harness: SessionHarness; output: number; prefix: ReturnType<typeof completedPrefix> }> = [];
    for (const harness of STORED_HARNESSES) {
      const events = project.byHarness[harness];
      if (events === undefined) continue;
      const cursor = this.cursors.get(transcriptKey(cwd, harness)) ?? { phase: 'ready' as const, input: 0, output: 0, held: 0 };
      const prefix = completedPrefix(events, cursor.input);
      // Rows above the cursor only ever arrive, so a count that has not grown means nothing new (ONL-3441).
      if (prefix.through === cursor.input && cursor.phase === 'ready' && prefix.stranded <= cursor.held) continue;
      due.push({ harness, output: cursor.output, prefix });
    }
    // Records a fold could not absorb earlier: the save that answers next must not call them saved (ONL-3441).
    if (due.length === 0) {
      if ((this.journals.get(cwd)?.length ?? 0) > 0) this.checkpointProject(cwd, project, new Set());
      return;
    }
    // A whole drawer rewritten over records that already hold it goes to the checkpoint, which absorbs
    // the journal: appended, every launch's restore would add another copy of the chat (ONL-3441).
    if (due.some(entry => entry.output === 0) && (this.journals.get(cwd)?.length ?? 0) > 0) {
      this.checkpointProject(cwd, project, new Set(due.map(entry => entry.harness)));
      return;
    }
    for (const entry of due) {
      // The next record starts under the rows past an open block and writes them again settled (ONL-3441).
      this.append(cwd, { cwd, journalId: project.journalId, harness: entry.harness, start: entry.output, events: [...entry.prefix.events, ...entry.prefix.provisional] });
      this.cursors.set(transcriptKey(cwd, entry.harness), {
        phase: 'ready', input: entry.prefix.through,
        output: entry.output + entry.prefix.events.length, held: entry.prefix.stranded,
      });
    }
    // A build that ignores the journal reads the checkpoint alone, so every record this save appends
    // is folded into it before the save answers: a crash never leaves a completed row in the journal
    // only. The record is what survives a crash between the two writes (ONL-3441).
    this.checkpointProject(cwd, project, new Set());
  }

  /** Folds every journal into its checkpoint, so a clean quit leaves the whole chat in the one file. */
  settle(): Record<string, number> {
    const revisions = this.flush();
    let failure: unknown;
    for (const [cwd, project] of this.projects) {
      if ((this.journals.get(cwd)?.length ?? 0) === 0 || this.sealed.has(cwd)) continue;
      // One Project at a time, like a flush: a file this one cannot write leaves the rest unfolded.
      try { this.checkpointProject(cwd, project, new Set()); }
      catch (error) { failure = error; }
    }
    if (failure !== undefined && Object.keys(revisions).length === 0) throw failure;
    return revisions;
  }

  /** Both drawers, because one journal serves the Project: a drawer left out of the checkpoint loses its history. */
  private checkpointProject(cwd: string, project: ProjectTranscripts, rewriting: ReadonlySet<SessionHarness>): void {
    const byHarness: ProjectTranscripts['byHarness'] = {};
    const marks = new Map<SessionHarness, { input: number; output: number; held: number }>();
    for (const harness of STORED_HARNESSES) {
      const events = project.byHarness[harness];
      if (events === undefined) continue;
      const cursor = this.cursors.get(transcriptKey(cwd, harness)) ?? { phase: 'ready' as const, input: 0, output: 0, held: 0 };
      // Equal marks on a settled drawer mean no row was ever dropped from it, so it is already stored as it stands.
      const settled = !rewriting.has(harness) && cursor.phase === 'ready' && cursor.output === cursor.input && cursor.held === 0
        ? { through: cursor.input, events: events.slice(0, cursor.input), provisional: [], stranded: 0 }
        : completedPrefix(events, 0);
      // It absorbs the journal, so it carries what the journal carried, held rows included.
      byHarness[harness] = [...settled.events, ...settled.provisional];
      marks.set(harness, { input: settled.through, output: settled.events.length, held: settled.stranded });
    }
    const path = transcriptFilePath(this.root, cwd);
    const checkpoint: ProjectTranscripts = { cwd, byHarness, journalId: randomUUID() };
    if (!writeProjectCheckpoint(path, checkpoint)) throw new Error('newer transcript Project is read-only');
    // Read back before the journal goes: it is the only other copy of what the checkpoint now owns.
    const verified = readStateFile(path, TRANSCRIPT_FILE_VERSION);
    const stored = verified.kind === 'data' ? projectFrom(verified.data) : undefined;
    if (stored === undefined || stored.journalId !== checkpoint.journalId ||
      STORED_HARNESSES.some(harness => (stored.byHarness[harness]?.length ?? 0) !== (byHarness[harness]?.length ?? 0))) {
      throw new Error('transcript checkpoint did not persist');
    }
    rmSync(`${path}l`, { force: true });
    this.journals.set(cwd, { phase: 'ready', length: 0 });
    project.journalId = checkpoint.journalId;
    for (const [harness, mark] of marks) this.cursors.set(transcriptKey(cwd, harness), { phase: 'ready', ...mark });
  }
}
