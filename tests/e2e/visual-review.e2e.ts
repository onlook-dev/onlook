import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import type { StudioDebugBridge } from '@studio/events';
import { cleanupTempFixtures, freePort, makeSourceCheckout, makeWorkspaceRoot } from '@studio/fixtures';
import { TESTID } from './contract.js';
import { closeStudio, createProjectWithoutStart, editorPage, expectCanvasDocument, isTargetPresent, launchStudio, missingHint, type Target } from './launch.js';

/** The diagnostics bridge drives the canvas; a packaged build does not install it (ONL-2377). */
const target: Target = 'build';

const BLUE = '#2563eb';
const GREEN = '#16a34a';

function pageHtml(accent: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>Visual Review Fixture</title>
<style>
  html, body { margin: 0; height: 100%; background: #ffffff; color: #111111; }
  #card { position: absolute; left: 40px; top: 40px; width: 160px; height: 80px; border-radius: 8px; background: ${accent}; }
  h1 { position: absolute; left: 40px; top: 150px; font: 600 20px sans-serif; }
  #wide { position: absolute; left: 0; top: 240px; width: 900px; height: 16px; background: #dddddd; }
</style></head>
<body><div id="card"></div><h1>Visual Review</h1><div id="wide"></div></body></html>`;
}

/** The page the Frame shows; changed between the baseline and the comparison, as a dev server would after an edit. */
let accent = BLUE;

async function serve(): Promise<{ url: string; server: Server }> {
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    response.end(pageHtml(accent));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const bound = server.address();
  if (bound === null || typeof bound === 'string') throw new Error('the fixture server bound no port');
  return { url: `http://127.0.0.1:${String(bound.port)}/`, server };
}

/** The Project's own creation state, so a slow import is waited out and a failed one is named with its reason. */
async function waitForWorkspace(page: Page): Promise<void> {
  const deadline = Date.now() + 180_000;
  for (;;) {
    const state = await page.evaluate(() => globalThis.studio.tabCreateState());
    const kind = state?.kind ?? 'none';
    if (kind === 'ready' || kind === 'installing' || kind === 'starting' || kind === 'live') return;
    if (kind === 'failed' || kind === 'refused' || kind === 'canceled') throw new Error(`Project creation ended ${JSON.stringify(state)}`);
    if (Date.now() > deadline) throw new Error(`Project creation never left ${JSON.stringify(state)}`);
    await page.waitForTimeout(250);
  }
}

async function addFrame(page: Page, homeUrl: string): Promise<void> {
  const refusal = await page.evaluate((url) => {
    const bridge = (window as unknown as { __ONLOOK_DEBUG__?: StudioDebugBridge }).__ONLOOK_DEBUG__;
    if (bridge === undefined) return 'the diagnostics bridge is not installed';
    const result = bridge.addFrame(url);
    return result.ok ? undefined : result.reason;
  }, homeUrl);
  if (refusal !== undefined) throw new Error(`addFrame refused: ${refusal}`);
}

async function openVisualReview(page: Page): Promise<void> {
  await page.getByTestId(TESTID.sidebarFrame).first().click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Visual Review' }).click();
  await expect(page.getByTestId('visual-review-dialog')).toBeVisible();
}

function manifestOf(stateRoot: string): { frames: Record<string, { baseline: { id: string; facts: { url: string; image: { width: number; height: number } } } | null; comparisons: { metrics: { changedPixels: number; regions: unknown[] } | null; incompatible: string | null }[] }> } {
  const root = join(stateRoot, 'visual-review');
  const project = readdirSync(root)[0];
  if (project === undefined) throw new Error('no Visual Review directory was written');
  return JSON.parse(readFileSync(join(root, project, 'manifest.json'), 'utf8'));
}

function storedPngPath(stateRoot: string, prefix: string): string {
  const root = join(stateRoot, 'visual-review');
  const project = readdirSync(root)[0];
  if (project === undefined) throw new Error('no Visual Review directory was written');
  const frame = readdirSync(join(root, project)).find((entry) => entry !== 'manifest.json');
  if (frame === undefined) throw new Error('no Frame directory was written');
  const name = readdirSync(join(root, project, frame)).find((entry) => entry.startsWith(prefix));
  if (name === undefined) throw new Error(`no stored ${prefix} picture`);
  return join(root, project, frame, name);
}

test('a Frame is reviewed through its stored evidence, and the evidence survives a restart', async ({}, testInfo) => {
  test.setTimeout(420_000);
  const evidenceDir = process.env['VISUAL_REVIEW_EVIDENCE'];
  const shot = async (page: Page, name: string): Promise<void> => {
    const picture = await page.screenshot();
    await testInfo.attach(name, { body: picture, contentType: 'image/png' });
    if (evidenceDir === undefined) return;
    mkdirSync(evidenceDir, { recursive: true });
    writeFileSync(join(evidenceDir, `${name}.png`), picture);
  };
  expect(isTargetPresent(target), missingHint(target)).toBe(true);
  const scratch = mkdtempSync(join(tmpdir(), 'studio-visual-review-e2e-'));
  const stateRoot = join(scratch, 'state');
  const profileDir = join(scratch, 'profile');
  const workspaceRoot = makeWorkspaceRoot({ name: 'visual-review-e2e' });
  const site = await serve();
  const env = { STUDIO_STATE_ROOT: stateRoot, AGENT_CDP_PORT: String(await freePort()), STUDIO_WORKSPACE_ROOT: workspaceRoot };
  let app = await launchStudio(target, env, { profileDir });
  let closed = false;
  try {
    const page = await editorPage(app);
    await createProjectWithoutStart(page, makeSourceCheckout().path);
    await waitForWorkspace(page);
    await expectCanvasDocument(page);
    await addFrame(page, site.url);
    await expect(page.locator(`[data-testid="${TESTID.frameNode}"][data-frame-health="live"]`)).toHaveCount(1, { timeout: 120_000 });

    await openVisualReview(page);
    await expect(page.getByTestId('visual-review-no-baseline')).toBeVisible();
    await shot(page, '01-empty-review');
    await page.getByTestId('visual-review-capture-baseline').click();
    await expect(page.getByTestId('visual-review-baseline-status')).toBeVisible({ timeout: 60_000 });
    await shot(page, '02-baseline-saved');

    const saved = manifestOf(stateRoot);
    const frameId = Object.keys(saved.frames)[0];
    if (frameId === undefined) throw new Error('the baseline was not stored');
    expect(saved.frames[frameId]?.baseline?.facts.url).toBe(site.url);
    const baselineId = saved.frames[frameId]?.baseline?.id;

    // A normal development change: the served page changes, the preview reloads.
    accent = GREEN;
    await app.evaluate(({ webContents }, url) => {
      const guest = webContents.getAllWebContents().find((contents) => contents.getType() === 'webview' && contents.getURL() === url);
      if (!guest) throw new Error('the Frame guest is gone');
      guest.reloadIgnoringCache();
    }, site.url);
    await expect.poll(async () => app.evaluate(({ webContents }, url) => {
      const guest = webContents.getAllWebContents().find((contents) => contents.getType() === 'webview' && contents.getURL() === url);
      return guest ? guest.executeJavaScript("getComputedStyle(document.querySelector('#card')).backgroundColor") : 'gone';
    }, site.url), { timeout: 30_000 }).toBe('rgb(22, 163, 74)');

    await page.getByTestId('visual-review-capture-current').click();
    await expect(page.getByTestId('visual-review-metrics')).toBeVisible({ timeout: 60_000 });
    const compared = manifestOf(stateRoot);
    const latest = compared.frames[frameId]?.comparisons[0];
    expect(latest?.incompatible).toBeNull();
    expect(latest?.metrics?.changedPixels).toBeGreaterThan(0);
    expect(latest?.metrics?.regions.length).toBeGreaterThan(0);
    await expect(page.getByTestId('visual-review-regions').getByRole('button')).not.toHaveCount(0);
    await expect(page.getByTestId('visual-review-warnings')).toHaveCount(0);
    await shot(page, '03-side-by-side');

    const diff = await app.evaluate(({ nativeImage }, file) => {
      const picture = nativeImage.createFromPath(file);
      return { size: picture.getSize(), empty: picture.isEmpty() };
    }, storedPngPath(stateRoot, 'diff-'));
    expect(diff.empty).toBe(false);
    expect(diff.size).toEqual(saved.frames[frameId]?.baseline?.facts.image ?? { width: -1, height: -1 });

    // The four views render from the stored pictures, and a mode click keeps the panel open.
    for (const mode of ['Overlay', 'Difference', 'Wipe', 'Side by side']) {
      await page.getByTestId('visual-review-modes').getByRole('radio', { name: mode }).click();
      await expect(page.getByTestId('visual-review-dialog')).toBeVisible();
      await shot(page, `04-mode-${mode.toLowerCase().replaceAll(' ', '-')}`);
    }

    // A region chip is a real toggle over the picture.
    const chip = page.getByTestId('visual-review-regions').getByRole('button').first();
    await chip.click();
    expect(await chip.getAttribute('aria-pressed')).toBe('true');
    await chip.click();
    expect(await chip.getAttribute('aria-pressed')).toBe('false');

    // V0.2: the same Frame at a narrower size. The Frame is resized through the product's own canvas op.
    await page.evaluate(async (id) => {
      const { doc } = await globalThis.studio.canvasSnapshot();
      const node = doc?.nodes[id];
      if (!doc || !node) throw new Error('the Frame is gone');
      globalThis.studio.canvasOp({ docId: doc.docId, op: { type: 'resize', id, x: node.x, y: node.y, width: 420, height: 640 } });
    }, frameId);
    await page.getByTestId('visual-review-capture-current').click();
    await expect(page.getByTestId('visual-review-layout')).toBeVisible({ timeout: 60_000 });
    await expect(page.getByTestId('visual-review-incompatible')).toBeVisible();
    const overflowRow = page.getByTestId('visual-review-layout-overflow');
    await expect(overflowRow).toHaveAttribute('data-increased', 'true');
    await expect(overflowRow).toContainText('more than the baseline');
    await expect(page.getByTestId('visual-review-layout-viewport')).toContainText('420 px');
    await shot(page, '05-responsive-layout');

    await page.getByTestId('visual-review-replace-baseline').click();
    await expect(page.getByTestId('visual-review-compare-none')).toBeVisible({ timeout: 60_000 });
    const replaced = manifestOf(stateRoot);
    expect(replaced.frames[frameId]?.baseline?.id).not.toBe(baselineId);
    await shot(page, '06-baseline-replaced');

    await page.getByTestId('visual-review-delete-baseline').click();
    await shot(page, '07-delete-confirm');
    await page.getByTestId('visual-review-delete-confirm-action').click();
    await expect(page.getByTestId('visual-review-no-baseline')).toBeVisible({ timeout: 30_000 });
    expect(manifestOf(stateRoot).frames[frameId]?.baseline ?? null).toBeNull();
    await shot(page, '08-baseline-deleted');

    // One more baseline, then a restart reads it back.
    await page.getByTestId('visual-review-capture-baseline').click();
    await expect(page.getByTestId('visual-review-baseline-status')).toBeVisible({ timeout: 60_000 });
    const keptId = manifestOf(stateRoot).frames[frameId]?.baseline?.id;
    await closeStudio(app);
    closed = true;

    app = await launchStudio(target, env, { profileDir });
    const reopened = await editorPage(app);
    await expectCanvasDocument(reopened);
    await openVisualReview(reopened);
    await expect(reopened.getByTestId('visual-review-baseline-status')).toBeVisible({ timeout: 30_000 });
    expect(manifestOf(stateRoot).frames[frameId]?.baseline?.id).toBe(keptId);
    await shot(reopened, '09-after-restart');
  } finally {
    if (!closed) await closeStudio(app);
    await new Promise<void>((resolve) => { site.server.closeAllConnections(); site.server.close(() => { resolve(); }); });
    // A closed app can still have a child or the OS holding a fixture file for a moment; the body's result must not be masked by it.
    try {
      cleanupTempFixtures();
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 3_000));
      try { cleanupTempFixtures(); } catch (error) { console.warn(`fixtures were left behind: ${String(error)}`); }
    }
  }
});
