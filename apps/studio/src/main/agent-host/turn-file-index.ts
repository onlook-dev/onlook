import { git } from '../workspace/git.js';
import { createPrivateIndex, type PrivateIndex } from '../workspace/private-index.js';

type IndexState = { phase: 'idle' } | { phase: 'busy'; pending: Promise<unknown> } | { phase: 'closed'; pending: Promise<void> };

export class TurnFileIndex {
  private state: IndexState = { phase: 'idle' };
  private index: PrivateIndex | undefined;
  private readonly cwd: string;
  private readonly execute: typeof git;

  constructor(cwd: string, execute: typeof git = git) {
    this.cwd = cwd;
    this.execute = execute;
  }

  private enqueue<Value>(run: (index: PrivateIndex) => Promise<Value>): Promise<Value> {
    const owner = this.state;
    if (owner.phase === 'closed') return Promise.reject(new Error('Turn files closed'));
    const pending = (owner.phase === 'busy' ? owner.pending.catch(() => {}) : Promise.resolve()).then(async () => {
      this.index ??= await createPrivateIndex(this.cwd, this.execute, true);
      try { return await run(this.index); }
      catch (error) {
        const index = this.index;
        this.index = undefined;
        await index.close();
        throw error;
      }
    });
    const busy: IndexState = { phase: 'busy', pending };
    this.state = busy;
    void pending.then(() => {
      if (this.state === busy) this.state = { phase: 'idle' };
    }, () => {
      if (this.state === busy) this.state = { phase: 'idle' };
    });
    return pending;
  }

  capture(): Promise<string> {
    return this.enqueue(index => index.capture());
  }

  compare(before: string, after: string): Promise<string> {
    return this.enqueue(index => index.run(['diff-tree', '--no-commit-id', '--raw', '--numstat', '--no-renames', '-r', '-z', before, after, '--', '.']));
  }

  close(): Promise<void> {
    const owner = this.state;
    if (owner.phase === 'closed') return owner.pending;
    const pending = (async () => {
      if (owner.phase === 'busy') await owner.pending.catch(() => {});
      await this.index?.close();
      this.index = undefined;
    })();
    this.state = { phase: 'closed', pending };
    return pending;
  }
}
