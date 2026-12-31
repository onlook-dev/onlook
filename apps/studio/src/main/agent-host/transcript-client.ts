import type { StudioEvent } from '@studio/events';
import type { ImageSweep } from '../images/gc-worker.js';
import { MessageChannel, receiveMessageOnPort, Worker } from 'node:worker_threads';
import type { SessionHarness } from './backend.js';
import { STORED_HARNESSES } from './harness.js';
import { mayHoldTranscript, setAsideProjectTranscripts } from './transcript-storage.js';
import { transcriptKey, type TranscriptOperation, type TranscriptReply, type TranscriptRequest, type TranscriptRoots } from './transcript-protocol.js';

interface Snapshot {
  cwd: string;
  harness: SessionHarness;
  events: StudioEvent[];
  source: readonly StudioEvent[];
  phase: 'ready' | 'resync';
  revision: number;
  delivery: Promise<void>;
}

const SHUTDOWN_DEADLINE_MS = 800;

export class TranscriptClient {
  async collectImages(request: ImageSweep): Promise<void> {
    await this.post({ kind: 'collect-images', request });
  }
  private readonly root: string;
  private readonly workerUrl: URL;
  private readonly report: (error: string) => void;
  private worker: Worker | undefined;
  private nextId = 0;
  private revision = 0;
  private readonly snapshots = new Map<string, Snapshot>();
  private readonly retired = new WeakSet<readonly StudioEvent[]>();
  private readonly dirty = new Map<string, number>();
  private readonly sealed = new Set<string>();
  private readonly generations = new Map<string, number>();
  private readonly readOnly = new Set<string>();
  private readonly opened = new Set<string>();
  private deaths = 0;
  private loading: Promise<unknown> = Promise.resolve();
  private readonly pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  private error: string | undefined;
  private lifecycle: { phase: 'accepting' } | { phase: 'closing'; completion: Promise<void> } | { phase: 'closed'; completion?: Promise<void> } = { phase: 'accepting' };
  private inventoried = false;
  private rootsAreComplete = false;
  private imageRootIds: string[] = [];
  private rootVersion = -1;

  private acceptRoots(roots: Pick<TranscriptRoots, 'version' | 'imageRoots'> & Partial<Pick<TranscriptRoots, 'rootsComplete'>>): void {
    if (roots.version < this.rootVersion) return;
    this.rootVersion = roots.version;
    this.imageRootIds = roots.imageRoots;
    if (roots.rootsComplete !== undefined) {
      this.rootsAreComplete = roots.rootsComplete;
      this.inventoried = true;
    }
  }

  constructor(root: string, workerUrl: URL, report: (error: string) => void) {
    this.root = root;
    this.workerUrl = workerUrl;
    this.report = report;
  }

  private failed(error: string): void {
    this.rootsAreComplete = false;
    this.error = error;
    this.report(error);
  }

  private start(first?: TranscriptRequest, isRetry = false): Worker {
    if (this.lifecycle.phase === 'closed') throw new Error('transcript client is closed');
    if (this.worker !== undefined) return this.worker;
    const worker = new Worker(this.workerUrl, { workerData: { root: this.root, opened: [...this.opened], isRetry, ...(first === undefined ? {} : { first }) } });
    this.worker = worker;
    this.rootVersion = -1;
    worker.unref();
    worker.on('message', (reply: TranscriptReply) => {
      if (this.worker !== worker) return;
      if (reply.kind === 'failure') {
        this.failed(reply.error);
      } else if (reply.kind === 'persisted') {
        this.acceptRoots(reply);
        for (const [cwd, revision] of Object.entries(reply.revisions)) {
          if ((this.dirty.get(cwd) ?? Infinity) <= revision) this.dirty.delete(cwd);
        }
      } else if (reply.kind === 'inventory') {
        this.acceptRoots(reply);
      } else {
        const waiting = this.pending.get(reply.id);
        this.pending.delete(reply.id);
        if (reply.ok) waiting?.resolve(reply.value);
        else waiting?.reject(new Error(reply.error));
      }
      if (this.pending.size === 0) worker.unref();
    });
    const died = (error: string): void => {
      if (this.worker !== worker) return;
      this.worker = undefined;
      this.deaths += 1;
      for (const snapshot of this.snapshots.values()) snapshot.phase = 'resync';
      this.failed(error);
      for (const waiting of this.pending.values()) waiting.reject(new Error(error));
      this.pending.clear();
    };
    worker.on('error', (error) => died(error.message));
    worker.on('exit', (code) => died(`transcript worker exited (${String(code)})`));
    for (const snapshot of this.snapshots.values()) {
      const revision = this.dirty.get(snapshot.cwd);
      if (revision === undefined || this.sealed.has(snapshot.cwd)) continue;
      this.post({ kind: 'patch', cwd: snapshot.cwd, harness: snapshot.harness, events: snapshot.events, start: 0, revision }).catch((error: unknown) => {
        this.failed(error instanceof Error ? error.message : 'transcript retry failed');
      });
    }
    return worker;
  }

