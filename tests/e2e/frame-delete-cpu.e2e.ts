import { execFile } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { expect, test, type ElectronApplication, type Page } from '@playwright/test';
import type { StudioDebugBridge } from '@studio/events';
import { cleanupTempFixtures, freePort, makeSourceCheckout, makeWorkspaceRoot } from '@studio/fixtures';
import {
  closeStudio,
  createProjectWithoutStart,
  editorPage,
  expectCanvasDocument,
  isTargetPresent,
  launchStudio,
  missingHint,
  type Target,
} from './launch.js';
import { TESTID } from './contract.js';

/** This drives the canvas through the diagnostics bridge, which a packaged build does not install (ONL-2377). */
const target: Target = 'build';

const FRAMES = 20;

/** Half of one core: the loop this guards against pinned a whole one and never came down (ONL-3455). */
const IDLE_SHARE = 0.5;

/** How far above the fleet's own measured baseline main may read and still count as recovered. Idle is what
    this fleet costs when nothing is being deleted, not a share of a core picked in advance (ONL-3455). */
const BASELINE_MARGIN = 0.1;

const SAMPLE_MS = 250;

/** The ticket's budget, measured from the last node leaving the canvas; a sample costs `SAMPLE_MS` plus two
    process reads, so this admits three of them. A pin during the removals is caught by the bounds there. */
const SETTLE_MS = 1000;

/** Two seconds of samples, kept one by one: the loop's signature was never coming back down, and an average
    would hide a sawtooth that comes back up. */
const HELD_SAMPLES = 8;

/** Nothing here may wait on the app without a bound: a wedged app answers neither CDP nor its own metrics. */
const ANSWER_MS = 5_000;

const PAGE = '<!doctype html><html><head><title>Frame</title></head><body><h1>Frame</h1></body></html>';

const run = promisify(execFile);

function within<T>(work: Promise<T>, ms: number, fallback: T): Promise<T> {
  return Promise.race([
    work.catch(() => fallback),
    new Promise<T>((resolve) => { setTimeout(() => { resolve(fallback); }, ms); }),
  ]);
}

/** A port each, so twenty guests do not queue behind one host's six connections (ONL-2472); each is its own
    renderer because each is its own guest, not because the port changes the site. */
async function serveOrigins(count: number): Promise<{ urls: string[]; stop: () => Promise<void> }> {
  const servers: Server[] = [];
  const urls: string[] = [];
  for (let index = 0; index < count; index += 1) {
    const server = createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/html' });
      response.end(PAGE);
    });
    // Bound by the kernel rather than asked for by number, so no two of these can race onto one port.
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    servers.push(server);
    const bound = server.address();
    if (bound === null || typeof bound === 'string') throw new Error('the fixture server bound no port');
    urls.push(`http://127.0.0.1:${String(bound.port)}/`);
  }
  return {
    urls,
    // Keep-alive sockets are dropped, not drained: a guest still holding one keeps Electron from quitting.
    stop: async () => {
      await Promise.all(servers.map((server) => {
        server.closeAllConnections();
        return new Promise<void>((resolve) => { server.close(() => { resolve(); }); });
      }));
    },
  };
}

/** Total CPU seconds the process has burned, read from outside it: a main process pinned in a
    synchronous loop cannot answer for itself, which is the state this test exists to catch (ONL-3455). */
async function cpuSeconds(pid: number): Promise<number> {
  const { stdout } = await run('ps', ['-p', String(pid), '-o', 'cputime=']);
  const text = stdout.trim();
  const parts = text.split(':').map(Number);
  if (text === '' || parts.some((part) => !Number.isFinite(part))) {
    throw new Error(`ps reported no cpu time for pid ${String(pid)}: "${text}"`);
  }
  return parts.reduce((total, part) => total * 60 + part, 0);
}

/** The share of one core the main process used over `ms`, as CPU seconds per wall second. */
async function mainCpuShare(pid: number, ms: number): Promise<number> {
  const before = await cpuSeconds(pid);
  const started = Date.now();
  await new Promise<void>((resolve) => { setTimeout(resolve, ms); });
  return ((await cpuSeconds(pid)) - before) / ((Date.now() - started) / 1000);
}

