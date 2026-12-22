import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import type { Browser, Page } from 'playwright';

export interface Sample {
  readonly gallery: string;
  readonly id: string;
}

export interface Box {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface Size {
  readonly width: number;
  readonly height: number;
}

export type Difference =
  | { readonly kind: 'pixels'; readonly pixels: number; readonly box: Box; readonly size: Size }
  | { readonly kind: 'resized'; readonly before: Size; readonly after: Size };

export interface Trial {
  readonly property: string;
  readonly value: string;
}

export type Shots = Map<string, Buffer>;

export interface Capture {
  readonly gallery: string;
  readonly before: Shots;
  readonly after: Shots;
  /** Differed between two captures of one state, or did not return to its first look once the value was put back. */
  readonly unsteady: readonly string[];
  /** Drew nothing inside its own box, as a sample that only opens a menu does. */
  readonly empty: readonly string[];
  /** The text each sample shows, by sample id. */
  readonly words: ReadonlyMap<string, string>;
}

export const REPO_ROOT = resolve(import.meta.dirname, '..');
const FRAME = { viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2 } as const;
const FROZEN_AT = new Date('2026-01-15T10:00:00Z');
const SETTLE_ROUNDS = 2;
const SETTLE_STEPS = 4;
const SETTLE_STEP_MS = 500;
const PAGE_LOAD_MS = 800;
/** A lab that has just started bundles its dependencies during the first load. */
const FIRST_LOAD_MS = 90_000;
/** The tour's moving picture of the app, which never lands on the same frame twice. */
const HIDE_TOUR_SCENE = '[data-showroom-sample] :is(.ts, .login-tour-shot > div) { opacity: 0 !important; }';
const SLOWDOWN_MS_PER_SAMPLE = 1.1;

async function freePort(): Promise<number> {
  return new Promise((done, fail) => {
    const server = createServer();
    server.once('error', fail);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() => (address !== null && typeof address === 'object' ? done(address.port) : fail(new Error('no port'))));
    });
  });
}

export async function startLab(): Promise<{ url: string; stop: () => void }> {
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const child = spawn('bunx', ['vite', '--config', 'vite.lab.config.ts', '--port', String(port), '--strictPort', '--host', '127.0.0.1'], {
    cwd: join(REPO_ROOT, 'apps/studio'),
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let errors = '';
  child.stderr.on('data', (chunk: Buffer) => { errors += chunk.toString(); });
  const stop = (): void => { child.kill(); };
  process.once('exit', stop);
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`the design lab stopped before it was ready.\n${errors.trim()}`);
    const answered = await fetch(url).then((response) => response.ok, () => false);
    if (answered) return { url, stop };
    await new Promise((wait) => setTimeout(wait, 150));
  }
  stop();
  throw new Error('the design lab did not answer within 60 seconds. Start it with `bun run dev:lab` and pass its address as --url.');
}

/** The clock is stopped before the page loads, so a sample that runs on timers draws the same thing on every visit. */
async function visit<T>(browser: Browser, base: string, gallery: string, address: string, work: (page: Page) => Promise<T>): Promise<T> {
  const context = await browser.newContext(FRAME);
  try {
    await context.clock.install({ time: FROZEN_AT });
    await context.clock.pauseAt(new Date(FROZEN_AT.getTime() + 1_000));
    const page = await context.newPage();
    await page.goto(`${base}/?impact=${encodeURIComponent(address)}#showroom:${address}`, { timeout: FIRST_LOAD_MS });
    await page.addStyleTag({ content: HIDE_TOUR_SCENE });
    await page.waitForSelector(`[data-testid="showroom-${gallery}"]`, { timeout: FIRST_LOAD_MS });
    return await work(page);
  } finally {
    await context.close();
  }
}

/** Loading runs on real time and timers on the stopped clock, so each round lets loading finish before the clock moves. */
async function settle(page: Page): Promise<void> {
  for (let round = 0; round < SETTLE_ROUNDS; round += 1) {
    await page.evaluate(async () => {
      await document.fonts.ready;
      await Promise.all([...document.images].map((image) => image.decode().catch(() => undefined)));
    });
    for (let step = 0; step < SETTLE_STEPS; step += 1) await page.clock.fastForward(SETTLE_STEP_MS);
  }
  // A page's first whole-document capture shifts its layout by a pixel; this spends it before any sample is measured.
  await page.screenshot({ fullPage: true, clip: { x: 0, y: 0, width: 1, height: 1 } });
}

