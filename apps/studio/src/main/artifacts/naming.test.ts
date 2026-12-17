import { describe, expect, it } from 'bun:test';
import { nextArtifactTitle } from './naming.js';

describe('the title a minted artifact wears (ONL-2568)', () => {
  it('starts at one', () => {
    expect(nextArtifactTitle([])).toBe('Sample 1');
  });

  it('never repeats a title a sketch already wears', () => {
    // Two sketches that read the same in the Designs list are two a designer cannot attach.
    expect(nextArtifactTitle(['Sample 1'])).toBe('Sample 2');
    expect(nextArtifactTitle(['Sample 1', 'Sample 2'])).toBe('Sample 3');
  });

  it('fills the gap a delete left rather than counting', () => {
    expect(nextArtifactTitle(['Sample 1', 'Sample 3'])).toBe('Sample 2');
  });

  it('ignores titles the user chose, however they read', () => {
    expect(nextArtifactTitle(['Pricing', 'Checkout'])).toBe('Sample 1');
  });

  it('reads a padded title as the one it is', () => {
    expect(nextArtifactTitle(['  Sample 1  '])).toBe('Sample 2');
  });
});
