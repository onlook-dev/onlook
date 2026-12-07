import type { ToolFileChange, TurnFileObservation } from '@studio/events';
import { TurnFileIndex } from './turn-file-index.js';
import { inWorktree } from './written-paths.js';

type UnavailableReason = Extract<TurnFileObservation, { phase: 'unavailable' }>['reason'];

type ObservationState = (
  | { phase: 'idle' }
  | { phase: 'unavailable'; reason: UnavailableReason }
  | { phase: 'preparing'; pending: Promise<void> }
  | { phase: 'running'; tree: string }
  | { phase: 'finishing'; pending: Promise<ToolFileChange[]> }
  | { phase: 'finished'; changes: ToolFileChange[] }
);
type Observation = { turnId: string; state: ObservationState; canceled: Promise<void>; cancel: () => void };

function observation(turnId: string): Observation {
  const canceled = Promise.withResolvers<void>();
  return { turnId, state: { phase: 'idle' }, canceled: canceled.promise, cancel: () => canceled.resolve() };
}

function parseChanges(cwd: string, output: string): ToolFileChange[] {
  const fields = output.split('\0');
  const changes = new Map<string, ToolFileChange>();
  for (let index = 0; index < fields.length; index += 1) {
    const field = fields[index]!;
    if (field.startsWith(':')) {
      const status = field.slice(-1);
      const path = inWorktree(fields[++index], cwd);
      if (path !== null && (status === 'A' || status === 'D' || status === 'M' || status === 'T')) {
        changes.set(path, { path, operation: status === 'A' ? 'create' : status === 'D' ? 'delete' : 'edit' });
      }
    } else {
      const match = /^(\d+)\t(\d+)\t([\s\S]+)$/.exec(field);
      const path = match === null ? null : inWorktree(match[3], cwd);
      const change = path === null ? undefined : changes.get(path);
      if (change !== undefined && match !== null) {
        change.additions = Number(match[1]);
        change.deletions = Number(match[2]);
      }
    }
  }
  return [...changes.values()];
}

export class TurnFileChanges {
  private observation: Observation = observation('');
  private readonly cwd: string;
  private readonly snapshot: (cwd: string) => Promise<string>;
  private readonly compare: (cwd: string, before: string, after: string) => Promise<ToolFileChange[]>;
  private readonly index: TurnFileIndex;
  private publish: (turnId: string, state: TurnFileObservation) => void = () => {};

  constructor(cwd: string, snapshot?: (cwd: string) => Promise<string>, compare?: (cwd: string, before: string, after: string) => Promise<ToolFileChange[]>) {
    this.cwd = cwd;
    this.index = new TurnFileIndex(cwd);
    this.snapshot = snapshot ?? (() => this.index.capture());
    this.compare = compare ?? (async (_cwd, before, after) => before === after ? [] : parseChanges(cwd, await this.index.compare(before, after)));
  }

  onChange(publish: (turnId: string, state: TurnFileObservation) => void): void {
    this.publish = publish;
  }

  announce(): void {
    const owner = this.observation;
    const state = owner.state;
    if (state.phase === 'idle') return;
    this.publish(owner.turnId, state.phase === 'finished' ? { phase: 'ready', files: state.changes } : state.phase === 'unavailable' ? { phase: 'unavailable', reason: state.reason } : { phase: 'preparing' });
  }

  begin(turnId: string): void {
    const state = this.observation.state;
    if (this.observation.turnId !== '' && state.phase !== 'finished' && state.phase !== 'unavailable') this.unavailable('superseded');
    this.observation.cancel();
    this.observation = observation(turnId);
  }

  cancel(): void {
    if (this.observation.turnId !== '' && this.observation.state.phase !== 'finished') this.unavailable('closed');
    void this.index.close().catch(() => {});
  }

  interrupt(): void {
    if (this.observation.state.phase === 'preparing') this.unavailable('interrupted');
  }

  unavailable(reason: UnavailableReason): void {
    const owner = this.observation;
    if (owner.state.phase === 'unavailable') return;
    owner.state = { phase: 'unavailable', reason };
    owner.cancel();
    this.publish(owner.turnId, { phase: 'unavailable', reason });
  }

  async gate(): Promise<boolean> {
    const owner = this.observation;
    if (owner.state.phase === 'idle') void this.prepare(owner.turnId);
    if (owner.state.phase === 'preparing') await Promise.race([owner.state.pending, owner.canceled]);
    return this.observation === owner && owner.state.phase === 'running';
  }

  ungatedWrite(): void {
    this.unavailable('ungated-tool');
  }

  async prepare(turnId: string): Promise<void> {
    const owner = this.observation;
    if (owner.turnId !== turnId) return;
    if (owner.state.phase === 'preparing') return owner.state.pending;
    if (owner.state.phase !== 'idle') return;
    const pending = this.snapshot(this.cwd).then((tree) => {
      if (this.observation === owner && owner.state === preparing) owner.state = { phase: 'running', tree };
    }, () => {
      if (this.observation === owner && owner.state === preparing) this.unavailable('baseline-failed');
    });
    const preparing: ObservationState = { phase: 'preparing', pending };
    owner.state = preparing;
    this.publish(turnId, { phase: 'preparing' });
    await pending;
  }

  async finish(turnId: string): Promise<ToolFileChange[]> {
    const owner = this.observation;
    if (owner.turnId !== turnId) return [];
    const state = owner.state;
    if (state.phase === 'preparing') {
      await state.pending;
      return this.finish(turnId);
    }
    if (state.phase === 'finishing') return state.pending;
    if (state.phase === 'finished') return state.changes;
    if (state.phase !== 'running') return [];
    const pending = this.snapshot(this.cwd).then((tree) => this.compare(this.cwd, state.tree, tree)).then((changes) => {
      if (this.observation !== owner || owner.state !== finishing) return [];
      owner.state = { phase: 'finished', changes };
      this.publish(turnId, { phase: 'ready', files: changes });
      return changes;
    }, () => {
      if (this.observation === owner && owner.state === finishing) this.unavailable('capture-failed');
      return [];
    });
    const finishing: ObservationState = { phase: 'finishing', pending };
    owner.state = finishing;
    return pending;
  }
}
