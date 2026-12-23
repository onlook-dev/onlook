import { describe, expect, it } from 'bun:test';
import type { BrowserNode, FrameFacts, FrameHealth, FrameServerCover, FrameShownUnderQuote } from '@studio/events';
import { SERVER_STOPPED } from '../server/user-stop.js';
import { agentFrameHealth, frameServerReading, frameServerStopped, noPageReason, type FrameWithoutPage } from './no-page.js';

const URL = 'http://localhost:4300/';

const page = (shown: FrameShownUnderQuote, userStopped = false): FrameWithoutPage => ({ shown, url: URL, userStopped });

const cover = (cover: FrameServerCover): FrameShownUnderQuote => ({ kind: 'cover', cover });

describe('the health the agent reads', () => {
  it.each([
    [{ kind: 'page' } as const, 'live'],
    [{ kind: 'loading' } as const, 'loading'],
    [{ kind: 'starting' } as const, 'loading'],
    [cover('dead'), 'unreachable'],
    [cover('non-started'), 'unreachable'],
    [{ kind: 'crashed' } as const, 'unreachable'],
    [{ kind: 'load-failed' } as const, 'unreachable'],
    [{ kind: 'unreachable' } as const, 'unreachable'],
  ] as [FrameShownUnderQuote, FrameHealth][])('reads %o as %s', (shown, expected) => {
    expect(agentFrameHealth(shown)).toBe(expected);
  });
});

describe('why a Frame has no page for a script or a screenshot', () => {
  it('names the person’s Stop, in the words every other tool uses', () => {
    const reason = noPageReason('frame-a', page(cover('dead'), true));
    expect(reason).toContain(SERVER_STOPPED);
    expect(reason).toContain(URL);
    expect(frameServerStopped(page(cover('dead'), true))).toBe(true);
  });

  it('names a server that has not started as the person’s Stop too, once they pressed it', () => {
    expect(noPageReason('frame-a', page(cover('non-started'), true))).toContain(SERVER_STOPPED);
  });

  it('never blames the person for a server they did not stop', () => {
    for (const shown of [cover('dead'), cover('non-started')]) {
      expect(noPageReason('frame-a', page(shown))).not.toContain(SERVER_STOPPED);
      expect(frameServerStopped(page(shown))).toBe(false);
    }
  });

  it('keeps a stop off a cover the person cannot press Start on', () => {
    for (const held of ['occupied', 'container', 'users-own'] as const) {
      expect(frameServerStopped(page(cover(held), true))).toBe(false);
      expect(noPageReason('frame-a', page(cover(held), true))).not.toContain(SERVER_STOPPED);
    }
  });

  it.each([
    [cover('non-started'), 'its server has not started yet'],
    [cover('occupied'), 'another program holds that port'],
    [cover('container'), 'a container holds that port'],
    [cover('users-own'), "the person's own server there is not answering"],
    [{ kind: 'starting' } as const, 'is starting'],
    [{ kind: 'crashed' } as const, 'its page crashed'],
  ])('names %o', (shown, words) => {
    expect(noPageReason('frame-a', page(shown))).toContain(words);
  });

  it('leaves the caller’s own refusal where main can name nothing better', () => {
    for (const shown of [{ kind: 'page' } as const, { kind: 'loading' } as const, { kind: 'load-failed' } as const, { kind: 'unreachable' } as const]) {
      expect(noPageReason('frame-a', page(shown))).toBeUndefined();
    }
  });
});

describe('the server a Frame is judged against', () => {
  const node = { kind: 'browser', content: { homeUrl: URL } } as BrowserNode;
  const facts = (more: Partial<FrameFacts> = {}): FrameFacts => ({ id: 'frame-a', currentUrl: URL, health: 'live', title: '', ...more });
  const entries = [{
    folder: '/w/web',
    ownership: 'studio-started' as const,
    ports: [{ port: 4300, measured: 'dead' as const, everLive: true, preview: { kind: 'port' as const, port: 4300 } }],
  }];

  it('judges the address the Frame is heading to, not the page it still holds', () => {
    const reading = frameServerReading(entries, node, facts({ targetUrl: 'http://localhost:9999/' }));
    expect(reading.url).toBe('http://localhost:9999/');
    expect(reading.endpoint).toBeUndefined();
    expect(reading.facts.cover).toBeUndefined();
  });

  it('answers with the book entry behind the address, so a stop is read for this Frame’s own server', () => {
    const reading = frameServerReading(entries, node, facts());
    expect(reading.endpoint).toEqual({ folder: '/w/web', port: 4300 });
    expect(reading.facts).toMatchObject({ cover: 'dead', serverLive: false, health: 'live' });
  });
});