async function samples(pid: number, count: number): Promise<number[]> {
  const shares: number[] = [];
  for (let sample = 0; sample < count; sample += 1) shares.push(await mainCpuShare(pid, SAMPLE_MS));
  return shares;
}

function shown(shares: readonly number[]): string {
  return shares.map((share) => share.toFixed(3)).join(' ');
}

/** Every sample taken while waiting for main to read under `limit`, with how long that took, or
    undefined while it is still above: a recovery is reported from its readings, never as one number. */
async function recovery(pid: number, limit: number, limitMs: number): Promise<{ ms?: number; shares: number[] }> {
  const shares: number[] = [];
  const started = Date.now();
  let ms: number | undefined;
  do {
    const share = await mainCpuShare(pid, SAMPLE_MS);
    shares.push(share);
    if (share < limit) ms = Date.now() - started;
  } while (ms === undefined && Date.now() - started < limitMs);
  return { ms, shares };
}

function bridgeOf(page: Page): Promise<void> {
  return page.evaluate(() => {
    if ((window as unknown as { __ONLOOK_DEBUG__?: StudioDebugBridge }).__ONLOOK_DEBUG__ === undefined) {
      throw new Error('the diagnostics bridge is not installed; the gate is shut');
    }
  });
}

async function addFrame(page: Page, homeUrl: string): Promise<void> {
  const refusal = await page.evaluate((url) => {
    const bridge = (window as unknown as { __ONLOOK_DEBUG__?: StudioDebugBridge }).__ONLOOK_DEBUG__!;
    const result = bridge.addFrame(url);
    return result.ok ? undefined : result.reason;
  }, homeUrl);
  if (refusal !== undefined) throw new Error(`addFrame refused: ${refusal}`);
}

function frameIds(page: Page): Promise<string[]> {
  return page.evaluate(async () => {
    const { doc } = await globalThis.studio.canvasSnapshot();
    if (!doc) throw new Error('no canvas document is open');
    return Object.values(doc.nodes).filter((node) => node.kind === 'browser').map((node) => node.id);
  });
}

/** Undefined when the renderer did not answer inside `ANSWER_MS`, which a poll must treat as "not yet". */
function standingFrames(page: Page): Promise<string[] | undefined> {
  return within<string[] | undefined>(frameIds(page), ANSWER_MS, undefined);
}

/** Undefined when the canvas did not answer inside `ANSWER_MS`: every read of its document goes through main,
    which a pinned main answers nowhere, so no read here may wait on it without a bound. */
async function standing(app: ElectronApplication, page: Page, pid: number): Promise<string[]> {
  const ids = await standingFrames(page);
  if (ids === undefined) throw new Error(`the canvas never answered for its Frames. ${await stallReport(app, page, pid)}`);
  return ids;
}

/** Paused Frames are what the loop fed on, so the count is a precondition rather than a detail. */
function pausedGuests(app: ElectronApplication): Promise<number> {
  return app.evaluate(({ webContents }) =>
    webContents
      .getAllWebContents()
      .filter((contents) => !contents.isDestroyed() && contents.getType() === 'webview' && contents.debugger.isAttached())
      .length);
}

/** A count main never answered reads as -1, which fails every comparison and leaves a poll its own bound. */
function paused(app: ElectronApplication): Promise<number> {
  return within(pausedGuests(app), ANSWER_MS, -1);
}

async function stallReport(app: ElectronApplication, page: Page, pid: number): Promise<string> {
  const share = await mainCpuShare(pid, 1_000);
  const answered = await standingFrames(page);
  const asleep = await paused(app);
  return `main held ${share.toFixed(2)} of a core; the canvas ${answered === undefined ? 'never answered' : `answered with ${String(answered.length)} Frames`}; ` +
    `${asleep === -1 ? 'the main process never answered for its guests' : `${String(asleep)} guests paused`}`;
}

const NO_ANSWER = Symbol('no answer');

