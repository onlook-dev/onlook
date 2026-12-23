import { describe, expect, it } from 'bun:test';
import type { BrowserNode, FrameFacts, FrameHealth, FrameServerCover, FrameShownUnderQuote } from '@studio/events';
import { SERVER_STOPPED } from '../server/user-stop.js';
import { agentFrameHealth, frameServerReading, frameServerStopped, noPageReason, type FrameWithoutPage } from './no-page.js';

const URL = 'http://localhost:4300/';

const page = (shown: FrameShownUnderQuote, userStopped = false): FrameWithoutPage => ({ shown, url: URL, userStopped });

const cover = (cover: FrameServerCover): FrameShownUnderQuote => ({ kind: 'cover', cover });

const reason = (shown: FrameShownUnderQuote, userStopped = false): string =>
  noPageReason('frame-a', page(shown, userStopped), true) ?? '';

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

describe('why a Frame has no page for a script, a read or a screenshot', () => {
  it('names the frame and the address it is heading to, so the telemetry and the code mapper still classify it', () => {
    expect(reason(cover('dead'))).toContain('frame frame-a has no live page at http://localhost:4300/.');
  });

  it('names the person’s Stop, in the words every other tool uses (ONL-3763)', () => {
    expect(reason(cover('dead'), true)).toContain(SERVER_STOPPED);
    expect(reason(cover('dead'), true)).not.toContain('Start it to bring the page back');
    expect(frameServerStopped(page(cover('dead'), true))).toBe(true);
  });

  it('names a server that has not started as the person’s Stop too, once they pressed it', () => {
    expect(reason(cover('non-started'), true)).toContain(SERVER_STOPPED);
  });

  it('never blames the person for a server they did not stop', () => {
    for (const shown of [cover('dead'), cover('non-started')]) {
      expect(reason(shown)).not.toContain(SERVER_STOPPED);
      expect(frameServerStopped(page(shown))).toBe(false);
    }
  });

  it('keeps a stop off a cover the person cannot press Start on', () => {
    for (const held of ['occupied', 'container', 'users-own'] as const) {
      expect(frameServerStopped(page(cover(held), true))).toBe(false);
      expect(reason(cover(held), true)).not.toContain(SERVER_STOPPED);
    }
  });

  it.each([
    [cover('non-started'), 'its dev server is not running'],
    [cover('occupied'), 'another app holds this port'],
    [cover('container'), 'a container holds this port'],
    [cover('users-own'), 'their own server on this port is down'],
    [{ kind: 'starting' } as const, 'The app is starting'],
    [{ kind: 'crashed' } as const, 'this page crashed'],
    [{ kind: 'unreachable' } as const, 'not answering'],
    [{ kind: 'loading' } as const, 'has not painted yet'],
  ] as [FrameShownUnderQuote, string][])('names %o', (shown, words) => {
    expect(reason(shown)).toContain(words);
  });

  it('leaves the caller’s own refusal for a Frame showing its page', () => {
    expect(noPageReason('frame-a', page({ kind: 'page' }), true)).toBeUndefined();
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