/** The showroom's galleries, and what its root element gives `property`: '' when nothing defines it. */
export async function survey(browser: Browser, base: string, property: string): Promise<{ galleries: string[]; value: string }> {
  const context = await browser.newContext(FRAME);
  try {
    const page = await context.newPage();
    await page.goto(`${base}/#showroom`, { timeout: FIRST_LOAD_MS });
    await page.waitForSelector('[data-testid="showroom"]', { timeout: FIRST_LOAD_MS });
    return await page.evaluate((name) => ({
      value: name === '' ? '' : getComputedStyle(document.documentElement).getPropertyValue(name).trim(),
      galleries: [...document.querySelectorAll('[data-testid^="showroom-tile-"]')].map((tile) =>
        (tile.getAttribute('data-testid') ?? '').slice('showroom-tile-'.length),
      ),
    }), property);
  } finally {
    await context.close();
  }
}

async function shoot(page: Page, only?: readonly string[]): Promise<{ shots: Shots; empty: string[] }> {
  const boxes = await page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>('[data-showroom-sample]')].map((sample, _, { length }) => {
      // A dialog or menu can open outside its sample's box. Beside other samples, that room is theirs.
      const opened = length === 1 ? sample.querySelectorAll(':modal, :popover-open') : [];
      const rects = [sample, ...opened].map((each) => each.getBoundingClientRect()).filter((rect, index) => index === 0 || rect.width > 0);
      const x = Math.floor(Math.min(...rects.map((rect) => rect.left)) + window.scrollX);
      const y = Math.floor(Math.min(...rects.map((rect) => rect.top)) + window.scrollY);
      const right = Math.ceil(Math.max(...rects.map((rect) => rect.right)) + window.scrollX);
      const bottom = Math.ceil(Math.max(...rects.map((rect) => rect.bottom)) + window.scrollY);
      return { id: sample.dataset['showroomSample'] ?? '', x, y, width: right - x, height: bottom - y };
    }),
  );
  const shots: Shots = new Map();
  const empty: string[] = [];
  for (const { id, ...clip } of boxes) {
    if (only !== undefined && !only.includes(id)) continue;
    if (clip.width < 1 || clip.height < 1) {
      empty.push(id);
      continue;
    }
    shots.set(id, await page.screenshot({ fullPage: true, clip, animations: 'disabled', caret: 'hide' }));
  }
  return { shots, empty };
}

async function read(page: Page): Promise<Map<string, string>> {
  return new Map(await page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>('[data-showroom-sample]')].map((sample) => [sample.dataset['showroomSample'] ?? '', sample.innerText.replace(/\s+/g, ' ').trim()] as const),
  ));
}

export const differing = (before: Shots, after: Shots): string[] =>
  [...after.keys()].filter((id) => {
    const earlier = before.get(id);
    return earlier !== undefined && !earlier.equals(after.get(id) as Buffer);
  });

const either = (one: readonly string[], two: readonly string[]): string[] => [...new Set([...one, ...two])];

async function capturePage(page: Page, gallery: string, trial: Trial | undefined, saved: Shots | undefined): Promise<Capture> {
  await settle(page);
  const words = await read(page);
  const first = await shoot(page);
  if (trial === undefined) {
    const before: Shots = new Map([...first.shots.keys()].flatMap((id) => { const kept = saved?.get(id); return kept === undefined ? [] : [[id, kept] as const]; }));
    const again = await shoot(page, differing(before, first.shots));
    return { gallery, before, after: first.shots, unsteady: differing(first.shots, again.shots), empty: first.empty, words };
  }
  await page.evaluate(([name, value]) => document.documentElement.style.setProperty(name as string, value as string), [trial.property, trial.value]);
  const after = await shoot(page);
  const moved = differing(first.shots, after.shots);
  const held = await shoot(page, moved);
  await page.evaluate((name) => document.documentElement.style.removeProperty(name), trial.property);
  const back = await shoot(page, moved);
  return { gallery, before: first.shots, after: after.shots, unsteady: either(differing(after.shots, held.shots), differing(first.shots, back.shots)), empty: first.empty, words };
}

/** What a gallery's page leaves out: stories that draw, or open, only at an address of their own. */
const aloneOn = (page: Page, gallery: string): Promise<string[]> =>
  page.evaluate((id) => [...document.querySelectorAll<HTMLElement>('[data-showroom-alone]')].map((story) => {
    const category = story.closest('[id^="category-"]')?.id.slice('category-'.length) ?? '';
    return `${id}/${category}/${story.dataset['showroomAlone'] ?? ''}`;
  }), gallery);

