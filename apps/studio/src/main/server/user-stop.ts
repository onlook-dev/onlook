import { canonicalPath } from '../lib/canonical-path.js';

/** The words every tool uses for a server the person stopped, so the agent hears the same answer wherever it asks. */
export const SERVER_STOPPED = 'The user stopped this server. Leave it stopped until they press Start.';

interface StopIntent {
  scope: 'project' | 'endpoints';
  folders: Set<string>;
  ports: Set<number>;
}

const stoppedFolders = new Map<string, StopIntent>();
let onStop: ((worktree: string) => void) | undefined;

export function observeServerStop(listener: (worktree: string) => void): void {
  onStop = listener;
}

export function noteServerStop(worktree: string, folders?: readonly string[], ports: readonly number[] = []): void {
  const key = canonicalPath(worktree);
  const stopped: StopIntent = folders === undefined ? { scope: 'project', folders: new Set(), ports: new Set() }
    : stoppedFolders.get(key) ?? { scope: 'endpoints', folders: new Set(), ports: new Set() };
  for (const folder of folders ?? []) {
    if (stopped.scope === 'project') stopped.folders.delete(canonicalPath(folder));
    else stopped.folders.add(canonicalPath(folder));
  }
  for (const port of ports) {
    if (stopped.scope === 'project') stopped.ports.delete(port);
    else stopped.ports.add(port);
  }
  if (stopped.scope === 'endpoints' && stopped.folders.size === 0 && stopped.ports.size === 0) return;
  stoppedFolders.set(key, stopped);
  onStop?.(worktree);
}

export function noteServerStart(worktree: string, folders?: readonly string[], ports: readonly number[] = [], coversProject = false): void {
  const key = canonicalPath(worktree);
  const stopped = stoppedFolders.get(key);
  if (stopped === undefined) return;
  if (folders === undefined || (stopped.scope === 'project' && coversProject)) {
    stoppedFolders.delete(key);
    return;
  }
  for (const folder of folders) {
    if (stopped.scope === 'project') stopped.folders.add(canonicalPath(folder));
    else stopped.folders.delete(canonicalPath(folder));
  }
  for (const port of ports) {
    if (stopped.scope === 'project') stopped.ports.add(port);
    else stopped.ports.delete(port);
  }
  if (stopped.scope === 'endpoints' && stopped.folders.size === 0 && stopped.ports.size === 0) stoppedFolders.delete(key);
}

export interface ServerEndpoint {
  folder: string;
  port: number;
}

function stopHolds(stopped: StopIntent, { folder, port }: ServerEndpoint): boolean {
  return stopped.scope === 'project'
    ? !stopped.folders.has(canonicalPath(folder)) || !stopped.ports.has(port)
    : stopped.folders.has(canonicalPath(folder)) || stopped.ports.has(port);
}

export function serverWasStopped(worktree: string, endpoints?: readonly ServerEndpoint[]): boolean {
  const stopped = stoppedFolders.get(canonicalPath(worktree));
  if (stopped === undefined) return false;
  return endpoints === undefined || endpoints.some((endpoint) => stopHolds(stopped, endpoint));
}

/** One lookup for a caller asking about many endpoints: `serverWasStopped` resolves the worktree's real path every call, which is a syscall per Frame (ONL-3763). */
export function serverStopReader(worktree: string): (endpoint: ServerEndpoint) => boolean {
  const stopped = stoppedFolders.get(canonicalPath(worktree));
  return stopped === undefined ? () => false : (endpoint) => stopHolds(stopped, endpoint);
}

export function serverStopContext(worktree: string, context?: string): string | undefined {
  const stopped = stoppedFolders.get(canonicalPath(worktree));
  if (stopped === undefined) return context;
  const scope = stopped.scope === 'project'
    ? `all project servers${stopped.folders.size === 0 ? '' : `. Only servers with both a restarted folder (${[...stopped.folders].join(', ')}) and a restarted port (${[...stopped.ports].join(', ')}) may run`}`
    : `these server folders: ${[...stopped.folders].join(', ')} and ports: ${[...stopped.ports].join(', ')}`;
  return [context, `The user pressed Stop for ${scope}. ` +
    'This was intentional, not a crash. Do not restart them or repair their stopped state. ' +
    'Leave them stopped until the user presses Start. Do not resume work because a background task exited.'].filter(Boolean).join('\n\n');
}
