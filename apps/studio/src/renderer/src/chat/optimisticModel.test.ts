import { describe, expect, it } from 'bun:test';
import { modelSelectionFor } from '@studio/events';
import { reduceOptimisticModel, type OptimisticModelChoice, type PendingModelChoice } from './optimisticModel.js';

const idle: OptimisticModelChoice = { kind: 'idle' };

function pick(value: string): PendingModelChoice {
  return { value };
}

describe('optimistic model ownership', () => {
  it('resets requesting and confirming ownership without letting old completions restore it', () => {
    const owner = pick('opus');
    const requesting = reduceOptimisticModel(idle, { kind: 'pick', owner });
    const confirming = reduceOptimisticModel(requesting, { kind: 'accept', owner });
    const refused = reduceOptimisticModel(requesting, { kind: 'refuse', owner });
    for (const phase of [requesting, confirming, refused]) {
      const reset = reduceOptimisticModel(phase, { kind: 'reset' });
      expect(reset).toEqual(idle);
      expect(reduceOptimisticModel(reset, { kind: 'accept', owner })).toBe(reset);
      expect(reduceOptimisticModel(reset, { kind: 'refuse', owner })).toBe(reset);
      expect(reduceOptimisticModel(reset, { kind: 'confirm', owner, selection: modelSelectionFor('opus') })).toBe(reset);
      const latest = pick('opus');
      const next = reduceOptimisticModel(reset, { kind: 'pick', owner: latest });
      expect(reduceOptimisticModel(next, { kind: 'accept', owner })).toBe(next);
      expect(reduceOptimisticModel(next, { kind: 'refuse', owner })).toBe(next);
    }
  });

  it('gives the latest of two picks ownership', () => {
    const first = pick('sonnet');
    const second = pick('opus');
    const pending = reduceOptimisticModel(idle, { kind: 'pick', owner: first });
    expect(reduceOptimisticModel(pending, { kind: 'pick', owner: second })).toEqual({ kind: 'requesting', owner: second });
  });

  it('holds acceptance until the intended model is projected', () => {
    const owner = pick('opus');
    const requesting = reduceOptimisticModel(idle, { kind: 'pick', owner });
    const confirming = reduceOptimisticModel(requesting, { kind: 'accept', owner });
    expect(confirming).toEqual({ kind: 'confirming', owner });
    expect(reduceOptimisticModel(confirming, { kind: 'confirm', owner, selection: modelSelectionFor('sonnet') })).toBe(confirming);
    expect(reduceOptimisticModel(confirming, { kind: 'confirm', owner, selection: modelSelectionFor('opus') })).toEqual(idle);
  });

  it('cannot confirm from a catalog or selection update before acceptance', () => {
    const owner = pick('opus');
    const requesting = reduceOptimisticModel(idle, { kind: 'pick', owner });
    expect(reduceOptimisticModel(requesting, { kind: 'confirm', owner, selection: modelSelectionFor('opus') })).toBe(requesting);
  });

  it('ignores an older refusal after a different pick', () => {
    const first = pick('sonnet');
    const second = pick('opus');
    const pending = reduceOptimisticModel(reduceOptimisticModel(idle, { kind: 'pick', owner: first }), { kind: 'pick', owner: second });
    expect(reduceOptimisticModel(pending, { kind: 'refuse', owner: first })).toBe(pending);
  });

  it('ignores an older refusal after the same value is picked again', () => {
    const first = pick('opus');
    const second = pick('opus');
    const pending = reduceOptimisticModel(reduceOptimisticModel(idle, { kind: 'pick', owner: first }), { kind: 'pick', owner: second });
    expect(reduceOptimisticModel(pending, { kind: 'refuse', owner: first })).toBe(pending);
    expect(reduceOptimisticModel(pending, { kind: 'refuse', owner: second })).toEqual({ kind: 'refused', owner: second });
  });

  it('rolls back the current owner on refusal', () => {
    const owner = pick('opus');
    const requesting = reduceOptimisticModel(idle, { kind: 'pick', owner });
    expect(reduceOptimisticModel(requesting, { kind: 'refuse', owner })).toEqual({ kind: 'refused', owner });
    const confirming = reduceOptimisticModel(requesting, { kind: 'accept', owner });
    expect(reduceOptimisticModel(confirming, { kind: 'refuse', owner })).toEqual({ kind: 'refused', owner });
  });

  it('owns refusal notification and settlement without accepting obsolete refusals', () => {
    const owner = pick('opus');
    const obsolete = pick('opus');
    const requesting = reduceOptimisticModel(idle, { kind: 'pick', owner });
    const refused = reduceOptimisticModel(requesting, { kind: 'refuse', owner, refusal: 'signed-out' });
    expect(refused).toEqual({ kind: 'refused', owner, refusal: 'signed-out' });
    expect(reduceOptimisticModel(refused, { kind: 'refuse', owner: obsolete })).toBe(refused);
    expect(reduceOptimisticModel(refused, { kind: 'refuse', owner })).toBe(refused);
    expect(reduceOptimisticModel(refused, { kind: 'accept', owner })).toBe(refused);
    expect(reduceOptimisticModel(refused, { kind: 'settle', owner: obsolete })).toBe(refused);
    const settled = reduceOptimisticModel(refused, { kind: 'settle', owner });
    expect(settled).toEqual(idle);
    expect(reduceOptimisticModel(settled, { kind: 'refuse', owner })).toBe(settled);
    const latest = pick('opus');
    const next = reduceOptimisticModel(refused, { kind: 'pick', owner: latest });
    expect(reduceOptimisticModel(next, { kind: 'settle', owner })).toBe(next);
  });

  it('ignores an older acceptance after a different pick', () => {
    const first = pick('sonnet');
    const second = pick('opus');
    const pending = reduceOptimisticModel(reduceOptimisticModel(idle, { kind: 'pick', owner: first }), { kind: 'pick', owner: second });
    expect(reduceOptimisticModel(pending, { kind: 'accept', owner: first })).toBe(pending);
  });

  it('ignores an older acceptance after the same value is picked again', () => {
    const first = pick('opus');
    const second = pick('opus');
    const pending = reduceOptimisticModel(reduceOptimisticModel(idle, { kind: 'pick', owner: first }), { kind: 'pick', owner: second });
    expect(reduceOptimisticModel(pending, { kind: 'accept', owner: first })).toBe(pending);
    expect(reduceOptimisticModel(pending, { kind: 'accept', owner: second })).toEqual({ kind: 'confirming', owner: second });
  });

  it('does not confuse a resolved automatic selection with an explicit pick', () => {
    const owner = pick('sonnet');
    const requesting = reduceOptimisticModel(idle, { kind: 'pick', owner });
    const confirming = reduceOptimisticModel(requesting, { kind: 'accept', owner });
    expect(reduceOptimisticModel(confirming, {
      kind: 'confirm', owner, selection: { kind: 'provider-default', resolved: 'sonnet' },
    })).toBe(confirming);
    expect(reduceOptimisticModel(confirming, { kind: 'confirm', owner, selection: modelSelectionFor('sonnet') })).toEqual(idle);
  });

  it.each([undefined, 'sonnet', 'opus'])('confirms automatic independently of its resolved model: %s', (resolved) => {
    const owner = pick('default');
    const requesting = reduceOptimisticModel(idle, { kind: 'pick', owner });
    const confirming = reduceOptimisticModel(requesting, { kind: 'accept', owner });
    expect(reduceOptimisticModel(confirming, { kind: 'confirm', owner, selection: modelSelectionFor('sonnet') })).toBe(confirming);
    expect(reduceOptimisticModel(confirming, {
      kind: 'confirm', owner, selection: modelSelectionFor('default', resolved),
    })).toEqual(idle);
  });

  it('ignores a stale confirmation effect even for a repeated same-model pick', () => {
    const first = pick('opus');
    const second = pick('opus');
    const requesting = reduceOptimisticModel(idle, { kind: 'pick', owner: second });
    const confirming = reduceOptimisticModel(requesting, { kind: 'accept', owner: second });
    expect(reduceOptimisticModel(confirming, {
      kind: 'confirm', owner: first, selection: modelSelectionFor('opus'),
    })).toBe(confirming);
  });

  it('keeps settled state through late refusals and acceptances', () => {
    const owner = pick('opus');
    const requesting = reduceOptimisticModel(idle, { kind: 'pick', owner });
    const confirming = reduceOptimisticModel(requesting, { kind: 'accept', owner });
    const settled = reduceOptimisticModel(confirming, { kind: 'confirm', owner, selection: modelSelectionFor('opus') });
    expect(reduceOptimisticModel(settled, { kind: 'refuse', owner })).toBe(settled);
    expect(reduceOptimisticModel(settled, { kind: 'accept', owner })).toBe(settled);
  });
});
