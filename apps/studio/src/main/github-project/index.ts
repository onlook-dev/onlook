import { IPC_EMIT, IPC_INVOKE, UUID_SHAPE, verifiedSubject } from '@studio/events';
import { onAccountSessionChanged } from '../cloud/index.js';
import { proofSwitchOn } from '../diagnostics/gate.js';
import { flagOn } from '../flags/index.js';
import { githubImportBackend } from '../github-import/index.js';
import { gitStatusHost } from '../git-status/index.js';
import { readIdentity } from '../identity/store.js';
import { handle } from '../ipc/bridge.js';
import { sendToRenderer } from '../tabs/broadcast.js';
import { knownProject } from '../workspace/store.js';
import { createGithubProjectService, type GithubProjectDeps } from './service.js';
import { githubProjectResult } from './messages.js';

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

function validId(value: unknown): value is { id: string } {
  return value !== null && typeof value === 'object' && 'id' in value && typeof value.id === 'string'
    && UUID_SHAPE.test(value.id.toLowerCase());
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
      const result = await owner.run(project.root, request.command, undefined, request.id, () => {
        sendToRenderer(event.sender, IPC_EMIT.githubProjectProgress, { id: request.id, worktreePath: project.root, phase: 'creating' });
      });
      const status = gitStatusHost();
      if (status === undefined) throw new Error('Git status is unavailable');
      await status.turnEnded(project.root, request.id);
      return result;
    } finally {
      event.sender.removeListener('destroyed', cancel);
    }
  }, () => githubProjectResult('cancelled'));
  handle(IPC_INVOKE.cancelGithubProject, (project, request) => {
    if (validId(request)) githubProjectService().cancel(project.root, request.id);
  }, () => {});
}