  private post(operation: TranscriptOperation): Promise<unknown> {
    let worker: Worker;
    try {
      worker = this.start();
    } catch (error) {
      return Promise.reject(error);
    }
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      worker.ref();
      try {
        worker.postMessage({ id, operation } satisfies TranscriptRequest);
      } catch (error) {
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  /** On a new worker this goes ahead of every chat still to be saved, so none of those can stop it (ONL-3812). */
  private load(operation: TranscriptOperation, isRetry = false): Promise<unknown> {
    if (this.worker !== undefined) return this.post(operation);
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try {
        this.start({ id, operation }, isRetry).ref();
      } catch (error) {
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  /** One at a time, or a chat that kills the worker fails every other chat loading beside it (ONL-3812). */
  private ask(operation: TranscriptOperation): Promise<unknown> {
    const asked = this.loading.then(async () => {
      const deaths = this.deaths;
      try {
        return await this.load(operation);
      } catch (error) {
        if (this.deaths === deaths) throw error;
        return this.load(operation, true);
      }
    });
    this.loading = asked.catch(() => undefined);
    return asked;
  }

  private sync(operation: TranscriptOperation): unknown {
    const worker = this.start();
    const { port1, port2 } = new MessageChannel();
    const signal = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT);
    try {
      worker.postMessage({ id: ++this.nextId, operation, port: port2, signal } satisfies TranscriptRequest, [port2]);
      if (Atomics.wait(new Int32Array(signal), 0, 0, 15_000) === 'timed-out') {
        this.worker = undefined;
        this.deaths += 1;
        void worker.terminate();
        for (const waiting of this.pending.values()) waiting.reject(new Error('transcript worker did not respond'));
        this.pending.clear();
        throw new Error('transcript worker did not respond');
      }
      const reply = receiveMessageOnPort(port1)?.message as TranscriptReply | undefined;
      if (reply?.kind !== 'reply') throw new Error('missing transcript worker reply');
      if (!reply.ok) throw new Error(reply.error);
      return reply.value;
    } catch (error) {
      this.failed(error instanceof Error ? error.message : 'transcript request failed');
      throw error;
    } finally {
      port1.close();
      port2.close();
    }
  }

  private unreadable(cwd: string, error: unknown): StudioEvent[] {
    if (error instanceof Error && error.message.includes('newer')) this.readOnly.add(cwd);
    return [];
  }

  private failedLoad(cwd: string, error: unknown): [] {
    this.failed(error instanceof Error ? error.message : 'transcript read failed');
    this.unreadable(cwd, error);
    if (mayHoldTranscript(this.root, cwd)) throw error;
    this.opened.add(cwd);
    return [];
  }

  read(cwd: string, harness: SessionHarness): StudioEvent[] {
    const cached = this.snapshots.get(transcriptKey(cwd, harness));
    if (cached !== undefined) return cached.events.slice();
    try {
      return (this.sync({ kind: 'read', cwd, harness }) as StudioEvent[]).slice();
    } catch (error) {
      return this.unreadable(cwd, error);
    }
  }

  /** Rejects when a saved chat could not be loaded, which must not pass for an empty one (ONL-3812). */
  async readRestore(cwd: string, harness: SessionHarness): Promise<StudioEvent[]> {
    const cached = this.snapshots.get(transcriptKey(cwd, harness));
    if (cached !== undefined) return cached.events.slice();
    try {
      const rows = (await this.ask({ kind: 'read', cwd, harness }) as StudioEvent[]).slice();
      this.opened.add(cwd);
      return rows;
    } catch (error) {
      return this.failedLoad(cwd, error);
    }
  }

  /** Which saved chats an agent answered in, as an answer rather than as the chats themselves (ONL-3441). */
  async answered(cwd: string): Promise<SessionHarness[]> {
    try {
      return await this.ask({ kind: 'answered', cwd }) as SessionHarness[];
    } catch (error) {
      return this.failedLoad(cwd, error);
    }
  }

  /** The restored rows are the saved rows, so the save that follows them appends (ONL-3441). */
  private adopted(cwd: string, harness: SessionHarness, events: readonly StudioEvent[], stored: number): Snapshot | undefined {
    if (stored <= 0 || stored > events.length) return undefined;
    return {
      cwd, harness, events: events.slice(0, stored), source: events,
      phase: 'ready', revision: 0, delivery: Promise.resolve(),
    };
  }

  all(): Record<string, StudioEvent[]> {
    let result: Record<string, StudioEvent[]> = {};
    try {
      const stored = this.sync({ kind: 'all' }) as TranscriptRoots & { transcripts: Record<string, StudioEvent[]> };
      result = stored.transcripts;
      this.acceptRoots(stored);
    } catch {
      this.rootsAreComplete = false;
    }
    this.inventoried = true;
    for (const [key, snapshot] of this.snapshots) result[key] = snapshot.events;
    return result;
  }

  rootsComplete(): boolean {
    if (this.error !== undefined) return false;
    if (!this.inventoried) this.imageRoots();
    return this.rootsAreComplete;
  }

  imageRoots(): readonly string[] {
    if (!this.inventoried) {
      try {
        this.acceptRoots(this.sync({ kind: 'roots' }) as TranscriptRoots);
      } catch { this.rootsAreComplete = false; }
    }
    return this.imageRootIds;
  }

  write(cwd: string, harness: SessionHarness, events: readonly StudioEvent[], stored = 0): void {
    if (this.lifecycle.phase !== 'accepting' || this.sealed.has(cwd) || this.retired.has(events)) return;
    this.opened.add(cwd);
    let ready = true;
    try {
      this.start();
    } catch (error) {
      ready = false;
      this.failed(error instanceof Error ? error.message : 'transcript worker could not start');
    }
    const key = transcriptKey(cwd, harness);
    const held = this.snapshots.get(key) ?? this.adopted(cwd, harness, events, stored);
    if (held !== undefined && held.source !== events) this.retired.add(held.source);
    const previous = held?.events ?? [];
    let start = previous.length;
    if (held?.source !== events || start > events.length || (start > 0 && previous[start - 1] !== events[start - 1])) {
      start = 0;
      while (start < previous.length && start < events.length && previous[start] === events[start]) start += 1;
    }
    if (held?.phase === 'resync') start = 0;
    const suffix = events.slice(start);
    previous.length = start;
    for (const event of suffix) previous.push(event);
    const snapshot: Snapshot = held?.source === events ? held : { cwd, harness, events: previous, source: events, phase: held?.phase ?? 'ready', revision: 0, delivery: Promise.resolve() };
    this.snapshots.set(key, snapshot);
    const revision = ++this.revision;
    snapshot.revision = revision;
    const generation = this.generations.get(cwd) ?? 0;
    this.dirty.set(cwd, revision);
    if (!ready) { snapshot.phase = 'resync'; return; }
    snapshot.delivery = this.post({ kind: 'patch', cwd, harness, start, events: suffix, revision }).then(() => {
      if (this.snapshots.get(key) === snapshot && snapshot.revision === revision && start === 0) snapshot.phase = 'ready';
    }).catch((error: unknown) => {
      if (generation !== (this.generations.get(cwd) ?? 0) || this.snapshots.get(key) !== snapshot) return;
      const message = error instanceof Error ? error.message : 'transcript save failed';
      if (message.includes('newer')) this.readOnly.add(cwd);
      snapshot.phase = 'resync';
      this.failed(message);
    });
  }

  async release(cwd: string, harness: SessionHarness, source: readonly StudioEvent[]): Promise<void> {
    const key = transcriptKey(cwd, harness);
    const owner = this.snapshots.get(key);
    if (owner?.source !== source) return;
    const revision = owner?.revision;
    await this.flush();
    if (this.snapshots.get(key) === owner && owner?.revision === revision) {
      this.snapshots.delete(key);
      this.retired.add(source);
    }
  }

  /** Rejects when a saved chat could not be cleared; with none saved, a worker that can't run has nothing to clear (ONL-3812). */
  async clear(cwd: string, harness: SessionHarness): Promise<void> {
    try {
      await this.post({ kind: 'clear', cwd, harness });
    } catch (error) {
      this.failed(error instanceof Error ? error.message : 'transcript clear failed');
      if (mayHoldTranscript(this.root, cwd)) throw error;
    }
    const key = transcriptKey(cwd, harness);
    const owner = this.snapshots.get(key);
    if (owner !== undefined) this.retired.add(owner.source);
    this.snapshots.delete(key);
    this.dirty.delete(cwd);
  }

  /** On this thread: the chat being moved may be the one the worker cannot start beside (ONL-3812). */
  async setAside(cwd: string): Promise<void> {
    this.opened.add(cwd);
    setAsideProjectTranscripts(this.root, cwd);
    this.readOnly.delete(cwd);
    if (this.worker === undefined) return;
    // One already moving chats out of the shared file may have written this one before it died.
    await this.post({ kind: 'set-aside', cwd }).catch(() => setAsideProjectTranscripts(this.root, cwd));
  }

  forget(cwd: string): void {
    this.sync({ kind: 'forget', cwd });
    this.sealed.add(cwd);
    this.generations.set(cwd, (this.generations.get(cwd) ?? 0) + 1);
    this.readOnly.delete(cwd);
    for (const harness of STORED_HARNESSES) {
      const key = transcriptKey(cwd, harness);
      const owner = this.snapshots.get(key);
      if (owner !== undefined) this.retired.add(owner.source);
      this.snapshots.delete(key);
    }
    this.dirty.delete(cwd);
  }

  reopen(cwd: string): void {
    if (!this.sealed.has(cwd)) return;
    this.sync({ kind: 'reopen', cwd });
    this.sealed.delete(cwd);
  }

  async flush(): Promise<void> {
    if (this.worker === undefined && this.dirty.size === 0) return;
    const promised = new Map(this.dirty);
    try {
      const deliveries = Promise.all([...this.snapshots.values()].map(snapshot => snapshot.delivery));
      const [, drained] = await Promise.all([deliveries, this.post({ kind: 'flush' })]);
      let revisions = drained as Record<string, number>;
      let resynced = false;
      for (const [key, snapshot] of this.snapshots) {
        if (snapshot.phase !== 'resync' || this.sealed.has(snapshot.cwd)) continue;
        const revision = ++this.revision;
        snapshot.revision = revision;
        this.dirty.set(snapshot.cwd, revision);
        promised.set(snapshot.cwd, revision);
        await this.post({ kind: 'patch', cwd: snapshot.cwd, harness: snapshot.harness, events: snapshot.events, start: 0, revision });
        resynced = true;
        if (this.snapshots.get(key) === snapshot && snapshot.revision === revision) snapshot.phase = 'ready';
      }
      if (resynced) revisions = await this.post({ kind: 'flush' }) as Record<string, number>;
      for (const [cwd, revision] of Object.entries(revisions)) {
        if ((this.dirty.get(cwd) ?? Infinity) <= revision) this.dirty.delete(cwd);
        this.readOnly.delete(cwd);
      }
      if ([...promised].some(([cwd, revision]) => (this.dirty.get(cwd) ?? Infinity) <= revision)) throw new Error(this.error ?? 'transcript saves were not acknowledged');
      if (this.readOnly.size === 0 && this.dirty.size === 0) {
        if (this.error !== undefined) this.acceptRoots(await this.post({ kind: 'roots' }) as TranscriptRoots);
        this.error = undefined;
      }
    } catch (error) {
      this.failed(error instanceof Error ? error.message : 'transcript drain failed');
      throw error;
    }
  }

  reset(): void {
    if (this.worker !== undefined || this.dirty.size > 0) {
      this.sync({ kind: 'flush' });
      this.sync({ kind: 'settle' });
    }
    this.lifecycle = { phase: 'closed' };
    const worker = this.worker;
    this.worker = undefined;
    if (worker !== undefined) void worker.terminate();
    for (const waiting of this.pending.values()) waiting.resolve(undefined);
    this.pending.clear();
    this.snapshots.clear();
  }

  async close(): Promise<void> {
    if (this.lifecycle.phase === 'closed') return this.lifecycle.completion;
    if (this.lifecycle.phase === 'closing') return this.lifecycle.completion;
    const completion = Promise.resolve().then(() => this.drainAndClose());
    this.lifecycle = { phase: 'closing', completion };
    return completion;
  }

  private async drainAndClose(): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let failure: Error | undefined;
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`transcript shutdown timed out after ${String(SHUTDOWN_DEADLINE_MS)} ms`)), SHUTDOWN_DEADLINE_MS);
    });
    try {
      await Promise.race([this.flush(), deadline]);
      // Every row is saved by now, so a fold that fails or runs out of time costs nothing (ONL-3797).
      if (this.worker !== undefined) await Promise.race([this.post({ kind: 'settle' }), deadline]).catch(() => undefined);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'transcript shutdown failed';
      failure = new Error(`${message} (${String(this.dirty.size)} undrained Projects, ${String(this.pending.size)} pending requests)`);
      this.failed(failure.message);
      throw failure;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      this.lifecycle = { phase: 'closed', completion: this.lifecycle.phase === 'closing' ? this.lifecycle.completion : undefined };
      const worker = this.worker;
      this.worker = undefined;
      for (const waiting of this.pending.values()) waiting.reject(failure ?? new Error('transcript client is closed'));
      this.pending.clear();
      this.snapshots.clear();
      if (worker !== undefined) {
        void worker.terminate().catch((error: unknown) => {
          this.failed(error instanceof Error ? error.message : 'transcript worker termination failed');
        });
        worker.unref();
      }
    }
  }

  status(): { pendingProjects: number; error: string | undefined; readOnlyProjects: string[] } {
    return { pendingProjects: this.dirty.size, error: this.error, readOnlyProjects: [...this.readOnly] };
  }
}
