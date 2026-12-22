import { isStarterServedProject, starterDemandFacts, type StarterControl, type StarterStart } from '../server/index.js';
import { resolveStarterDemand } from '../server/starter-demand.js';

export interface StarterRestartDeps {
  starter: Pick<StarterControl, 'portFor' | 'isPresent'> | undefined;
  start(worktreePath: string, port: number): Promise<StarterStart | void>;
  isBlankProject?: (worktreePath: string) => boolean;
}

export type StarterRestartOutcome = 'spawned' | 'already-running' | 'absent' | 'stopped';

export async function restartStarterOnOpen(
  worktreePath: string,
  deps: StarterRestartDeps,
): Promise<StarterRestartOutcome> {
  const { starter, isBlankProject = isStarterServedProject } = deps;
  const answer = resolveStarterDemand(starterDemandFacts(worktreePath, starter, isBlankProject));
  if (answer.phase === 'running') return 'already-running';
  if (answer.act === 'prompt') return 'absent';
  return (await deps.start(worktreePath, answer.port)) === 'stopped' ? 'stopped' : 'spawned';
}
