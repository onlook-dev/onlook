import { describe, expect, it } from 'bun:test';
import type { EvaluateResult } from '@studio/events';
import type { GuestImageResult, ThumbnailGuestDeps } from './cdp.js';
import { captureFrame, captureFrameForThumbnail, evaluateInFrame, readFrame, type OffPage } from './gate.js';
import type { FrameMirrorReader } from './mirror.js';

it('admits only its own Sample URL and forwards the document-owned identity to both guest tools', async () => {
  const sampleId = 'artifact-a';
  const mirror = mirrorWith('studio-artifact://artifact-a/pages/index.html', 19);
  let evaluated: unknown;
  let captured: unknown;
  expect(await evaluateInFrame({ mirror, docId: 'doc', frameId: 'art', sampleId, script: '1', run: async (deps) => { evaluated = deps; return { ok: true, value: '1' }; } })).toMatchObject({ ok: true });
  expect(await captureFrame({ mirror, docId: 'doc', frameId: 'art', sampleId, run: async (deps) => { captured = deps; return { ok: true, pngBase64: '' }; } })).toMatchObject({ ok: true });
  expect(evaluated).toMatchObject({ sampleId, webContentsId: 19 });
  expect(captured).toMatchObject({ sampleId, webContentsId: 19 });
  for (const identity of [undefined, 'artifact-b']) {
    expect(await evaluateInFrame({ mirror, docId: 'doc', frameId: 'art', script: '1', ...(identity === undefined ? {} : { sampleId: identity }) })).toMatchObject({ ok: false });
  }
});

const mirrorWith = (currentUrl: string, webContentsId?: number): FrameMirrorReader => ({
  read: (_docId, ids) =>
    ids.map((id) => ({
      id,
      currentUrl,
      health: 'live' as const,
      title: '',
      ...(webContentsId !== undefined ? { webContentsId } : {}),
      console: [],
      errorCount: 0,
    })),
  peek: (_docId, id) => ({
    id,
    currentUrl,
    health: 'live' as const,
    title: '',
    ...(webContentsId !== undefined ? { webContentsId } : {}),
  }),
});

const emptyMirror: FrameMirrorReader = { read: () => [], peek: () => undefined };

it('admits setup scripts through the script gate and forwards setup and cancellation together', async () => {
  const turn = new AbortController();
  let calls = 0;
  const runCapture = async (request: { setupScript?: string; signal?: AbortSignal }) => {
    calls += 1;
    expect(request.setupScript).toBe('scrollTo(0, 800)');
    expect(request.signal).toBe(turn.signal);
    return { ok: true as const, pngBase64: 'QUJD' };
  };
  for (const currentUrl of ['file:///page.html', 'studio-artifact://another/page.html']) {
    const result = await captureFrame({ mirror: mirrorWith(currentUrl, 7), docId: 'doc', frameId: 'frame', setupScript: 'scrollTo(0, 800)', run: runCapture });
    expect(result.ok).toBe(false);
  }
  expect(calls).toBe(0);
  const result = await captureFrame({ mirror: mirrorWith('http://localhost:3000', 7), docId: 'doc', frameId: 'frame', setupScript: 'scrollTo(0, 800)', signal: turn.signal, run: runCapture });
  expect(result.ok).toBe(true);
  expect(calls).toBe(1);
});

const noRead = (mirror: FrameMirrorReader): FrameMirrorReader => ({
  peek: mirror.peek,
  read: () => {
    throw new Error('the thumbnail path peeks; a read drains the console lines the agent was promised');
  },
});

const capture = async (
  mirror: FrameMirrorReader,
  offPage?: OffPage,
): Promise<{ ok: boolean; reason?: string; ran: boolean; sawWebContentsId?: number }> => {
  let ran = false;
  let sawWebContentsId: number | undefined;
  const result = await captureFrame({
    mirror,
    docId: 'doc-1',
    frameId: 'frame-a',
    ...(offPage === undefined ? {} : { offPage }),
    run: async (deps) => {
      ran = true;
      sawWebContentsId = deps.webContentsId;
      return { ok: true as const, pngBase64: 'iVBORw0KGgo=' };
    },
  });
  return { ok: result.ok, ...(result.ok ? {} : { reason: result.reason }), ran, sawWebContentsId };
};

