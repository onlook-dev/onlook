import { describe, expect, it } from 'bun:test';
import type { AgentEmoteEvent } from '@studio/events';
import { decideEmote, EMOTE_GAP_MS, emotePlayer, type EmoteSeat } from './emote.js';

const FRONT = { now: 10_000, lastAt: undefined, tab: 'front', frame: 'none' } as const;

describe('an outside agent’s emote', () => {
  it('plays in the Project’s front tab with no cursor and no Frame named', () => {
    expect(decideEmote(FRONT)).toEqual({ play: true, seen: 'front', frameIgnored: false });
  });

  it('plays at most one every few seconds per Project, and says how long to wait', () => {
    expect(decideEmote({ ...FRONT, lastAt: FRONT.now - EMOTE_GAP_MS + 1 })).toEqual({ play: false, why: 'too-soon', waitMs: 1 });
    expect(decideEmote({ ...FRONT, lastAt: FRONT.now - EMOTE_GAP_MS }).play).toBe(true);
  });

  it('never opens a tab: with none open it plays nowhere', () => {
    expect(decideEmote({ ...FRONT, tab: 'none' })).toEqual({ play: false, why: 'no-tab' });
  });

  it('plays in a tab behind another, and marks that the person may not have seen it', () => {
    expect(decideEmote({ ...FRONT, tab: 'behind' })).toEqual({ play: true, seen: 'behind', frameIgnored: false });
  });

  it('plays when the Frame it names is not on the page in view, and marks the Frame ignored', () => {
    for (const frame of ['missing', 'other-page'] as const) {
      expect({ frame, outcome: decideEmote({ ...FRONT, frame }) }).toEqual({ frame, outcome: { play: true, seen: 'front', frameIgnored: true } });
    }
    expect(decideEmote({ ...FRONT, frame: 'here' })).toEqual({ play: true, seen: 'front', frameIgnored: false });
  });
});

describe('playing an emote through its seat', () => {
  const FRAME = 'frame-1';
  function rig(overrides: Partial<EmoteSeat> = {}, canvasAnswers: () => boolean = () => true) {
    let clock = 10_000;
    const sent: AgentEmoteEvent[] = [];
    const play = emotePlayer({
      now: () => clock,
      docId: () => 'doc-1',
      tab: () => 'front',
      frame: (_cwd, frameId) => Promise.resolve(frameId === undefined ? 'none' : frameId === FRAME ? 'here' : 'other-page'),
      send: (_cwd, event) => {
        sent.push(event);
        return Promise.resolve(canvasAnswers());
      },
      ...overrides,
    });
    return { play, sent, advance: (ms: number) => (clock += ms) };
  }
  const love = { feeling: 'love', from: 'claude-code' } as const;

  it('starts the cap only on a burst the canvas plays', async () => {
    let canvasAnswers = false;
    const { play, sent, advance } = rig({}, () => canvasAnswers);
    await play('/p', love);
    canvasAnswers = true;
    advance(10);
    await play('/p', love);
    expect(sent).toHaveLength(2);
    advance(10);
    await play('/p', love);
    expect(sent).toHaveLength(2);
  });

  it('treats a Project whose canvas was never opened as having no tab, and sends nothing', async () => {
    const { play, sent } = rig({ docId: () => undefined });
    await play('/p', love);
    expect(sent).toEqual([]);
  });

  it('sends the Frame only when it is on the page in view', async () => {
    const { play, sent, advance } = rig();
    await play('/p', { ...love, frameId: FRAME });
    advance(EMOTE_GAP_MS);
    await play('/p', { ...love, frameId: 'on-another-page' });
    expect(sent.map((event) => event.frameId)).toEqual([FRAME, null]);
  });
});
