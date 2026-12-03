export interface IdleProcess {
  readonly cwd: string;
  readonly isStreaming: boolean;
  readonly isTurnLive: boolean;
  readonly needsAttention?: boolean;
}

export class IdleProcesses<Process extends IdleProcess> {
  private readonly entries = new Map<string, {
    cwd: string;
    process?: Process;
    state: { phase: 'running' } | { phase: 'idle'; timer: ReturnType<typeof setTimeout> } | { phase: 'stopping'; done: Promise<void> } | { phase: 'stopped' } | { phase: 'restarting'; done: Promise<void> };
  }>();

  constructor(private readonly stop: (process: Process) => Promise<boolean | void>, private readonly start: (cwd: string) => Promise<void>, private readonly idleMs = 10 * 60_000, private readonly report: (error: unknown) => void = () => undefined) {}

  adopt(key: string, process: Process): void {
    this.forget(key);
    this.entries.set(key, { cwd: process.cwd, process, state: { phase: 'running' } });
    this.activity(key, process);
  }

  activity(key: string, process: Process): void {
    const owner = this.entries.get(key);
    if (owner?.process !== process || owner.state.phase === 'stopping' || owner.state.phase === 'stopped' || owner.state.phase === 'restarting') return;
    if (process.isStreaming || process.isTurnLive || process.needsAttention) {
      if (owner.state.phase === 'idle') clearTimeout(owner.state.timer);
      owner.state = { phase: 'running' };
      return;
    }
    if (owner.state.phase === 'idle') return;
    const timer = setTimeout(() => {
      if (this.entries.get(key) !== owner || owner.state.phase !== 'idle') return;
      if (process.isStreaming || process.isTurnLive || process.needsAttention) { owner.state = { phase: 'running' }; return; }
      const done = Promise.resolve().then(() => this.stop(process)).then((stopped) => {
        if (this.entries.get(key) !== owner) return;
        if (stopped !== false) owner.process = undefined;
        if (owner.state !== stopping) return;
        owner.state = { phase: stopped === false ? 'running' : 'stopped' };
        if (stopped === false) this.activity(key, process);
      });
      const stopping = { phase: 'stopping' as const, done };
      owner.state = stopping;
      void done.catch((error: unknown) => {
        if (this.entries.get(key) === owner) owner.process = undefined;
        if (this.entries.get(key) === owner && owner.state === stopping) owner.state = { phase: 'stopped' };
        this.report(error);
      });
    }, this.idleMs);
    timer.unref?.();
    owner.state = { phase: 'idle', timer };
  }

  async resume(key: string): Promise<void> {
    const owner = this.entries.get(key);
    if (owner === undefined || owner.state.phase === 'running') return;
    if (owner.state.phase === 'idle') {
      clearTimeout(owner.state.timer);
      owner.state = { phase: 'running' };
      if (owner.process !== undefined) this.activity(key, owner.process);
      return;
    }
    if (owner.state.phase === 'restarting') return owner.state.done;
    const stopped = owner.state.phase === 'stopping' ? owner.state.done.catch(() => undefined) : Promise.resolve();
    const done = stopped.then(async () => {
      if (this.entries.get(key) !== owner) return;
      if (owner.process !== undefined) {
        owner.state = { phase: 'running' };
        this.activity(key, owner.process);
        return;
      }
      await this.start(owner.cwd);
      if (this.entries.get(key) === owner) owner.state = { phase: 'stopped' };
    }).catch((error: unknown) => {
      if (this.entries.get(key) === owner) owner.state = { phase: 'stopped' };
      throw error;
    });
    owner.state = { phase: 'restarting', done };
    return done;
  }

  prepare(key: string): void {
    const owner = this.entries.get(key);
    if (owner?.state.phase !== 'stopped' && owner?.state.phase !== 'stopping') return;
    void this.resume(key).catch(this.report);
  }

  forget(key: string): void {
    const owner = this.entries.get(key);
    this.entries.delete(key);
    if (owner?.state.phase === 'idle') clearTimeout(owner.state.timer);
  }

  dispose(): void { for (const key of this.entries.keys()) this.forget(key); }
}