const run = async (
  mirror: FrameMirrorReader,
  offPage?: OffPage,
): Promise<{ result: EvaluateResult; ran: boolean; sawWebContentsId?: number }> => {
  let ran = false;
  let sawWebContentsId: number | undefined;
  const result = await evaluateInFrame({
    mirror,
    docId: 'doc-1',
    frameId: 'frame-a',
    script: 'document.title',
    ...(offPage === undefined ? {} : { offPage }),
    run: async (deps) => {
      ran = true;
      sawWebContentsId = deps.webContentsId;
      return { ok: true as const, value: '"t"' };
    },
  });
  return { result, ran, sawWebContentsId };
};

describe('the origin gate', () => {
  it('runs a script in a frame sitting on a local address', async () => {
    const { result, ran } = await run(mirrorWith('http://localhost:3000/products', 7));
    expect(ran).toBe(true);
    expect(result).toEqual({ ok: true, value: '"t"' });
  });

  it('runs for the loopback and IPv6 spellings too', async () => {
    expect((await run(mirrorWith('http://127.0.0.1:5173/', 7))).ran).toBe(true);
    expect((await run(mirrorWith('http://[::1]:5173/', 7))).ran).toBe(true);
  });

  it('runs a script on another site a frame shows too', async () => {
    const { result, ran } = await run(mirrorWith('https://mobbin.com/discover', 7));
    expect(ran).toBe(true);
    expect(result).toEqual({ ok: true, value: '"t"' });
  });

  it('refuses an unparseable address rather than allowing it', async () => {
    const { result, ran } = await run(mirrorWith('not a url at all', 7));
    expect(ran).toBe(false);
    expect(result.ok).toBe(false);
  });

  it('refuses a non-http scheme on a local-looking host', async () => {
    const { result, ran } = await run(mirrorWith('file://localhost/etc/passwd', 7));
    expect(ran).toBe(false);
    expect(result.ok).toBe(false);
  });

  it('refuses a frame the mirror knows nothing about', async () => {
    const { result, ran } = await run(emptyMirror);
    expect(ran).toBe(false);
    expect(result.ok).toBe(false);
  });

});

describe('a frame whose page the canvas is not showing', () => {
  const elsewhere: OffPage = { name: 'Settings' };

  it('explains why live reads cannot use the fresh screenshot instance', async () => {
    const result = await readFrame({ mirror: emptyMirror, docId: 'doc', frameId: 'frame-a', offPage: elsewhere, run: async () => { throw new Error('must not read'); } });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected a refusal');
    expect(result.reason).toContain('Live reads, evaluation and setup scripts are unavailable off-page');
    expect(result.reason).toContain('capture_frame without setup_script');
  });

  it('refuses a capture by naming the page, not by doubting the frame exists', async () => {
    const { ok, ran, reason } = await capture(mirrorWith('http://localhost:3000/', 7), elsewhere);
    expect(ran).toBe(false);
    expect(ok).toBe(false);
    expect(reason).toContain('Settings');
    expect(reason).not.toContain('may not exist');
  });

  it('refuses a script the same way', async () => {
    const { result, ran } = await run(mirrorWith('http://localhost:3000/', 7), elsewhere);
    expect(ran).toBe(false);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toContain('Settings');
      expect(result.reason).not.toContain('may not exist');
    }
  });

  it('refuses a frame the mirror has lost track of by naming its page too', async () => {
    const { result } = await run(emptyMirror, elsewhere);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain('Settings');
  });

  it('leaves a frame on the page the canvas IS showing running', async () => {
    const { result, ran } = await run(mirrorWith('http://localhost:3000/', 7));
    expect(ran).toBe(true);
    expect(result.ok).toBe(true);
  });
});

describe('what the gate hands the runner', () => {
  it('passes the MIRRORED webContents id, so the script lands in that frame', async () => {
    const { sawWebContentsId } = await run(mirrorWith('http://localhost:3000/', 42));
    expect(sawWebContentsId).toBe(42);
  });
});

