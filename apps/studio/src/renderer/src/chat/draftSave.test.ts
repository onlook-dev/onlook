import { describe, expect, it } from 'bun:test';
import type { ComposerDraft } from '@studio/events';
import { createDraftSave } from './draftSave.js';

const draft = (text: string): ComposerDraft => ({ text, images: [] });

describe('owned draft saves', () => {
  it('sends every edit immediately, including an accepted send clearing it', () => {
    const saved: ComposerDraft[] = [];
    const owner = createDraftSave((value) => saved.push(value));
    owner.update(draft('first'));
    expect(saved).toEqual([draft('first')]);
    owner.update(draft('first draft'));
    expect(saved).toEqual([draft('first'), draft('first draft')]);
    owner.update(draft(''));
    expect(saved).toEqual([draft('first'), draft('first draft'), draft('')]);
    owner.dispose();
  });

  it('retires the outgoing Project writer and ignores stale events', () => {
    const saved: string[] = [];
    const first = createDraftSave((value) => saved.push(`one:${value.text}`));
    first.update(draft('mid-type'));
    first.dispose();
    const second = createDraftSave((value) => saved.push(`two:${value.text}`));
    second.update(draft('other draft'));
    first.update(draft('stale'));
    first.dispose();
    expect(saved).toEqual(['one:mid-type', 'two:other draft']);
    second.dispose();
  });

  it('does not repeat a successful write for unrelated renders', () => {
    const saved: ComposerDraft[] = [];
    const owner = createDraftSave((value) => saved.push(value));
    owner.update(undefined);
    owner.update(draft('unchanged'));
    owner.update(draft('unchanged'));
    expect(saved).toEqual([draft('unchanged')]);
    owner.dispose();
  });

  it('retries the same draft after a write throws without remembering it as saved', () => {
    const saved: ComposerDraft[] = [];
    let fail = true;
    const owner = createDraftSave((value) => {
      if (fail) throw new Error('write failed');
      saved.push(value);
    });
    expect(() => owner.update(draft('retry me'))).toThrow('write failed');
    fail = false;
    owner.update(draft('retry me'));
    owner.update(draft('retry me'));
    expect(saved).toEqual([draft('retry me')]);
    owner.dispose();
  });

  it('can retire a failed owner without sending into a replacement Project', () => {
    const owner = createDraftSave(() => { throw new Error('write failed'); });
    expect(() => owner.update(draft('outgoing'))).toThrow('write failed');
    owner.dispose();
    expect(() => owner.update(draft('stale'))).not.toThrow();
  });
});
