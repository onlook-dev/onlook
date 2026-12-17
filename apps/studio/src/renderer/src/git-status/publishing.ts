import type { GithubProjectResult, GitSnapshotRow } from '@studio/events';

export function readPublishingResult(text: string | undefined): GithubProjectResult | undefined {
  if (text === undefined) return undefined;
  try {
    const value: unknown = JSON.parse(text);
    if (value === null || typeof value !== 'object' || !('code' in value) || !('message' in value) || typeof value.message !== 'string') return undefined;
    const { code, message } = value;
    switch (code) {
      case 'created':
        if ('number' in value && typeof value.number === 'number' && 'url' in value && typeof value.url === 'string') return { code, message, number: value.number, url: value.url };
        return undefined;
      case 'pushed': case 'pulled': case 'fetched': case 'no_changes': case 'push_refused': case 'pull_refused':
      case 'sso_required': case 'approval_required': case 'disconnected': case 'revoked': case 'expired': case 'missing_scopes':
      case 'not_configured': case 'provider_unavailable': case 'rate_limited': case 'token_lifetime': case 'git_unavailable':
      case 'not_found': case 'invalid_request': case 'not_offered': case 'read_only': case 'forbidden':
      case 'dirty': case 'busy': case 'cancelled': case 'changed':
        return { code, message };
      default: return undefined;
    }
  } catch {
    return undefined;
  }
}

export interface PublishingRefusal {
  context: string;
  message: string;
  action: string;
}

export function publishingContext(row: GitSnapshotRow | undefined): string {
  const facts = row?.invalidated ? undefined : row?.measurement;
  return JSON.stringify(facts === undefined ? null : [facts.connectionMeasured, facts.connectionAccount,
    facts.repo, facts.branch, facts.baseBranch, facts.access, facts.ahead, facts.dirty, facts.pr?.number]);
}

export function publishingRefusal(result: GithubProjectResult, row: GitSnapshotRow | undefined, action: string): PublishingRefusal | undefined {
  switch (result.code) {
    case 'created': case 'pushed': case 'pulled': case 'fetched': case 'cancelled':
      return undefined;
    default:
      return { context: publishingContext(row), message: result.message, action };
  }
}

export type PublishingState =
  | { kind: 'legacy' }
  | { kind: 'ready' }
  | { kind: 'nothing' }
  | { kind: 'working'; action: string }
  | { kind: 'attention'; message: string; action: string }
  | { kind: 'open'; number: number; url: string };

export function publishingState(enabled: boolean, row: GitSnapshotRow | undefined, action?: string, refusal?: PublishingRefusal): PublishingState {
  if (!enabled) return { kind: 'legacy' };
  const facts = row?.measurement;
  if (row?.invalidated || (facts?.connectionMeasured !== true && facts?.connectViaBrowser)) return { kind: 'legacy' };
  if (action !== undefined && facts?.connectionMeasured === true) return { kind: 'working', action };
  if (refusal !== undefined && refusal.context === publishingContext(row)) return { kind: 'attention', message: refusal.message, action: refusal.action };
  if (facts?.connectionMeasured !== true || row?.invalidated || facts.head !== 'branch' || facts.origin !== 'github') return { kind: 'legacy' };
  if (facts.pr?.state === 'OPEN') return { kind: 'open', number: facts.pr.number, url: facts.pr.url };
  if (facts.access !== 'granted' || facts.prUnknown || row?.stale || facts.pr !== undefined) return { kind: 'legacy' };
  if (facts.branch === facts.baseBranch || (facts.baseExists && facts.ahead === 0 && !facts.dirty)) return { kind: 'nothing' };
  return { kind: 'ready' };
}