/** How long a removal waits for the renderer to service one animation frame before that end is reported
    unobserved. A hidden window's frames are throttled, so this is slack, never a budget (ONL-3455). */
const FRAME_WAIT_MS = 2_000;

type Dispatch =
  | { readonly refusal: string }
  | { readonly drawnForMs: number; readonly frames: number }
  | { readonly removedMs: number; readonly frames: number; readonly frameMs?: number };

/** The clock starts in the renderer before the delete is dispatched and stops when the Frame's own node leaves
    the canvas DOM, which a mutation reports exactly. Whether the renderer then serviced an animation frame is
    reported beside it, and reported unobserved when it did not: this harness keeps its window hidden, which
    presents nothing to anyone, so no reading here is evidence a person saw the Frame go (ONL-3455). */
function dispatchRemoval(page: Page, id: string): Promise<Dispatch> {
  return page.evaluate(async ({ frameId, limitMs, frameWaitMs }) => {
    // React Flow's own node wrapper, which is what carries the Frame's id in the canvas.
    const node = (): Element | null => document.querySelector(`[data-testid="rf__node-${frameId}"]`);
    const bridge = (window as unknown as { __ONLOOK_DEBUG__?: StudioDebugBridge }).__ONLOOK_DEBUG__!;
    if (node() === null) return { refusal: `no node is drawn for frame ${frameId}` };
    let frames = 0;
    let counting = true;
    const count = (): void => { frames += 1; if (counting) requestAnimationFrame(count); };
    requestAnimationFrame(count);
    const stop = <T>(answer: T): T => { counting = false; return answer; };
    const started = performance.now();
    const left = new Promise<number | undefined>((resolve) => {
      const observer = new MutationObserver(() => {
        if (node() !== null) return;
        observer.disconnect();
        resolve(performance.now());
      });
      observer.observe(document.body, { childList: true, subtree: true });
      // A node still drawn is reported as that rather than waited on: a pinned main draws nothing ever again.
      setTimeout(() => { observer.disconnect(); resolve(undefined); }, limitMs);
    });
    const result = bridge.removeFrame(frameId);
    if (!result.ok) return stop({ refusal: result.reason });
    const leftAt = await left;
    if (leftAt === undefined) return stop({ drawnForMs: performance.now() - started, frames });
    // A callback registered now runs on the next frame the renderer produces, if it produces one at all. The
    // timer here marks that end unobserved; it never stands in for a frame.
    const frameAt = await new Promise<number | undefined>((resolve) => {
      requestAnimationFrame(() => { resolve(performance.now()); });
      setTimeout(() => { resolve(undefined); }, frameWaitMs);
    });
    return stop({
      removedMs: leftAt - started,
      frames,
      ...(frameAt === undefined ? {} : { frameMs: frameAt - started }),
    });
  }, { frameId: id, limitMs: ANSWER_MS, frameWaitMs: FRAME_WAIT_MS });
}

/** What one deletion cost at the ends this harness can observe: the canvas DOM the Frame's node left, the
    animation frames the renderer serviced while it did, and the canvas document main keeps, which a pinned
    main answers for nowhere. None of them is what a person sees; this window is never shown. */
interface Removal {
  readonly removedMs: number;
  readonly frameMs?: number;
  readonly frames: number;
  readonly documentMs: number;
}

