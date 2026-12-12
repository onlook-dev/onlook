export const GITHUB_PROJECT_TOOL_NAME = 'github_project';

export interface GithubProjectProgress {
  id: string;
  worktreePath: string;
  phase: 'creating';
}

export type GithubProjectCommand =
  | { kind: 'push' }
  | { kind: 'pull' | 'fetch'; branch?: string }
  | { kind: 'create-pr'; title?: string; body?: string };

export const GITHUB_BRANCH_MAX_LENGTH = 255;
export const GITHUB_PR_TITLE_MAX_LENGTH = 256;
export const GITHUB_PR_BODY_MAX_LENGTH = 65_536;

export function validGithubBranch(branch: unknown): branch is string {
  return typeof branch === 'string' && branch.length > 0 && branch.length <= GITHUB_BRANCH_MAX_LENGTH
    && !branch.startsWith('-') && !branch.startsWith('/') && !branch.endsWith('/')
    && !branch.startsWith('refs/')
    && !branch.endsWith('.') && !branch.includes('..') && !branch.includes('@{')
    && !/[\s\x00-\x1f\x7f~^:?*[\\]/.test(branch) && branch !== '@'
    && branch.split('/').every((part) => part.length > 0 && !part.startsWith('.') && !part.endsWith('.lock'));
}

export function validGithubTitle(title: unknown): title is string {
  return typeof title === 'string' && title.trim().length > 0 && title.length <= GITHUB_PR_TITLE_MAX_LENGTH && !/[\r\n\0]/.test(title);
}

export function validGithubBody(body: unknown): body is string {
  return typeof body === 'string' && body.length <= GITHUB_PR_BODY_MAX_LENGTH && !body.includes('\0');
}

export function validGithubProjectCommand(value: unknown): value is GithubProjectCommand {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const command = value as Record<string, unknown>;
  if (command['kind'] === 'push') return Object.keys(command).every((key) => key === 'kind');
  if (command['kind'] === 'pull' || command['kind'] === 'fetch') {
    return Object.keys(command).every((key) => key === 'kind' || key === 'branch')
      && (command['branch'] === undefined || validGithubBranch(command['branch']));
  }
  if (command['kind'] !== 'create-pr' || !Object.keys(command).every((key) => ['kind', 'title', 'body'].includes(key))) return false;
  return (command['title'] === undefined || validGithubTitle(command['title']))
    && (command['body'] === undefined || validGithubBody(command['body']));
}

export type GithubProjectCode =
  | 'created' | 'pushed' | 'pulled' | 'fetched'
  | 'no_changes' | 'push_refused' | 'pull_refused'
  | 'sso_required' | 'approval_required'
  | 'disconnected' | 'revoked' | 'expired' | 'missing_scopes'
  | 'not_configured' | 'provider_unavailable' | 'rate_limited' | 'token_lifetime' | 'git_unavailable'
  | 'not_found' | 'invalid_request' | 'not_offered' | 'read_only' | 'forbidden'
  | 'dirty' | 'busy' | 'cancelled' | 'changed';

export type GithubProjectResult =
  | { code: 'created'; message: string; number: number; url: string }
  | { code: Exclude<GithubProjectCode, 'created'>; message: string };
