import { isAbsolute } from 'node:path';
import { GITHUB_PR_TITLE_MAX_LENGTH, validGithubBranch } from '@studio/events';
import { githubRepositoryFromUrl } from '../git-status/measure.js';
import { currentBranch, defaultRemote, git, readCommit, remoteUrl } from '../workspace/git.js';

export { validGithubBranch } from '@studio/events';
export { githubRepositoryFromUrl } from '../git-status/measure.js';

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

export async function githubProjectFacts(cwd: string, base: string): Promise<GithubProjectFacts | undefined> {
  const remote = await defaultRemote(cwd);
  if (remote === undefined) return undefined;
  const [url, branch, oid, objects, title, status] = await Promise.all([
    remoteUrl(cwd, remote),
    currentBranch(cwd),
    readCommit(cwd, 'HEAD'),
    git(cwd, ['rev-parse', '--path-format=absolute', '--git-path', 'objects']),
    git(cwd, ['log', '-1', '--format=%s']),
    git(cwd, ['status', '--porcelain']),
  ]);
  const repository = url === undefined ? undefined : githubRepositoryFromUrl(url);
  if (repository === undefined || ![objects, title, status].every((result) => result.ok)
    || !validGithubBranch(branch) || !validGithubBranch(base) || oid.kind !== 'read'
    || !/^[0-9a-f]{40,64}$/.test(oid.commit) || !isAbsolute(objects.out)) return undefined;
  return { repository, remote, branch, base, oid: oid.commit, objectDirectory: objects.out, title: title.out.slice(0, GITHUB_PR_TITLE_MAX_LENGTH), dirty: status.out.length > 0 };
}