/** One at a time, each awaited into the document: removes dispatched in one tick arrive as one. */
async function removeFrames(app: ElectronApplication, page: Page, pid: number, ids: readonly string[]): Promise<Removal[]> {
  const removals: Removal[] = [];
  for (const [index, id] of ids.entries()) {
    const which = `Frame ${String(index + 1)} of ${String(ids.length)}`;
    const started = Date.now();
    // Bounded like every read below it: a pinned main answers no request at all, so an unbounded dispatch
    // would spend this test's whole budget here and report a timeout instead of the stall (ONL-3455).
    // Twice the renderer's own budget, so a Frame still drawn is reported as that rather than as silence.
    const answer = await within<Dispatch | typeof NO_ANSWER>(dispatchRemoval(page, id), ANSWER_MS * 2, NO_ANSWER);
    if (answer === NO_ANSWER) {
      throw new Error(`deleting ${which} was never accepted. ${await stallReport(app, page, pid)}`);
    }
    if ('refusal' in answer) throw new Error(`removeFrame refused: ${answer.refusal}`);
    if ('drawnForMs' in answer) {
      throw new Error(`${which} was still drawn ${answer.drawnForMs.toFixed(0)}ms after its delete was dispatched, through ${String(answer.frames)} animation frames. ${await stallReport(app, page, pid)}`);
    }
    let gone = false;
    while (!gone && Date.now() - started < 30_000) {
      const standing = await standingFrames(page);
      gone = standing !== undefined && !standing.includes(id);
      if (!gone) await new Promise<void>((resolve) => { setTimeout(resolve, 50); });
    }
    if (!gone) {
      throw new Error(`${which} never left the canvas document. ${await stallReport(app, page, pid)}`);
    }
    const removal = {
      removedMs: answer.removedMs,
      frames: answer.frames,
      ...(answer.frameMs === undefined ? {} : { frameMs: answer.frameMs }),
      documentMs: Date.now() - started,
    };
    removals.push(removal);
    const frame = removal.frameMs === undefined
      ? `no animation frame followed within ${String(FRAME_WAIT_MS)}ms`
      : `the next animation frame ran at ${removal.frameMs.toFixed(0)}ms`;
    console.log(`${which}: its node left the canvas DOM ${removal.removedMs.toFixed(0)}ms after the delete was dispatched, through ${String(removal.frames)} animation frames; ${frame}; out of the canvas document in ${String(removal.documentMs)}ms`);
  }
  return removals;
}

