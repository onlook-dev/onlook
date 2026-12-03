import type { BaseRefSource } from '@studio/events';
import type { CommitRead } from './git.js';
import type { HeadJudgement } from '../telemetry/events.js';

// A worktree not at the commit it was asked for is recorded even when `git worktree add` succeeded (ONL-2351).
export function judgeWorktreeHead(input: {
  expectedCommit: CommitRead;
  actualHead: CommitRead;
  baseRefSource: BaseRefSource;
}): HeadJudgement {
  const base_kind = input.baseRefSource === 'local-main' ? 'local-main' : 'remote';
  if (input.expectedCommit.kind === 'failed' || input.actualHead.kind === 'failed') {
    return {
      head_check: 'read-failed', head_matches: null, base_kind,
      base_read_failure: input.expectedCommit.kind === 'failed' ? input.expectedCommit.reason : null,
      head_read_failure: input.actualHead.kind === 'failed' ? input.actualHead.reason : null,
    };
  }
  return input.expectedCommit.commit === input.actualHead.commit
    ? { head_check: 'match', head_matches: true, base_kind }
    : { head_check: 'mismatch', head_matches: false, base_kind };
}

export function worktreeHeadError(judged: HeadJudgement): Error | undefined {
  switch (judged.head_check) {
    case 'match': return undefined;
    case 'mismatch': return Object.assign(new Error(`worktree head does not match the ${judged.base_kind} base`), { name: 'WorktreeHeadMismatchError' });
    case 'read-failed': return Object.assign(new Error('could not read the worktree head or base commit'), { name: 'WorktreeHeadReadError' });
  }
}
