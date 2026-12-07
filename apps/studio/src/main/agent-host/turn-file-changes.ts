import type { ToolFileChange } from '@studio/events';
import { captureWorktreeTree, git } from '../workspace/git.js';
import { inWorktree } from './written-paths.js';

type Observation = { turnId: string } & (
  | { phase: 'idle'; tree?: string }
  | { phase: 'unavailable' }
  | { phase: 'preparing'; pending: Promise<void> }
  | { phase: 'ready' | 'running'; tree: string }
  | { phase: 'finishing'; pending: Promise<ToolFileChange[]> }
  | { phase: 'finished'; tree: string; changes: ToolFileChange[] }
);

async function compareTrees(cwd: string, before: string, after: string): Promise<ToolFileChange[]> {
  if (before === after) return [];
  const result = await git(cwd, ['diff-tree', '--no-commit-id', '--raw', '--numstat', '--no-renames', '-r', '-z', before, after, '--', '.']);
  if (!result.ok) throw new Error('Cannot compare turn files');
  const fields = result.out.split('\0');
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
  private observation: Observation = { phase: 'idle', turnId: '' };
  private readonly cwd: string;
  private readonly snapshot: typeof captureWorktreeTree;
  private readonly compare: typeof compareTrees;

  constructor(cwd: string, snapshot = captureWorktreeTree, compare = compareTrees) {
    this.cwd = cwd;
    this.snapshot = snapshot;
    this.compare = compare;
  }

  begin(turnId: string): void {
    const tree = this.observation.phase === 'finished' ? this.observation.tree : undefined;
    this.observation = { phase: 'idle', turnId, tree };
  }

  cancel(): void {
    this.observation = { phase: 'unavailable', turnId: this.observation.turnId };
  }

  dispatch(turnId: string): void {
    const owner = this.observation;
    if (owner.turnId === turnId && owner.phase === 'ready') this.observation = { ...owner, phase: 'running' };
  }

  cancelPreparation(): boolean {
    if (!['idle', 'preparing', 'ready'].includes(this.observation.phase)) return false;
    this.cancel();
    return true;
  }

  async prepare(turnId: string): Promise<void> {
    const owner = this.observation;
    if (owner.turnId !== turnId) return;
    if (owner.phase === 'preparing') return owner.pending;
    if (owner.phase !== 'idle') return;
    const pending = this.snapshot(this.cwd).then((tree) => {
      if (this.observation === preparing) this.observation = { phase: 'ready', turnId, tree };
    }, () => {
      if (this.observation === preparing) this.observation = { phase: 'unavailable', turnId };
    });
    const preparing: Observation = { phase: 'preparing', turnId, pending };
    this.observation = preparing;
    await pending;
  }

  async finish(turnId: string): Promise<ToolFileChange[]> {
    const owner = this.observation;
    if (owner.turnId !== turnId) return [];
    if (owner.phase === 'preparing') {
      await owner.pending;
      return this.finish(turnId);
    }
    if (owner.phase === 'finishing') return owner.pending;
    if (owner.phase === 'finished') return owner.changes;
    if (owner.phase === 'idle' && owner.tree !== undefined) {
      this.observation = { phase: 'ready', turnId, tree: owner.tree };
      return this.finish(turnId);
    }
    if (owner.phase !== 'ready' && owner.phase !== 'running') return [];
    const pending = this.snapshot(this.cwd).then(async (tree) => ({ tree, changes: await this.compare(this.cwd, owner.tree, tree) })).then(({ tree, changes }) => {
      if (this.observation !== finishing) return [];
      this.observation = { phase: 'finished', turnId, tree, changes };
      return changes;
    }, () => {
      if (this.observation === finishing) this.observation = { phase: 'unavailable', turnId };
      return [];
    });
    const finishing: Observation = { phase: 'finishing', turnId, pending };
    this.observation = finishing;
    return pending;
  }
}