test('deleting Frames from a loaded canvas settles the main process and never pins it', async () => {
  test.setTimeout(600_000);
  expect(isTargetPresent(target), missingHint(target)).toBe(true);
  const scratch = mkdtempSync(join(tmpdir(), 'studio-frame-delete-cpu-e2e-'));
  const source = makeSourceCheckout();
  const site = await serveOrigins(FRAMES);
  const app = await launchStudio(target, {
    STUDIO_STATE_ROOT: join(scratch, 'state'),
    AGENT_CDP_PORT: String(await freePort()),
    STUDIO_WORKSPACE_ROOT: makeWorkspaceRoot({ name: 'frame-delete-cpu-e2e' }),
  }, { profileDir: join(scratch, 'profile') });
  const pid = app.process().pid;
  if (pid === undefined) throw new Error('the launched app reported no process id');
  try {
    const page = await editorPage(app);
    await createProjectWithoutStart(page, source.path);
    await expectCanvasDocument(page);
    await bridgeOf(page);
    // Read, not assumed: every reading below is about the canvas document and the DOM, and this says plainly
    // whether anything in this run was on screen at all (ONL-3455).
    const shownWindow = await app.evaluate(({ BaseWindow }) => BaseWindow.getAllWindows()[0]?.isVisible() === true);

    for (const url of site.urls) await addFrame(page, url);
    const live = page.locator(`[data-testid="${TESTID.frameNode}"][data-frame-health="live"]`);
    await expect(live).toHaveCount(FRAMES, { timeout: 180_000 });

    // The loop needed paused Frames to wake, so a run where none paused would prove nothing.
    await expect.poll(() => paused(app), { timeout: 120_000, intervals: [1000] }).toBeGreaterThanOrEqual(FRAMES / 2);
    // Those pauses each encode a picture on the main thread; the baseline is what is left once they are done.
    await page.waitForTimeout(3_000);
    const idle = await samples(pid, 4);
    const baseline = Math.max(...idle);
    console.log(`baseline of a standing fleet of ${String(FRAMES)}: ${shown(idle)} of a core`);
    expect(baseline, 'a fleet this size is already busier than the budget below').toBeLessThan(IDLE_SHARE);
    // Never above the share a pinned main reads, so measuring against the fleet's own cost cannot loosen this.
    const recovered = Math.min(baseline + BASELINE_MARGIN, IDLE_SHARE);

    const deletions: Array<{ took: number; ms: number; removals: Removal[] }> = [];
    // Counted off what is standing rather than off `FRAMES`, so "all but one" cannot be arithmetic that leaves none.
    for (const round of ['one', 'five', 'all but one'] as const) {
      const present = await standing(app, page, pid);
      const take = round === 'one' ? 1 : round === 'five' ? 5 : present.length - 1;
      const ids = present.slice(0, take);
      expect(ids).toHaveLength(take);
      const started = Date.now();
      const removals = await removeFrames(app, page, pid, ids);
      deletions.push({ took: take, ms: Date.now() - started, removals });
      expect(await standing(app, page, pid)).toHaveLength(present.length - take);

      const came = await recovery(pid, recovered, 30_000);
      const held = await samples(pid, HELD_SAMPLES);
      console.log(`after deleting ${round}: samples ${shown(came.shares)} then ${shown(held)} of a core, against a baseline of ${baseline.toFixed(3)}`);
      expect(came.ms, `main never read within ${String(BASELINE_MARGIN)} of a core of its ${baseline.toFixed(3)} baseline after deleting ${round}`).not.toBeUndefined();
      expect(came.ms!).toBeLessThanOrEqual(SETTLE_MS);
      // It came down; the loop's signature was never coming down, so hold every later sample there too.
      for (const share of held) expect(share).toBeLessThan(recovered);
      // Every reading above rewards a quiet main, and a fleet that stopped pausing is quiet too: without this,
      // giving up on pausing would pass as a fix for the pin (ONL-3455). Not asserted once a single Frame is
      // left: the canvas then fits to it, and a Frame big enough to read stays awake by design (ONL-3396).
      const left = present.length - take;
      if (left > 1) {
        await expect.poll(() => paused(app), { timeout: 60_000, intervals: [500] })
          .toBeGreaterThanOrEqual(Math.ceil(left / 2));
      }
    }

    expect(await standing(app, page, pid)).toHaveLength(1);
    // Per Frame, so a round that deletes thirteen in succession answers to the same budget as one.
    for (const round of deletions) expect(round.ms / round.took).toBeLessThan(2_000);
    // What this harness can observe: every Frame's node out of the canvas DOM within a second of its own
    // delete, and out of the document main keeps within two, which is the reading a pinned main cannot
    // produce at all. The frame readings are reported, never asserted: their cadence is the hidden window's
    // own throttle, not this change's cost (ONL-3455).
    for (const round of deletions) {
      for (const removal of round.removals) {
        expect(removal.removedMs).toBeLessThan(1_000);
        expect(removal.documentMs).toBeLessThan(2_000);
      }
    }
    console.log(deletions
      .map((round) => `${String(round.took)} in ${String(round.ms)}ms, each out of the canvas DOM in ${round.removals.map((removal) => removal.removedMs.toFixed(0)).join('/')}ms`)
      .join('; '));
    const all = deletions.flatMap((round) => round.removals);
    const framed = all.filter((removal) => removal.frameMs !== undefined);
    console.log(`${shownWindow ? 'WINDOW SHOWN' : 'UNAVAILABLE'}: this run's window was ${shownWindow ? 'visible' : 'never shown, so nothing here was presented to anyone'}. ` +
      `${String(framed.length)} of ${String(all.length)} removals saw an animation frame within ${String(FRAME_WAIT_MS)}ms of the node leaving` +
      `${framed.length === 0 ? '' : ` (${framed.map((removal) => removal.frameMs!.toFixed(0)).join('/')}ms)`}. ` +
      'What a person waits for between the click and the Frame disappearing from the screen is not measured here.');
  } finally {
    // Before the app, so no guest is holding a socket open while Electron tries to quit.
    await site.stop();
    try {
      // A pinned main never processes the quit, and waiting it out costs the worker its teardown budget.
      if (await within(closeStudio(app).then(() => true), 15_000, false) === false) app.process().kill('SIGKILL');
    } finally {
      cleanupTempFixtures();
    }
  }
});
