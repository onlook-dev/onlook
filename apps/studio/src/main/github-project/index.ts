import { IPC_INVOKE, verifiedSubject } from '@studio/events';
import { onAccountSessionChanged } from '../cloud/index.js';
import { proofSwitchOn } from '../diagnostics/gate.js';
import { flagOn } from '../flags/index.js';
import { githubImportBackend } from '../github-import/index.js';
import { gitStatusHost } from '../git-status/index.js';
import { readIdentity } from '../identity/store.js';
import { handle } from '../ipc/bridge.js';
import { log } from '../log/index.js';
import { knownProject } from '../workspace/store.js';
import { createGithubProjectService, type GithubProjectDeps } from './service.js';
import { githubProjectResult } from './messages.js';
import { githubProjectFacts } from './facts.js';

let service: ReturnType<typeof createGithubProjectService> | undefined;
let fixture: Partial<GithubProjectDeps> = {};

export function githubProjectService(): ReturnType<typeof createGithubProjectService> {
  service ??= createGithubProjectService({
    enabled: () => flagOn('github-import'),
    subject: () => verifiedSubject(readIdentity()),
    backend: githubImportBackend,
    project: knownProject,
    ...fixture,
  });
  return service;
}

export async function fetchGithubProject(cwd: string, branch: string): Promise<boolean | undefined> {
  if (!flagOn('github-import')) return undefined;
  const project = knownProject(cwd);
  if (project === undefined || await githubProjectFacts(cwd, project.baseBranch) === undefined) return undefined;
  const result = await githubProjectService().run(cwd, { kind: 'fetch', branch });
  return result.code === 'disconnected' || result.code === 'not_configured' ? undefined : result.code === 'fetched';
}

function validId(value: unknown): value is { id: string } {
  return value !== null && typeof value === 'object' && 'id' in value && typeof value.id === 'string'
    && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value.id);
}

export function registerGithubProjectHandlers(): void {
  onAccountSessionChanged(() => githubProjectService().cancelAll());
  if (proofSwitchOn('STUDIO_GITHUB_PROOF')) {
    const hook = {
      install(deps: Partial<GithubProjectDeps>): void {
        service?.cancelAll();
        service = undefined;
        fixture = deps;
      },
      run: (cwd: string, command: unknown) => githubProjectService().run(cwd, command),
    };
    (globalThis as { __studioGithubProjectProof?: typeof hook }).__studioGithubProjectProof = hook;
  }
  handle(IPC_INVOKE.githubProject, async (project, request, event) => {
    if (!validId(request) || !('command' in request)) return githubProjectResult('invalid_request');
    const owner = githubProjectService();
    const cancel = (): void => owner.cancel(project.root, request.id);
    event.sender.once('destroyed', cancel);
    try {
      const result = await owner.run(project.root, request.command, undefined, request.id);
      void gitStatusHost()?.turnEnded(project.root).catch(() => log('github-project').warn('status refresh failed'));
      return result;
    } finally {
      event.sender.removeListener('destroyed', cancel);
    }
  }, () => githubProjectResult('cancelled'));
  handle(IPC_INVOKE.cancelGithubProject, (project, request) => {
    if (validId(request)) githubProjectService().cancel(project.root, request.id);
  }, () => {});
}
