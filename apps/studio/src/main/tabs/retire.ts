import { isInPlaceWorkspace } from '@studio/events';
import { appSweepDeps, sweepWorktree } from '../server/sweep.js';
import { registeredProject, workspaceProcessRoot } from '../workspace/store.js';
import { noteTabClosed } from './closed.js';
import { logger } from './log.js';

const sweepClosed = (worktree: string): Promise<number> => sweepWorktree(worktree, workspaceProcessRoot(worktree), appSweepDeps(worktree));

/** The sweep is the backstop: a session kill takes the harness's own background tasks, never a server left running beside them (ONL-2556). Not awaited: the close is done and this cannot fail it. */
export function retireWorktree(worktree: string, sweep: (worktree: string) => Promise<number> = sweepClosed): void {
  noteTabClosed(worktree);
  const record = registeredProject(worktree);
  if (record !== undefined && isInPlaceWorkspace(record)) return;
  void sweep(worktree).catch((error: unknown) => logger.warn('sweeping a closed workspace failed', { error }));
}
