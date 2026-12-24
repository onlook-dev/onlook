import { describe, expect, it } from 'bun:test';
import type { FrameShown } from '@studio/events';
import { CLEAR_FRAME_QUOTE_TOOL_NAME } from '../main/agent-host/tool-names.js';
import { SERVER_STOPPED } from '../main/server/user-stop.js';
import { frameShownWords } from './frame-shown.js';

function words(shown: FrameShown, covers = true): string {
  return frameShownWords(shown, { clearQuoteTool: CLEAR_FRAME_QUOTE_TOOL_NAME, covers }) ?? '';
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
    expect(frameShownWords({ kind: 'page' }, { clearQuoteTool: CLEAR_FRAME_QUOTE_TOOL_NAME, covers: true })).toBeUndefined();
    expect(frameShownWords(undefined, { clearQuoteTool: CLEAR_FRAME_QUOTE_TOOL_NAME, covers: true })).toBeUndefined();
  });

  it('names the tool that clears a quote, and only with covers on', () => {
    expect(words({ kind: 'quote', quote: 'A bakery site' })).toContain(CLEAR_FRAME_QUOTE_TOOL_NAME);
    expect(frameShownWords({ kind: 'quote', quote: 'A bakery site' }, { clearQuoteTool: CLEAR_FRAME_QUOTE_TOOL_NAME, covers: false })).toBeUndefined();
  });

  it('never offers Start for a server the person stopped themselves (ONL-3763)', () => {
    for (const covers of [true, false]) {
      const said = frameShownWords({ kind: 'cover', cover: 'dead' }, { covers, stopped: SERVER_STOPPED }) ?? '';
      expect(said).toContain(SERVER_STOPPED);
      expect(said).not.toContain('Start it to bring the page back');
      expect(said).toContain(covers ? 'a cover' : 'a notice');
    }
  });

  it('still offers Start for a server that went down on its own', () => {
    expect(words({ kind: 'cover', cover: 'dead' })).toContain('Start it to bring the page back');
  });
});
