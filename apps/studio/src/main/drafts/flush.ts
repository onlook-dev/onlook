export const DRAFT_FLUSH_TIMEOUT_MS = 250;

interface DraftFlushPort {
  id: number;
  owner: string;
  isDestroyed(): boolean;
  isCrashed(): boolean;
  request(requestId: number): void;
  onDestroyed(listener: () => void): () => void;
}

type Completion = 'ready' | 'destroyed' | 'crashed' | 'superseded' | 'timeout' | 'send-failure';
type Schedule = (callback: () => void, delay: number) => () => void;

interface PendingFlush {
  phase: 'waiting' | Completion;
  requestId: number;
  owner: string;
  promise: Promise<void>;
  finish(reason: Completion): void;
}

const scheduleTimeout: Schedule = (callback, delay) => {
  const timer = setTimeout(callback, delay);
  return () => { clearTimeout(timer); };
};

export class DraftFlushCoordinator {
  private readonly pending = new Map<number, PendingFlush>();
  private nextRequestId = 0;

  constructor(
    private readonly warn: (viewId: number, reason: 'timeout' | 'send-failure') => void,
    private readonly schedule: Schedule = scheduleTimeout,
  ) {}

  flush(port: DraftFlushPort): Promise<void> {
    const pending = this.pending.get(port.id);
    if (port.isDestroyed() || port.isCrashed()) {
      pending?.finish(port.isDestroyed() ? 'destroyed' : 'crashed');
      return Promise.resolve();
    }
    if (pending?.owner === port.owner) return pending.promise;
    pending?.finish('superseded');

    const requestId = ++this.nextRequestId;
    const { promise, resolve } = Promise.withResolvers<void>();
    let cancelTimeout = (): void => {};
    let stopListening = (): void => {};
    const finish = (reason: Completion): void => {
      const owned = this.pending.get(port.id);
      if (owned?.requestId !== requestId || owned.phase !== 'waiting') return;
      owned.phase = reason;
      this.pending.delete(port.id);
      cancelTimeout();
      stopListening();
      resolve();
      if (reason === 'timeout' || reason === 'send-failure') this.warn(port.id, reason);
    };
    this.pending.set(port.id, { phase: 'waiting', requestId, owner: port.owner, promise, finish });
    cancelTimeout = this.schedule(() => { finish('timeout'); }, DRAFT_FLUSH_TIMEOUT_MS);
    stopListening = port.onDestroyed(() => { finish('destroyed'); });
    try {
      if (port.isDestroyed()) finish('destroyed');
      else if (port.isCrashed()) finish('crashed');
      else port.request(requestId);
    } catch {
      finish('send-failure');
    }
    return promise;
  }

  acknowledge(viewId: number, requestId: unknown): void {
    const pending = this.pending.get(viewId);
    if (pending !== undefined && pending.requestId === requestId) pending.finish('ready');
  }
}
