export type GithubProjectCommand =
  | { kind: 'push' }
  | { kind: 'pull' | 'fetch'; branch?: string }
  | { kind: 'create-pr'; title?: string; body?: string };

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
