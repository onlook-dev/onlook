import { describe, expect, it } from 'bun:test';
import { frameServerFacts, shownOverSample, shownOverFrame, type FrameShownFacts, type PortMatch } from './frame-shown.js';
import { originForPort, type ServerEntryState } from './server.js';

const healthy: FrameShownFacts = { health: 'live', cover: undefined, serverLive: true, serverStarting: false, loadFailed: false, crashed: false, quote: undefined, turnRunning: false };
const quoted: FrameShownFacts = { ...healthy, quote: 'A bakery site' };

describe('what Studio shows in a frame (ONL-2960)', () => {
  it.each([
    ['the page', healthy, { kind: 'page' }],
    ['the loading label before the first paint', { ...healthy, health: 'loading' }, { kind: 'loading' }],
    ['the server cover by its kind', { ...healthy, cover: 'occupied' }, { kind: 'cover', cover: 'occupied' }],
    ['the app starting while a server Studio can start is starting', { ...healthy, cover: 'dead', serverStarting: true }, { kind: 'starting' }],
    ['the server cover of one Studio cannot start, starting or not', { ...healthy, cover: 'users-own', serverStarting: true }, { kind: 'cover', cover: 'users-own' }],
    ['a named load failure when the server answered', { ...healthy, health: 'unreachable', loadFailed: true }, { kind: 'load-failed' }],
    ['the recovery card when the server is not answering either', { ...healthy, health: 'unreachable', loadFailed: true, serverLive: false }, { kind: 'unreachable' }],
    ['the recovery card when nothing named the failure', { ...healthy, health: 'unreachable' }, { kind: 'unreachable' }],
    ['the crash when the page’s own process is gone', { ...healthy, health: 'unreachable', crashed: true }, { kind: 'crashed' }],
    ['the crash whether or not the server answered', { ...healthy, health: 'unreachable', crashed: true, serverLive: false }, { kind: 'crashed' }],
    ['the server cover ahead of a crash behind it', { ...healthy, health: 'unreachable', crashed: true, cover: 'dead' }, { kind: 'cover', cover: 'dead' }],
  ] as const)('shows %s', (_case, facts, shown) => {
    expect(shownOverFrame(facts)).toEqual(shown);
  });

  it('shows the quote over a healthy or loading frame whether or not its turn runs', () => {
    for (const turnRunning of [true, false]) {
      expect(shownOverFrame({ ...quoted, turnRunning })).toEqual({ kind: 'quote', quote: 'A bakery site' });
      expect(shownOverFrame({ ...quoted, health: 'loading', turnRunning })).toEqual({ kind: 'quote', quote: 'A bakery site' });
    }
  });

  it('keeps the quote over a frame whose server is starting once its turn ends, since nothing is broken yet', () => {
    expect(shownOverFrame({ ...quoted, cover: 'non-started', serverStarting: true })).toEqual({ kind: 'quote', quote: 'A bakery site' });
  });

  it.each([
    ['a server that never started', { cover: 'non-started' }],
    ['a stopped server Studio can restart', { cover: 'dead' }],
    ['a port a stranger holds', { cover: 'occupied' }],
    ['the user’s own server', { cover: 'users-own' }],
    ['a page that is not answering', { health: 'unreachable' }],
    ['a page that failed to load', { health: 'unreachable', loadFailed: true }],
    ['a page whose process crashed', { health: 'unreachable', crashed: true }],
  ] as const)('puts the quote over %s while its turn runs, and yields to it after', (_case, broken) => {
    expect(shownOverFrame({ ...quoted, ...broken, turnRunning: true }).kind).toBe('quote');
    expect(shownOverFrame({ ...quoted, ...broken, turnRunning: false }).kind).not.toBe('quote');
  });
});

describe('a frame’s server facts (ONL-2960)', () => {
  const entry = (measured: 'live' | 'dead'): ServerEntryState => ({
    entryId: 'web',
    folderName: 'shop',
    ownership: 'agent-started',
    status: 'running',
    ports: [{ port: 3000, origin: originForPort(3000), preview: { kind: 'port', port: 3000 }, measured, everLive: true }],
    everMeasuredLive: true,
  });

  const matched = (measured: 'live' | 'dead'): PortMatch<ServerEntryState> => {
    const state = entry(measured);
    return { entry: state, port: state.ports[0]! };
  };

  it('reads the server at the address the frame points to, and answers with the entry it read', () => {
    const frame = { pointedUrl: 'http://localhost:3000/', pendingHome: false };
    expect(frameServerFacts([entry('dead')], frame)).toEqual({ cover: 'dead', serverLive: false, serverStarting: false, match: matched('dead') });
    expect(frameServerFacts([entry('live')], frame)).toEqual({ cover: undefined, serverLive: true, serverStarting: false, match: matched('live') });
  });

  it.each([
    ['an encoded multiline query', 'http://localhost:3000/search?q=first%0Asecond'],
    ['a query longer than the Preview URL limit', `http://localhost:3000/search?q=${'query'.repeat(2048)}`],
  ])('keeps port-only server association for %s', (_case, pointedUrl) => {
    const frame = { pointedUrl, pendingHome: false };
    expect(frameServerFacts([entry('dead')], frame)).toEqual({ cover: 'dead', serverLive: false, serverStarting: false, match: matched('dead') });
    expect(frameServerFacts([entry('live')], frame)).toEqual({ cover: undefined, serverLive: true, serverStarting: false, match: matched('live') });
  });

  it('does not associate a file URL with a port-only server', () => {
    const server = { ...entry('live'), ports: [{ port: 80, origin: originForPort(80), preview: { kind: 'port', port: 80 }, measured: 'live', everLive: true } as const] };
    expect(frameServerFacts([server], { pointedUrl: 'file://localhost/etc/passwd', pendingHome: false })).toEqual({ cover: undefined, serverLive: false, serverStarting: false });
  });

  it('covers a frame waiting on its home as a server not yet started, even with a live server at its address', () => {
    expect(frameServerFacts([entry('live')], { pointedUrl: 'http://localhost:3000/', pendingHome: true }).cover).toBe('non-started');
  });

  it('reads a server whose entry is starting as starting', () => {
    expect(frameServerFacts([{ ...entry('dead'), status: 'starting' }], { pointedUrl: 'http://localhost:3000/', pendingHome: false }).serverStarting).toBe(true);
  });
});

describe('the quote against a Sample’s read (ONL-2960)', () => {
  const quoted = { quote: 'A pricing card for my plans', turnRunning: false } as const;

  it('shows the Sample when it has no quote, whatever its read', () => {
    for (const state of ['reading', 'missing', 'resolved'] as const) {
      expect(shownOverSample({ quote: undefined, turnRunning: true, state })).toEqual({ kind: 'sample' });
    }
  });

  it('outranks a read in flight and a missing Sample while its turn runs', () => {
    for (const state of ['reading', 'missing', 'resolved'] as const) {
      expect(shownOverSample({ ...quoted, turnRunning: true, state })).toEqual({ kind: 'quote', quote: quoted.quote });
    }
  });

  it('yields to a missing Sample once the turn ends, and stays over one still reading or resolved', () => {
    expect(shownOverSample({ ...quoted, state: 'missing' })).toEqual({ kind: 'sample' });
    expect(shownOverSample({ ...quoted, state: 'reading' })).toEqual({ kind: 'quote', quote: quoted.quote });
    expect(shownOverSample({ ...quoted, state: 'resolved' })).toEqual({ kind: 'quote', quote: quoted.quote });
  });
});