/** Alone stories no capture holds, so an address the showroom could not open is an error and not a gap. */
export function notCaptured(alone: readonly string[], captures: readonly Pick<Capture, 'gallery' | 'after' | 'empty'>[]): string[] {
  const held = new Set(captures.flatMap(({ gallery, after, empty }) => [...after.keys(), ...empty].map((id) => `${gallery}/${id}`)));
  return alone.filter((address) => {
    const parts = address.split('/');
    return !held.has(`${parts[0]}/${parts[parts.length - 1]}`);
  });
}

async function inSlots<T, R>(items: readonly T[], slots: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await work(items[index] as T);
    }
  };
  await Promise.all(Array.from({ length: Math.min(slots, items.length) }, worker));
  return results;
}

/** A capture slows with the size of the page around it; a page load costs the same whatever it holds. */
export function splitsByCategory(samples: number, categories: number): boolean {
  return categories > 1 && samples * samples * SLOWDOWN_MS_PER_SAMPLE > (categories - 1) * PAGE_LOAD_MS;
}

export interface CaptureInput {
  readonly browser: Browser;
  readonly base: string;
  readonly galleries: readonly string[];
  readonly jobs: number;
  readonly trial?: Trial;
  readonly saved?: ReadonlyMap<string, Shots>;
}

export async function captureShowroom({ browser, base, galleries, jobs, trial, saved }: CaptureInput): Promise<Capture[]> {
  const whole = await inSlots(galleries, jobs, (gallery) =>
    visit(browser, base, gallery, gallery, async (page): Promise<{ alone: string[]; capture: Capture | undefined; categories: string[] }> => {
      const alone = await aloneOn(page, gallery);
      const { categories, samples } = await page.evaluate((id) => ({
        categories: [...document.querySelectorAll(`[data-testid="showroom-${id}"] > [id^="category-"]`)].map((category) => category.id.slice('category-'.length)),
        samples: document.querySelectorAll('[data-showroom-sample]').length,
      }), gallery);
      const isSplit = splitsByCategory(samples, categories.length);
      return { alone, categories: isSplit ? categories : [], capture: isSplit ? undefined : await capturePage(page, gallery, trial, saved?.get(gallery)) };
    }),
  );
  const addresses = galleries.flatMap((gallery, index) => {
    const { alone = [], categories = [] } = whole[index] ?? {};
    return [...categories.map((category) => `${gallery}/${category}`), ...alone].map((address) => ({ gallery, address }));
  });
  const split = await inSlots(addresses, jobs, ({ gallery, address }) =>
    visit(browser, base, gallery, address, (page) => capturePage(page, gallery, trial, saved?.get(gallery))),
  );
  const missing = notCaptured(whole.flatMap(({ alone }) => alone), split);
  if (missing.length > 0) throw new Error(`the showroom did not draw ${missing.join(', ')} when opened at that address.`);
  return galleries.flatMap((gallery, index) => {
    const capture = whole[index]?.capture;
    return [...(capture === undefined ? [] : [capture]), ...split.filter((part) => part.gallery === gallery)];
  });
}

export async function measure(darkroom: Page, before: Buffer, after: Buffer): Promise<Difference | null> {
  return darkroom.evaluate(async ([a, b]) => {
    const pixelsOf = async (data: string): Promise<ImageData> => {
      const bitmap = await createImageBitmap(await (await fetch(`data:image/png;base64,${data}`)).blob(), { colorSpaceConversion: 'none' });
      const context = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d', { willReadFrequently: true });
      if (context === null) throw new Error('no 2d context');
      context.drawImage(bitmap, 0, 0);
      return context.getImageData(0, 0, bitmap.width, bitmap.height);
    };
    const [one, two] = await Promise.all([pixelsOf(a as string), pixelsOf(b as string)]);
    if (one.width !== two.width || one.height !== two.height) {
      return { kind: 'resized' as const, before: { width: one.width, height: one.height }, after: { width: two.width, height: two.height } };
    }
    let pixels = 0;
    let left = one.width;
    let top = one.height;
    let right = -1;
    let bottom = -1;
    for (let y = 0; y < one.height; y += 1) {
      for (let x = 0; x < one.width; x += 1) {
        const i = (y * one.width + x) * 4;
        if (one.data[i] === two.data[i] && one.data[i + 1] === two.data[i + 1] && one.data[i + 2] === two.data[i + 2] && one.data[i + 3] === two.data[i + 3]) continue;
        pixels += 1;
        if (x < left) left = x;
        if (x > right) right = x;
        if (y < top) top = y;
        if (y > bottom) bottom = y;
      }
    }
    if (pixels === 0) return null;
    return { kind: 'pixels' as const, pixels, box: { x: left, y: top, width: right - left + 1, height: bottom - top + 1 }, size: { width: one.width, height: one.height } };
  }, [before.toString('base64'), after.toString('base64')]);
}
