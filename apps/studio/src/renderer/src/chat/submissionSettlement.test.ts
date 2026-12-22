import { describe, expect, it } from 'bun:test';
import { pickSettlement, shouldClearComposerText } from './submissionSettlement.js';

describe('shouldClearComposerText', () => {
  it('clears only when the controlled composer has not changed since submit', () => {
    expect(shouldClearComposerText(4, 4)).toBe(true);
    expect(shouldClearComposerText(4, 5)).toBe(false);
  });
});

describe('pickSettlement', () => {
  it('holds the picks for a held prompt, whose take restores only its images', () => {
    expect(pickSettlement(true)).toBe('hold');
  });

  it('releases them for a prompt that actually went', () => {
    expect(pickSettlement(false)).toBe('release');
  });
});
