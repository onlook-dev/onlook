import { describe, expect, it } from 'bun:test';
import { judgeWorktreeHead, worktreeHeadError } from './head-check.js';
import type { CommitRead } from './git.js';
import type { CommitReadFailure } from '../telemetry/events.js';

const read = (commit: string): CommitRead => ({ kind: 'read', commit });
const failed = (reason: CommitReadFailure): CommitRead => ({ kind: 'failed', reason });

describe('judgeWorktreeHead', () => {
  it('matches only when both commits exist and are equal', () => {
    expect(judgeWorktreeHead({ expectedCommit: read('abc'), actualHead: read('abc'), baseRefSource: 'remote-head' })).toEqual({ head_check: 'match', head_matches: true, base_kind: 'remote' });
    expect(judgeWorktreeHead({ expectedCommit: read('abc'), actualHead: read('def'), baseRefSource: 'remote-head' })).toEqual({ head_check: 'mismatch', head_matches: false, base_kind: 'remote' });
  });

  // A failed Git read cannot establish a mismatch, so missing commits no longer share that diagnostic.
  it.each(['command-failed', 'timed-out', 'not-a-repository', 'missing-ref'] as const)('keeps %s distinct from a genuine mismatch on either side', (reason) => {
    for (const side of ['base', 'head', 'both'] as const) {
      const judged = judgeWorktreeHead({
        expectedCommit: side === 'head' ? read('abc') : failed(reason),
        actualHead: side === 'base' ? read('abc') : failed(reason),
        baseRefSource: 'local-main',
      });
      expect(judged).toEqual({
        head_check: 'read-failed', head_matches: null, base_kind: 'local-main',
        base_read_failure: side === 'head' ? null : reason,
        head_read_failure: side === 'base' ? null : reason,
      });
      expect(worktreeHeadError(judged)?.name).toBe('WorktreeHeadReadError');
      expect(worktreeHeadError(judged)?.message).not.toContain('does not match');
      expect(JSON.stringify(judged)).not.toContain('abc');
    }
  });

  it('names only a comparison of two different commits as a mismatch', () => {
    const judged = judgeWorktreeHead({ expectedCommit: read('abc'), actualHead: read('def'), baseRefSource: 'local-main' });
    expect(worktreeHeadError(judged)?.name).toBe('WorktreeHeadMismatchError');
    expect(worktreeHeadError(judged)?.message).toBe('worktree head does not match the local-main base');
  });

  it('reports no error when the commits match', () => {
    expect(worktreeHeadError(judgeWorktreeHead({ expectedCommit: read('abc'), actualHead: read('abc'), baseRefSource: 'remote-head' }))).toBeUndefined();
  });

  it('names the base kind', () => {
    expect(judgeWorktreeHead({ expectedCommit: read('abc'), actualHead: read('abc'), baseRefSource: 'local-main' }).base_kind).toBe('local-main');
    expect(judgeWorktreeHead({ expectedCommit: read('abc'), actualHead: read('abc'), baseRefSource: 'remote-head' }).base_kind).toBe('remote');
  });
});
