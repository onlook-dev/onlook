import type { Browser } from 'playwright';
import type { Changed } from './impact.js';
import type { Box, Size } from './impact-capture.js';

export interface Pair {
  readonly sample: Changed;
  readonly crop: Box;
}

const MARGIN = 28;
const MIN_WIDTH = 640;

export const sizeOf = (sample: Changed): Size =>
  sample.difference.kind === 'pixels'
    ? sample.difference.size
    : { width: Math.max(sample.difference.before.width, sample.difference.after.width), height: Math.max(sample.difference.before.height, sample.difference.after.height) };

export function cropOf(sample: Changed): Box {
  const size = sizeOf(sample);
  const whole = { x: 0, y: 0, ...size };
  if (sample.difference.kind === 'resized') return whole;
  const { box } = sample.difference;
  if (box.width * box.height * 2 >= size.width * size.height) return whole;
  const x = Math.max(0, box.x - MARGIN);
  const y = Math.max(0, box.y - MARGIN);
  return { x, y, width: Math.min(size.width, box.x + box.width + MARGIN) - x, height: Math.min(size.height, box.y + box.height + MARGIN) - y };
}

const shareChanged = (sample: Changed): number => {
  if (sample.difference.kind === 'resized') return 1;
  const { pixels, size } = sample.difference;
  return pixels / (size.width * size.height);
};

/** One pair per gallery first, so a sheet with room for six shows six places the change reached. */
export function pickPairs(changed: readonly Changed[], limit: number): Pair[] {
  const ranked = changed
    .map((sample) => ({ sample, crop: cropOf(sample) }))
    .sort((one, two) => shareChanged(two.sample) - shareChanged(one.sample));
  const reads = (pair: Pair): boolean => pair.crop.width >= MIN_WIDTH && pair.crop.width >= pair.crop.height * 1.3;
  const look = (pair: Pair): string => `${pair.crop.width}x${pair.crop.height}:${pair.sample.difference.kind === 'pixels' ? pair.sample.difference.pixels : 'resized'}`;
  const picked: Pair[] = [];
  const take = (pool: readonly Pair[], allow: (pair: Pair) => boolean): void => {
    for (const pair of pool) {
      if (picked.length >= limit) return;
      if (picked.includes(pair) || !allow(pair)) continue;
      picked.push(pair);
    }
  };
  take(ranked, (pair) => reads(pair) && !picked.some((other) => other.sample.gallery === pair.sample.gallery));
  take(ranked, (pair) => reads(pair) && !picked.some((other) => look(other) === look(pair)));
  take(ranked, () => true);
  return picked;
}

export async function renderSheet(browser: Browser, changed: readonly Changed[], limit: number): Promise<Buffer> {
  const context = await browser.newContext({ viewport: { width: 585, height: 400 }, deviceScaleFactor: 2 });
  try {
    const page = await context.newPage();
    const pairs = pickPairs(changed, limit).map(({ sample, crop }) => {
      const { difference } = sample;
      const size = sizeOf(sample);
      return {
        crop,
        before: { data: sample.before.toString('base64'), size: difference.kind === 'resized' ? difference.before : size },
        after: { data: sample.after.toString('base64'), size: difference.kind === 'resized' ? difference.after : size },
      };
    });
    await page.evaluate(
      (rows) => {
        const COLUMN = 274;
        const TALLEST = 130;
        const el = (style: string, parent: HTMLElement): HTMLElement => {
          const node = document.createElement('div');
          node.style.cssText = style;
          parent.append(node);
          return node;
        };
        document.body.style.cssText = 'margin:0;background:#000;width:585px;padding:22px 0 0;font:10px system-ui;color:#5a5a5a';
        rows.forEach((row, index) => {
          const scale = Math.min((COLUMN * 2) / row.crop.width, (TALLEST * 2) / row.crop.height, 1) / 2;
          const line = el('display:grid;grid-template-columns:274px 21px 274px;align-items:center;justify-items:center;margin:0 8px 22px', document.body);
          const side = (shot: { data: string; size: { width: number; height: number } }): void => {
            const width = Math.min(row.crop.width, shot.size.width - row.crop.x) * scale;
            const height = Math.min(row.crop.height, shot.size.height - row.crop.y) * scale;
            const frame = el(`width:${width}px;height:${height}px;background-repeat:no-repeat`, line);
            frame.style.backgroundImage = `url(data:image/png;base64,${shot.data})`;
            frame.style.backgroundSize = `${shot.size.width * scale}px ${shot.size.height * scale}px`;
            frame.style.backgroundPosition = `${-row.crop.x * scale}px ${-row.crop.y * scale}px`;
          };
          side(row.before);
          el('', line).textContent = String(index + 1);
          side(row.after);
        });
      },
      pairs,
    );
    return await page.screenshot({ fullPage: true });
  } finally {
    await context.close();
  }
}
