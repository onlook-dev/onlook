import { describe, expect, it } from 'bun:test';
import { measurement, row } from '@studio/git-ui/measurement-fixtures';
import { publishingRefusal, publishingState } from './publishing.js';

const branch = measurement({ connectionMeasured: true, ahead: 1 });
const open = measurement({ ...branch, pr: {
  number: 42, url: 'https://github.com/example/project/pull/42', state: 'OPEN', isDraft: false,
  mergeStateStatus: 'CLEAN', baseRefName: 'main', checks: 'passing', updatedAt: '2026-01-01T00:00:00Z',
} });

describe('connected publishing button', () => {
  it('off, unknown and stale stay on the ordinary Git readout', () => {
    expect(publishingState(false, row(branch), 'push')).toEqual({ kind: 'legacy' });
    expect(publishingState(true, row(measurement({ ...branch, prUnknown: true })))).toEqual({ kind: 'legacy' });
    expect(publishingState(true, row(branch, { stale: true }))).toEqual({ kind: 'legacy' });
  });

  it('derives ready, nothing, working and open from facts and the current action', () => {
    expect(publishingState(true, row(branch))).toEqual({ kind: 'ready' });
    expect(publishingState(true, row(measurement({ ...branch, ahead: 0 })))).toEqual({ kind: 'nothing' });
    expect(publishingState(true, row(open), 'push')).toEqual({ kind: 'working', action: 'push' });
    expect(publishingState(true, row(open))).toEqual({ kind: 'open', number: 42, url: open.pr!.url });
  });

  it('keeps a refusal across refreshes, not across attempts or changed facts', () => {
    const refusal = publishingRefusal({ code: 'sso_required', message: 'Sign in to your organization.' }, row(branch), 'create-pr');
    expect(publishingState(true, row(branch, { trigger: 'interval' }), undefined, refusal)).toEqual({ kind: 'attention', message: 'Sign in to your organization.', action: 'create-pr' });
    expect(publishingState(true, row(branch), 'create-pr', refusal)).toEqual({ kind: 'working', action: 'create-pr' });
    expect(publishingState(true, row(open), undefined, refusal)).toEqual({ kind: 'open', number: 42, url: open.pr!.url });
    expect(publishingRefusal({ code: 'cancelled', message: 'Cancelled' }, row(branch), 'create-pr')).toBeUndefined();
  });

  it('does not place a retry in front of Connect GitHub', () => {
    const disconnected = row(measurement({ connectViaBrowser: true, connectionMeasured: false, ghAuthed: false }));
    const refusal = publishingRefusal({ code: 'disconnected', message: 'Connect GitHub.' }, disconnected, 'create-pr');
    expect(publishingState(true, disconnected, undefined, refusal)).toEqual({ kind: 'legacy' });
  });
});
