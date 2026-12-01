import { describe, expect, it } from 'bun:test';
import type { ComposerDraft } from '@studio/events';
import { createDraftSave, DRAFT_SAVE_DELAY } from './draftSave.js';

const draft = (text: string): ComposerDraft => ({ text, images: [] });
const wait = (): Promise<void> => new Promise((done) => setTimeout(done, DRAFT_SAVE_DELAY + 20));

describe('owned draft saves', () => {
  it('flushes immediately without retiring the current writer', () => {
    const saved: ComposerDraft[] = [];
    const owner = createDraftSave((value) => saved.push(value));
    owner.update(draft('before close'));
    owner.flush();
    owner.flush();
    expect(saved).toEqual([draft('before close')]);
    owner.update(draft('after cancelled close'));
    owner.dispose();
    expect(saved).toEqual([draft('before close'), draft('after cancelled close')]);
  });
  it('debounces edits into the latest draft, including an accepted send clearing it', async () => {
    const saved: ComposerDraft[] = [];
    const owner = createDraftSave((value) => saved.push(value));
    owner.update(draft('first'));
    owner.update(draft('first draft'));
    expect(saved).toEqual([]);
    await wait();
    expect(saved).toEqual([draft('first draft')]);
    owner.update(draft(''));
    await wait();
    expect(saved).toEqual([draft('first draft'), draft('')]);
    owner.dispose();
  });

  it('flushes the outgoing project once and ignores events after disposal', async () => {
    const saved: string[] = [];
    const first = createDraftSave((value) => saved.push(`one:${value.text}`));
    first.update(draft('mid-type'));
    first.dispose();
    const second = createDraftSave((value) => saved.push(`two:${value.text}`));
    second.update(draft('other draft'));
    first.update(draft('stale'));
    first.dispose();
    await wait();
    expect(saved).toEqual(['one:mid-type', 'two:other draft']);
    second.dispose();
  });

  it('does not postpone a save when unrelated renders offer the same payload', async () => {
    const saved: ComposerDraft[] = [];
    const owner = createDraftSave((value) => saved.push(value));
    owner.update(draft('unchanged'));
    const timer = setInterval(() => owner.update(draft('unchanged')), 10);
    try {
      await wait();
      expect(saved).toEqual([draft('unchanged')]);
    } finally {
      clearInterval(timer);
      owner.dispose();
    }
  });
});
