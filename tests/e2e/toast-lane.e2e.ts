import { expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { IPC_EMIT, type TabNotice } from '@studio/events';
import { cleanupTempFixtures, makeSourceCheckout, makeWorkspaceRoot } from '@studio/fixtures';
import { TESTID } from './contract.js';
import { closeStudio, createProjectWithoutStart, editorPage, isTargetPresent, launchStudio, missingHint, type Target } from './launch.js';

const target = (process.env['STUDIO_TARGET'] ?? 'build') as Target;

/* What the lane holds; with no toast up the library draws no lane at all. */
const TOAST = '[role="region"][popover] .astryx-toast';

/** The room the library leaves between two toasts, and the theme's own on top of it. */
const TOAST_GAP = 12;

const PROJECTS_FOOTER = 'projects-footer';

interface Reading {
  /** How far the lowest toast's bottom edge sits above the window's bottom edge. */
  inset: number;
  /** Between the two toasts. */
  between: number;
  width: number;
  /** What the lowest toast's words need on one line. */
  wordsWidth: number;
  /** How far the tallest named occupant's top edge sits above it, which is what the lane has to clear. */
  claim: number;
  reaches: Record<string, number>;
  gutter: number;
  gap: number;
  floor: number;
}

async function readingOf(page: Page, testIds: readonly string[]): Promise<Reading> {
  return page.evaluate(({ selector, ids }) => {
    const toasts = [...document.querySelectorAll(selector)].map((toast) => toast.getBoundingClientRect()).sort((left, right) => right.bottom - left.bottom);
    const [lowest, above] = toasts;
    if (lowest === undefined || above === undefined) throw new Error('two toasts are not in the page');
    const token = (name: string): number => {
      const ruler = document.body.appendChild(document.createElement('div'));
      ruler.style.cssText = `position: fixed; width: var(${name})`;
      const { width } = ruler.getBoundingClientRect();
      ruler.remove();
      if (width === 0) throw new Error(`the token ${name} is unset`);
      return width;
    };
    const toast = [...document.querySelectorAll<HTMLElement>(selector)].find((each) => each.getBoundingClientRect().bottom === lowest.bottom)!;
    const own = toast.style.width;
    toast.style.width = 'max-content';
    const wordsWidth = toast.getBoundingClientRect().width;
    toast.style.width = own;
    const reaches: Record<string, number> = {};
    for (const id of ids) {
      const node = document.querySelector(`[data-testid="${id}"]`);
      if (node === null) continue;
      const box = node.getBoundingClientRect();
      if (box.width === 0 && box.height === 0) continue;
      reaches[id] = Math.ceil(window.innerHeight - box.top);
    }
    return {
      inset: Math.round(window.innerHeight - lowest.bottom),
      between: Math.round(lowest.top - above.bottom),
      width: Math.round(lowest.width),
      wordsWidth: Math.round(wordsWidth),
      claim: Math.max(0, ...Object.values(reaches)),
      reaches,
      gutter: token('--spacing-4'),
      gap: token('--spacing-2'),
      floor: token('--size-element-lg'),
    };
  }, { selector: TOAST, ids: [...testIds] });
}

/** Two identical reads in a row: the claim is written from a layout effect, and a toast folds open. */
async function settledReading(page: Page, testIds: readonly string[]): Promise<Reading> {
  let last: Reading | undefined;
  await expect.poll(async () => {
    const next = await readingOf(page, testIds);
    const settled = last !== undefined && last.inset === next.inset && last.claim === next.claim && last.between === next.between;
    last = next;
    return settled;
  }).toBe(true);
  if (last === undefined) throw new Error('the toasts never read');
  return last;
}

/** A toast is placed from what the corner measured, never from a fixed inset, and sits above every occupant's top. */
function expectLaneClears(reading: Reading, where: string): void {
  expect(reading.inset, `a toast kept a fixed inset on ${where}, with ${JSON.stringify(reading.reaches)}`).toBe(
    Math.round(reading.gutter + reading.gap + Math.max(reading.gutter + reading.floor, reading.claim)),
  );
  for (const [id, reach] of Object.entries(reading.reaches)) {
    expect(reading.inset, `a toast would cover ${id} on ${where}`).toBeGreaterThanOrEqual(reach + reading.gap);
  }
  expect(reading.width, `a short toast is not as wide as its words on ${where}`).toBe(reading.wordsWidth);
  expect(reading.between, `two toasts drifted together or apart on ${where}`).toBe(TOAST_GAP);
}

/** Three, as main sends them to the tab in front: the Canvas draws one of them in its own band, not in the lane. */
async function raiseToasts(app: ElectronApplication, page: Page, where: string): Promise<void> {
  const notices: TabNotice[] = ['one', 'two', 'three'].map((name) => ({ id: `${where}-${name}`, tabId: name, name, kind: 'finished' }));
  await app.evaluate(({ webContents }, { url, channel, notices: raised }) => {
    const tab = webContents.getAllWebContents().find((contents) => contents.getURL() === url)!;
    for (const notice of raised) tab.send(channel, notice);
  }, { url: page.url(), channel: IPC_EMIT.tabNotice, notices });
  await expect(page.locator(TOAST).nth(1)).toBeVisible();
}

test('the toast lane clears the foot that is actually drawn, on both screens', async () => {
  test.setTimeout(180_000);
  expect(isTargetPresent(target), missingHint(target)).toBe(true);
  const source = makeSourceCheckout();
  const app = await launchStudio(target, { STUDIO_WORKSPACE_ROOT: makeWorkspaceRoot() });
  try {
    const page = await editorPage(app);
    await expect(page.getByTestId(TESTID.projectsView)).toBeVisible();
    /* One of each, since the reading below takes the first match for a handle. */
    await expect(page.getByTestId(PROJECTS_FOOTER)).toHaveCount(1);
    await expect(page.getByTestId('projects-version')).toHaveCount(1);
    await expect(page.getByTestId(PROJECTS_FOOTER)).toBeVisible();

    await raiseToasts(app, page, 'projects');
    const projects = await settledReading(page, [PROJECTS_FOOTER, 'projects-version']);
    /* The Projects footer reaches above the corner box the fixed inset was cut for, which is why that
       inset covered it; below this the lane's own placement could not be told from the fixed one (ONL-3182). */
    expect(projects.reaches[PROJECTS_FOOTER]).toBeGreaterThan(projects.floor);
    expect(projects.claim).toBe(projects.reaches[PROJECTS_FOOTER]);
    expectLaneClears(projects, 'the Projects Screen');

    await createProjectWithoutStart(page, source.path);
    await expect(page.getByTestId(TESTID.canvasRegion)).toBeVisible();
    /* The left panel is up, so the corner carries the pill and help keeps its other seat (ONL-2350, ONL-2563). */
    await expect(page.getByTestId(TESTID.canvasTips)).toHaveCount(1);
    await expect(page.getByTestId(TESTID.canvasTips)).toBeVisible();
    await expect(page.getByTestId(TESTID.canvasHelp)).toHaveCount(0);

    await expect(page.locator(TOAST)).toHaveCount(0, { timeout: 15_000 });
    await raiseToasts(app, page, 'canvas');
    const canvas = await settledReading(page, [TESTID.canvasTips, PROJECTS_FOOTER]);
    expect(canvas.reaches[PROJECTS_FOOTER], 'the Projects footer kept its claim on the Canvas').toBeUndefined();
    expect(canvas.claim).toBe(canvas.reaches[TESTID.canvasTips]);
    expectLaneClears(canvas, 'the Canvas Screen');
  } finally {
    await closeStudio(app);
    cleanupTempFixtures();
  }
});
