import { isAbsolute } from 'node:path';
import { defaultRemote, git } from '../workspace/git.js';

export interface GithubProjectFacts {
  repository: string;
  remote: string;
  branch: string;
  base: string;
  oid: string;
  objectDirectory: string;
  title: string;
  dirty: boolean;
}

export function githubRepositoryFromUrl(url: string): string | undefined {
  const matched = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(url);
  if (matched === null) return undefined;
  const repository = `${matched[1]}/${matched[2]}`;
  return repository.split('/').some((part) => part === '.' || part === '..') ? undefined : repository;
}

export function validGithubBranch(branch: unknown): branch is string {
  return typeof branch === 'string' && branch.length > 0 && branch.length <= 255
    && !branch.startsWith('-') && !branch.startsWith('/') && !branch.endsWith('/')
    && !branch.startsWith('refs/')
    && !branch.endsWith('.') && !branch.includes('..') && !branch.includes('@{')
    && !/[\s\x00-\x1f\x7f~^:?*[\\]/.test(branch) && branch !== '@'
    && branch.split('/').every((part) => part.length > 0 && !part.startsWith('.') && !part.endsWith('.lock'));
}

export async function githubProjectFacts(cwd: string, base: string): Promise<GithubProjectFacts | undefined> {
  const remote = await defaultRemote(cwd);
  if (remote === undefined) return undefined;
  const [url, branch, oid, objects, title, status] = await Promise.all([
    git(cwd, ['config', '--get', `remote.${remote}.url`]),
    git(cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD']),
    git(cwd, ['rev-parse', '--verify', 'HEAD^{commit}']),
    git(cwd, ['rev-parse', '--path-format=absolute', '--git-path', 'objects']),
    git(cwd, ['log', '-1', '--format=%s']),
    git(cwd, ['status', '--porcelain']),
  ]);
  const repository = url.ok ? githubRepositoryFromUrl(url.out) : undefined;
  if (repository === undefined || ![branch, oid, objects, title, status].every((result) => result.ok)
    || !validGithubBranch(branch.out) || !validGithubBranch(base)
    || !/^[0-9a-f]{40,64}$/.test(oid.out) || !isAbsolute(objects.out)) return undefined;
  return { repository, remote, branch: branch.out, base, oid: oid.out, objectDirectory: objects.out, title: title.out.slice(0, 256), dirty: status.out.length > 0 };
}
