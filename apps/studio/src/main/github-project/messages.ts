import type { GithubProjectCode, GithubProjectResult } from '@studio/events';
import { t, type StringKey } from '@studio/i18n';

const messages = {
  pushed: 'github.project.pushed',
  pulled: 'github.project.pulled',
  fetched: 'github.project.fetched',
  no_changes: 'github.project.no_changes',
  push_refused: 'github.project.push_refused',
  pull_refused: 'github.project.pull_refused',
  sso_required: 'github.project.sso_required',
  approval_required: 'github.project.approval_required',
  disconnected: 'github.project.disconnected',
  revoked: 'github.project.revoked',
  expired: 'github.project.expired',
  missing_scopes: 'github.project.missing_scopes',
  not_configured: 'github.project.not_configured',
  provider_unavailable: 'github.project.provider_unavailable',
  rate_limited: 'github.project.rate_limited',
  token_lifetime: 'github.project.token_lifetime',
  git_unavailable: 'github.project.git_unavailable',
  not_found: 'github.project.not_found',
  invalid_request: 'github.project.invalid_request',
  not_offered: 'github.project.not_offered',
  read_only: 'github.project.read_only',
  forbidden: 'github.project.forbidden',
  dirty: 'github.project.dirty',
  busy: 'github.project.busy',
  cancelled: 'github.project.cancelled',
  changed: 'github.project.changed',
} as const satisfies Record<Exclude<GithubProjectCode, 'created'>, StringKey>;

export function githubProjectResult(code: Exclude<GithubProjectCode, 'created'>): Exclude<GithubProjectResult, { code: 'created' }> {
  const safeCode = typeof code === 'string' && Object.hasOwn(messages, code) ? code : 'invalid_request';
  return { code: safeCode, message: t(messages[safeCode]) };
}

export function githubProjectCreated(number: number, url: string): Extract<GithubProjectResult, { code: 'created' }> {
  return { code: 'created', message: t('github.project.created'), number, url };
}
