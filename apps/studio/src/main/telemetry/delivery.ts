import { batchGrant, enforceCap, pendingBatchesAsync, readBatch, removeBatch, type OutboxEvent } from './outbox.js';

export type SendOutcome = 'sent' | 'refused' | 'retry';
interface Entry {
  batch?: readonly OutboxEvent[];
  path?: string;
  outcome?: SendOutcome;
}
interface Run {
  phase: 'restoring' | 'sending';
  initial?: Promise<readonly string[]>;
  entries: Entry[];
  task?: Promise<void>;
}
type DeliveryState = { phase: 'empty' } | { phase: 'pending-disk'; entries: Entry[] } | { phase: 'sending'; run: Run };

export function createTelemetryDelivery(options: {
  grant: string | undefined;
  send(batch: readonly OutboxEvent[]): Promise<SendOutcome>;
  persist(batch: readonly OutboxEvent[]): string | undefined;
  refused(batch: readonly OutboxEvent[]): void;
  dropped(count: number): void;
}) {
  let state: DeliveryState = { phase: 'sending', run: { phase: 'restoring', initial: pendingBatchesAsync(), entries: [] } };
  const entries = (): Entry[] => state.phase === 'empty' ? [] : state.phase === 'sending' ? state.run.entries : state.entries;
  const owns = (run: Run): boolean => state.phase === 'sending' && state.run === run;

  const retain = (pending: Entry[]): void => {
    const { kept, dropped, droppedBatches } = enforceCap(pending.flatMap((entry) => entry.path === undefined ? [] : [entry.path]));
    if (dropped > 0) options.dropped(dropped);
    for (const batch of droppedBatches) options.refused(batch);
    const keptPaths = new Set(kept);
    for (let index = pending.length - 1; index >= 0; index -= 1) {
      const entry = pending[index]!;
      if (entry.path !== undefined && !keptPaths.has(entry.path)) pending.splice(index, 1);
    }
  };

  const persist = (): void => {
    const pending = entries();
    let written = false;
    for (const entry of pending) {
      if (entry.path !== undefined || entry.batch === undefined) continue;
      entry.path = options.persist(entry.batch);
      written ||= entry.path !== undefined;
    }
    if (written) retain(pending);
  };

  const drain = async (run: Run): Promise<void> => {
    if (run.phase === 'restoring') {
      const paths = await run.initial;
      if (!owns(run)) return;
      const known = new Set(run.entries.flatMap((entry) => entry.path === undefined ? [] : [entry.path]));
      const restored = (paths ?? []).filter((path) => !known.has(path)).map((path) => ({ path }));
      run.entries.unshift(...restored);
      if (restored.length > 0 && known.size > 0) retain(run.entries);
      run.phase = 'sending';
      run.initial = undefined;
    }
    while (owns(run) && run.entries.length > 0) {
      const entry = run.entries[0]!;
      if (entry.path !== undefined && options.grant === undefined) {
        run.entries.shift();
        continue;
      }
      if (entry.path !== undefined && batchGrant(entry.path) !== options.grant) {
        removeBatch(entry.path);
        run.entries.shift();
        continue;
      }
      const batch = entry.batch ?? (entry.path === undefined ? undefined : readBatch(entry.path));
      if (batch === undefined) {
        if (entry.path !== undefined) removeBatch(entry.path);
        run.entries.shift();
        continue;
      }
      const outcome = await options.send(batch);
      if (!owns(run)) return;
      entry.outcome = outcome;
      if (outcome === 'retry') {
        persist();
        const saved = run.entries.filter((pending) => pending.path !== undefined);
        state = saved.length === 0 ? { phase: 'empty' } : { phase: 'pending-disk', entries: saved };
        return;
      }
      if (outcome === 'refused') options.refused(batch);
      if (entry.path !== undefined) removeBatch(entry.path);
      const index = run.entries.indexOf(entry);
      if (index !== -1) run.entries.splice(index, 1);
    }
    if (owns(run)) state = { phase: 'empty' };
  };

  const send = (): Promise<void> => {
    if (state.phase === 'empty') return Promise.resolve();
    if (state.phase === 'pending-disk') state = { phase: 'sending', run: { phase: 'sending', entries: state.entries } };
    const run = state.run;
    run.task ??= Promise.resolve().then(() => drain(run));
    return run.task;
  };

  return {
    enqueue(batch: readonly OutboxEvent[], durable: boolean): { persisted: boolean; send: () => Promise<SendOutcome> } {
      const entry: Entry = { batch };
      if (state.phase === 'empty') state = { phase: 'sending', run: { phase: 'sending', entries: [entry] } };
      else entries().push(entry);
      if (durable) persist();
      return {
        persisted: entry.path !== undefined,
        send: async () => {
          await send();
          return entry.outcome ?? 'refused';
        },
      };
    },
    send,
    persist,
    cancel(): void { state = { phase: 'empty' }; },
  };
}
