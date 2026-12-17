import { join } from 'node:path';
import type { ProjectSetupService } from '../project-setup/runner.js';
import type { StarterRestartOutcome } from './starter-restart.js';

export type ReopenOutcome = 'starter' | 'saved' | 'unknown' | 'stopped';

export interface SetupReopenDeps {
  registered(cwd: string): boolean;
  stillOpen(cwd: string): boolean;
  isInPlace(cwd: string): boolean;
  isStarterProject(cwd: string): boolean;
  setup(): Pick<ProjectSetupService, 'read' | 'run'>;
  restartStarter(cwd: string): Promise<StarterRestartOutcome | void>;
  stopped(cwd: string, endpoints?: readonly { folder: string; port: number }[]): boolean;
}

export async function restartProjectOnOpen(cwd: string, deps: SetupReopenDeps): Promise<ReopenOutcome> {
  if (!deps.registered(cwd) || !deps.stillOpen(cwd)) return 'unknown';
  const setup = deps.setup();
  const saved = deps.isInPlace(cwd) ? null : setup.read(cwd).saved;
  if (saved) {
    const servers = saved.definition.servers;
    const free = servers.filter((server) => !deps.stopped(cwd, [{ folder: join(cwd, server.cwd), port: server.port }]));
    if (free.length === 0 && deps.stopped(cwd)) return 'stopped';
    await setup.run(cwd, free.length === servers.length ? { action: 'start' } : { action: 'start', serverIds: free.map((server) => server.id) });
    return 'saved';
  }
  if (deps.isStarterProject(cwd)) return (await deps.restartStarter(cwd)) === 'stopped' ? 'stopped' : 'starter';
  return 'unknown';
}