describe('a capture, which any page a Frame shows admits (ONL-2658)', () => {
  it('photographs a local page, handing the mirrored id to the capture', async () => {
    const { ok, ran, sawWebContentsId } = await capture(mirrorWith('http://localhost:3000/products', 7));
    expect(ok).toBe(true);
    expect(ran).toBe(true);
    expect(sawWebContentsId).toBe(7);
  });

  it.each([
    ['a public site', 'https://example.com/pricing'],
    ['a LAN address', 'http://192.168.1.20:3000/'],
    ['a tailnet address', 'http://100.101.102.103:5173/'],
  ])('photographs %s', async (_, url) => {
    const shot = await capture(mirrorWith(url, 7));
    expect(shot.ran).toBe(true);
    expect(shot.ok).toBe(true);
  });

  it('refuses an unknown frame WITHOUT capturing', async () => {
    const unknown = await capture(emptyMirror);
    expect(unknown.ran).toBe(false);
    expect(unknown.ok).toBe(false);
  });
});

describe('a frame whose page the renderer has not reported yet (ONL-3503)', () => {
  const settled = (mirror: FrameMirrorReader): { settle: () => Promise<undefined | ReturnType<FrameMirrorReader['peek']>>; calls: () => number } => {
    let calls = 0;
    return {
      settle: () => {
        calls += 1;
        return Promise.resolve(mirror.peek('doc-1', 'frame-a'));
      },
      calls: () => calls,
    };
  };

  it('captures the page the wait answers with, instead of peeking itself', async () => {
    const waiting = settled(mirrorWith('http://localhost:3000/', 7));
    let sawWebContentsId: number | undefined;
    const result = await captureFrame({
      mirror: emptyMirror,
      docId: 'doc-1',
      frameId: 'frame-a',
      settle: waiting.settle,
      run: async (deps) => {
        sawWebContentsId = deps.webContentsId;
        return { ok: true as const, pngBase64: 'iVBORw0KGgo=' };
      },
    });
    expect(result.ok).toBe(true);
    expect(sawWebContentsId).toBe(7);
    expect(waiting.calls()).toBe(1);
  });

  it('runs a script in it, and refuses with the reason it always had when the wait answers nothing', async () => {
    const found = settled(mirrorWith('http://localhost:3000/', 7));
    expect(await evaluateInFrame({ mirror: emptyMirror, docId: 'doc-1', frameId: 'frame-a', script: '1', settle: found.settle, run: async () => ({ ok: true, value: '"t"' }) })).toEqual({ ok: true, value: '"t"' });

    const never = settled(emptyMirror);
    const refused = await evaluateInFrame({ mirror: emptyMirror, docId: 'doc-1', frameId: 'frame-a', script: '1', settle: never.settle, run: async () => { throw new Error('must not run'); } });
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.reason).toContain('has no live page');
    expect(never.calls()).toBe(1);
  });

  it('never waits for a frame whose page the canvas is not showing', async () => {
    const waiting = settled(mirrorWith('http://localhost:3000/', 7));
    const result = await captureFrame({
      mirror: emptyMirror,
      docId: 'doc-1',
      frameId: 'frame-a',
      offPage: { name: 'Settings' },
      settle: waiting.settle,
      run: async () => { throw new Error('must not capture'); },
    });
    expect(result.ok).toBe(false);
    expect(waiting.calls()).toBe(0);
  });
});

describe('the thumbnail capture, which the gate does not judge', () => {
  const photograph = async (
    mirror: FrameMirrorReader,
  ): Promise<{ ok: boolean; ran: boolean; saw?: ThumbnailGuestDeps }> => {
    let ran = false;
    let saw: ThumbnailGuestDeps | undefined;
    const result = await captureFrameForThumbnail({
      mirror,
      docId: 'doc-1',
      frameId: 'frame-a',
      deadlineMs: 750,
      run: async (deps) => {
        ran = true;
        saw = deps;
        return { ok: true, image: {} } as unknown as GuestImageResult;
      },
    });
    return { ok: result.ok, ran, saw };
  };

  it('photographs a frame on a remote address, forwarding the mirrored id and the deadline', async () => {
    const { ok, ran, saw } = await photograph(noRead(mirrorWith('https://accounts.google.com/signin', 7)));
    expect(ok).toBe(true);
    expect(ran).toBe(true);
    expect(saw?.webContentsId).toBe(7);
    expect(saw?.deadlineMs).toBe(750);
  });

  it('photographs a local page too', async () => {
    expect((await photograph(noRead(mirrorWith('http://localhost:3000/products', 7)))).ok).toBe(true);
  });

  it('refuses a frame the mirror knows nothing about, without capturing', async () => {
    const { ok, ran } = await photograph(noRead(emptyMirror));
    expect(ran).toBe(false);
    expect(ok).toBe(false);
  });
});
