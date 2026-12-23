import { describe, expect, it } from 'bun:test';
import { flyToPolicy, type FlyToAsker } from './flyTo.js';

describe('what a camera request does about following and about an object not on screen yet (ONL-3616)', () => {
  it("ends following as the person's own request is read", () => {
    expect(flyToPolicy('person')).toEqual({ endsFollowing: 'at-once', whenMissing: 'wait' });
  });

  it('ends following for a Designs pick only once the camera has actually moved (ONL-3579)', () => {
    expect(flyToPolicy('designs')).toEqual({ endsFollowing: 'if-moved', whenMissing: 'give-up' });
  });

  it('never ends following for a move Onlook made itself, and drops it rather than outliving the arrival', () => {
    expect(flyToPolicy('onlook')).toEqual({ endsFollowing: 'never', whenMissing: 'give-up' });
  });

  it('answers every asker with a policy of its own', () => {
    const answers = (['person', 'designs', 'onlook'] satisfies FlyToAsker[]).map((by) => flyToPolicy(by));

    expect(answers.map((policy) => policy.endsFollowing)).toEqual(['at-once', 'if-moved', 'never']);
    expect(answers.map((policy) => policy.whenMissing)).toEqual(['wait', 'give-up', 'give-up']);
  });
});
