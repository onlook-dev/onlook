import { describe, expect, it } from 'bun:test';
import type { FrameShown } from '@studio/events';
import { CLEAR_FRAME_QUOTE_TOOL_NAME } from '../main/agent-host/tool-names.js';
import { frameShownWords } from './frame-shown.js';

function words(shown: FrameShown, covers = true): string {
  return frameShownWords(shown, CLEAR_FRAME_QUOTE_TOOL_NAME, covers) ?? '';
}

describe('what the agent is told a frame shows (ONL-2960)', () => {
  it('says a crashed page crashed, and that Restart opens it again (ONL-3412)', () => {
    for (const covers of [true, false]) {
      const said = words({ kind: 'crashed' }, covers);
      expect(said).toContain('crashed');
      expect(said).toContain('Restart');
      expect(said).not.toContain('not answering');
    }
  });

  it('keeps a page nothing answered apart from a crashed one (ONL-3412)', () => {
    expect(words({ kind: 'unreachable' })).toContain('not answering');
    expect(words({ kind: 'crashed' })).not.toBe(words({ kind: 'unreachable' }));
  });

  it('says nothing about a frame showing its page', () => {
    expect(frameShownWords({ kind: 'page' }, CLEAR_FRAME_QUOTE_TOOL_NAME, true)).toBeUndefined();
    expect(frameShownWords(undefined, CLEAR_FRAME_QUOTE_TOOL_NAME, true)).toBeUndefined();
  });

  it('names the tool that clears a quote, and only with covers on', () => {
    expect(words({ kind: 'quote', quote: 'A bakery site' })).toContain(CLEAR_FRAME_QUOTE_TOOL_NAME);
    expect(frameShownWords({ kind: 'quote', quote: 'A bakery site' }, CLEAR_FRAME_QUOTE_TOOL_NAME, false)).toBeUndefined();
  });
});
