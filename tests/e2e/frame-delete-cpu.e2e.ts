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

const SAMPLE_MS = 250;

/** The ticket's budget, measured from the last node leaving the canvas; a sample costs `SAMPLE_MS` plus two
    process reads, so this admits three of them. A pin during the removals is caught by the bounds there. */
const SETTLE_MS = 1000;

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

/** How long until one sample reads under `IDLE_SHARE`, or undefined while it is still pinned. One window can
    catch the trough of a sawtooth, so the caller holds it to the same share over a longer one as well. */
async function msUntilIdle(pid: number, limitMs: number): Promise<number | undefined> {
  const started = Date.now();
  do {
    if (await mainCpuShare(pid, SAMPLE_MS) < IDLE_SHARE) return Date.now() - started;
  } while (Date.now() - started < limitMs);
  return undefined;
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

/** Paused Frames are what the loop fed on, so the count is a precondition rather than a detail. */
function pausedGuests(app: ElectronApplication): Promise<number> {
  return app.evaluate(({ webContents }) =>
    webContents
      .getAllWebContents()
      .filter((contents) => !contents.isDestroyed() && contents.getType() === 'webview' && contents.debugger.isAttached())
      .length);
}

async function stallReport(app: ElectronApplication, page: Page, pid: number): Promise<string> {
  const share = await mainCpuShare(pid, 1_000);
  const answered = await standingFrames(page);
  const paused = await within(pausedGuests(app), ANSWER_MS, -1);
  return `main held ${share.toFixed(2)} of a core; the canvas ${answered === undefined ? 'never answered' : `answered with ${String(answered.length)} Frames`}; ` +
    `${paused === -1 ? 'the main process never answered for its guests' : `${String(paused)} guests paused`}`;
}

const NO_ANSWER = Symbol('no answer');

/** One at a time, each awaited into the document: removes dispatched in one tick arrive as one. */
async function removeFrames(app: ElectronApplication, page: Page, pid: number, ids: readonly string[]): Promise<void> {
  for (const [index, id] of ids.entries()) {
    // Bounded like every read below it: a pinned main answers no request at all, so an unbounded dispatch
    // would spend this test's whole budget here and report a timeout instead of the stall (ONL-3455).
    const refusal = await within<string | undefined | typeof NO_ANSWER>(page.evaluate((frameId) => {
      const bridge = (window as unknown as { __ONLOOK_DEBUG__?: StudioDebugBridge }).__ONLOOK_DEBUG__!;
      const result = bridge.removeFrame(frameId);
      return result.ok ? undefined : result.reason;
    }, id), ANSWER_MS, NO_ANSWER);
    if (refusal === NO_ANSWER) {
      throw new Error(`deleting Frame ${String(index + 1)} of ${String(ids.length)} was never accepted. ${await stallReport(app, page, pid)}`);
    }
    if (refusal !== undefined) throw new Error(`removeFrame refused: ${refusal}`);
    const started = Date.now();
    let gone = false;
    while (!gone && Date.now() - started < 30_000) {
      const standing = await standingFrames(page);
      gone = standing !== undefined && !standing.includes(id);
      if (!gone) await new Promise<void>((resolve) => { setTimeout(resolve, 50); });
    }
    if (!gone) {
      throw new Error(`Frame ${String(index + 1)} of ${String(ids.length)} never left the canvas. ${await stallReport(app, page, pid)}`);
    }
    console.log(`removed ${String(index + 1)}/${String(ids.length)} in ${String(Date.now() - started)}ms`);
  }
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

    for (const url of site.urls) await addFrame(page, url);
    const live = page.locator(`[data-testid="${TESTID.frameNode}"][data-frame-health="live"]`);
    await expect(live).toHaveCount(FRAMES, { timeout: 180_000 });

    // The loop needed paused Frames to wake, so a run where none paused would prove nothing.
    await expect.poll(() => pausedGuests(app), { timeout: 120_000, intervals: [1000] }).toBeGreaterThanOrEqual(FRAMES / 2);
    // Those pauses each encode a picture on the main thread; the floor is what is left once they are done.
    await page.waitForTimeout(3_000);
    const floor = await mainCpuShare(pid, 1_000);
    expect(floor, 'a fleet this size is already busier than the budget below').toBeLessThan(IDLE_SHARE);

    const deletions: Array<{ took: number; ms: number }> = [];
    // Counted off what is standing rather than off `FRAMES`, so "all but one" cannot be arithmetic that leaves none.
    for (const round of ['one', 'five', 'all but one'] as const) {
      const standing = (await frameIds(page)).length;
      const take = round === 'one' ? 1 : round === 'five' ? 5 : standing - 1;
      const ids = (await frameIds(page)).slice(0, take);
      expect(ids).toHaveLength(take);
      const started = Date.now();
      await removeFrames(app, page, pid, ids);
      deletions.push({ took: take, ms: Date.now() - started });
      expect(await frameIds(page)).toHaveLength(standing - take);

      const idleAfter = await msUntilIdle(pid, 30_000);
      expect(idleAfter, `the main process stayed above ${String(IDLE_SHARE)} of a core after deleting ${round}`).not.toBeUndefined();
      expect(idleAfter!).toBeLessThanOrEqual(SETTLE_MS);
      // It came down; the loop's signature was never coming down, so hold it to idle a while longer.
      expect(await mainCpuShare(pid, 2_000)).toBeLessThan(IDLE_SHARE);
      // Every reading above rewards a quiet main, and a fleet that stopped pausing is quiet too: without this,
      // giving up on pausing would pass as a fix for the pin (ONL-3455). Not asserted once a single Frame is
      // left: the canvas then fits to it, and a Frame big enough to read stays awake by design (ONL-3396).
      const left = standing - take;
      if (left > 1) {
        await expect.poll(() => pausedGuests(app), { timeout: 60_000, intervals: [500] })
          .toBeGreaterThanOrEqual(Math.ceil(left / 2));
      }
    }

    expect(await frameIds(page)).toHaveLength(1);
    // Per Frame, so a round that deletes thirteen in succession answers to the same budget as one.
    for (const round of deletions) expect(round.ms / round.took).toBeLessThan(2_000);
    console.log(`deleted ${deletions.map((round) => `${String(round.took)} in ${String(round.ms)}ms`).join(', ')}; idle floor ${floor.toFixed(3)} of a core`);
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
