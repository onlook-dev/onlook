import { expect, it, spyOn } from 'bun:test';
import type { NativeImage, WebContents } from 'electron';
import { PageShots, pageShot } from '../images/page-shot.js';

/** Microtasks only: a mocked `setTimeout` is how a deadline is reached here, so a tick helper must not need one. */
const settled = async (): Promise<void> => {
  for (let step = 0; step < 32; step += 1) await Promise.resolve();
};

const SHOT = 'data:image/png;base64,shot';

function inked(dataUrl = SHOT): NativeImage {
  const bytes = Buffer.alloc(4096, 0x7f);
  bytes.writeUInt32LE(0xff00ff00, 2048);
  return {
    isEmpty: () => false,
    toBitmap: () => bytes,
    getSize: () => ({ width: 1600, height: 1000 }),
    crop: () => ({ resize: () => ({ toDataURL: () => dataUrl }) }),
  } as unknown as NativeImage;
}

function flat(): NativeImage {
  return { ...inked(), toBitmap: () => Buffer.alloc(4096, 0x7f) } as unknown as NativeImage;
}

let ids = 0;

function fixture() {
  const id = `preview-${++ids}`;
  let url = 'http://localhost:3000/';
  let captures = 0;
  let painted = true;
  let capture: () => Promise<NativeImage> = async () => inked();
  const page = {
    isDestroyed: () => false,
    getURL: () => url,
    // `answer` stands for the picture, so it is asked only for a whole frame; the one-pixel call before each just wakes the surface.
    capturePage: (rect?: unknown) => {
      if (rect !== undefined) return Promise.resolve(inked());
      captures += 1;
      return capture();
    },
    executeJavaScriptInIsolatedWorld: async () => painted,
  } as unknown as WebContents;
  let composited: WebContents | undefined = page;
  const shots = new PageShots(id, () => composited);
  return {
    id,
    shots,
    page,
    get captures() { return captures; },
    get stored() { return pageShot(id); },
    answer: (next: () => Promise<NativeImage>) => { capture = next; },
    paints: (value: boolean) => { painted = value; },
    navigateTo: (next: string) => { url = next; },
    hide: () => { composited = undefined; },
    dispose: () => { composited = undefined; },
  };
}

it('stores a picture of the address the page settled on while it was composited', async () => {
  const shot = fixture();
  shot.shots.take();
  await settled();
  expect(shot.stored).toEqual({ url: 'http://localhost:3000/', picture: SHOT });
});

it('stores nothing for a capture that answers one flat colour', async () => {
  const shot = fixture();
  shot.answer(async () => flat());
  shot.shots.take();
  await settled();
  expect(shot.captures).toBe(1);
  expect(shot.stored).toBeUndefined();
});

it('keeps trying on its own while the page has nothing in it yet, and stores the first picture with ink', async () => {
  const shot = fixture();
  shot.answer(async () => flat());
  shot.shots.take();
  await settled();
  expect(shot.stored).toBeUndefined();
  shot.answer(async () => inked());
  await Bun.sleep(400);
  await settled();
  expect(shot.captures).toBeGreaterThan(1);
  expect(shot.stored).toEqual({ url: 'http://localhost:3000/', picture: SHOT });
});

it('gives up after a bounded number of tries rather than retrying for the life of the page', async () => {
  const shot = fixture();
  shot.answer(async () => flat());
  shot.shots.take();
  await Bun.sleep(1200);
  await settled();
  expect(shot.stored).toBeUndefined();
  expect(shot.captures).toBe(4);
});

it('stores nothing for a capture that resolves after the page navigated away', async () => {
  const shot = fixture();
  let answer: (image: NativeImage) => void = () => {};
  shot.answer(() => new Promise(resolve => { answer = resolve; }));
  shot.shots.take();
  await settled();
  shot.navigateTo('http://localhost:3000/elsewhere');
  answer(inked());
  await settled();
  expect(shot.stored).toBeUndefined();
});

it('stores nothing and throws nothing for a capture that resolves after the surface went away', async () => {
  const shot = fixture();
  let answer: (image: NativeImage) => void = () => {};
  shot.answer(() => new Promise(resolve => { answer = resolve; }));
  shot.shots.take();
  await settled();
  shot.dispose();
  answer(inked());
  await settled();
  expect(shot.stored).toBeUndefined();
});

it('stores nothing for a capture that resolves after a newer run started', async () => {
  const shot = fixture();
  let answerOld: (image: NativeImage) => void = () => {};
  shot.answer(() => new Promise(resolve => { answerOld = resolve; }));
  shot.shots.take();
  await settled();
  shot.shots.forget();
  shot.answer(async () => inked('data:image/png;base64,newer'));
  shot.shots.take();
  await settled();
  answerOld(inked('data:image/png;base64,older'));
  await settled();
  expect(shot.stored).toEqual({ url: 'http://localhost:3000/', picture: 'data:image/png;base64,newer' });
});

it('abandons a capture that never resolves at its deadline and can take another after it', async () => {
  const shot = fixture();
  const expiries: (() => void)[] = [];
  const timer = spyOn(globalThis, 'setTimeout').mockImplementation(((expire: () => void) => {
    expiries.push(expire);
    return 7;
  }) as unknown as typeof setTimeout);
  try {
    shot.answer(() => new Promise<NativeImage>(() => {}));
    shot.shots.take();
    await settled();
    expect(shot.captures).toBe(1);
    expiries.at(-1)?.();
    await settled();
    expect(shot.stored).toBeUndefined();
  } finally {
    timer.mockRestore();
  }
  shot.answer(async () => inked());
  shot.shots.take();
  await settled();
  expect(shot.captures).toBe(2);
  expect(shot.stored).toEqual({ url: 'http://localhost:3000/', picture: SHOT });
});

it('takes no second capture for a settle arriving while a run is in flight', async () => {
  const shot = fixture();
  let answer: (image: NativeImage) => void = () => {};
  shot.answer(() => new Promise(resolve => { answer = resolve; }));
  shot.shots.take();
  await settled();
  shot.shots.take();
  await settled();
  expect(shot.captures).toBe(1);
  answer(inked());
  await settled();
  expect(shot.captures).toBe(1);
});

it('drops the stored picture when the page navigates', async () => {
  const shot = fixture();
  shot.shots.take();
  await settled();
  expect(shot.stored).not.toBeUndefined();
  shot.shots.forget();
  expect(shot.stored).toBeUndefined();
});

it('takes no capture while the page is not composited', async () => {
  const shot = fixture();
  shot.hide();
  shot.shots.take();
  shot.shots.takeIfNone();
  await settled();
  expect(shot.captures).toBe(0);
  expect(shot.stored).toBeUndefined();
});

it('takes a picture for a shown page only while none is held for its address', async () => {
  const shot = fixture();
  shot.shots.takeIfNone();
  await settled();
  expect(shot.captures).toBe(1);
  shot.shots.takeIfNone();
  await settled();
  expect(shot.captures).toBe(1);
  shot.navigateTo('http://localhost:3000/elsewhere');
  shot.shots.takeIfNone();
  await settled();
  expect(shot.captures).toBe(2);
  expect(shot.stored).toEqual({ url: 'http://localhost:3000/elsewhere', picture: SHOT });
});
