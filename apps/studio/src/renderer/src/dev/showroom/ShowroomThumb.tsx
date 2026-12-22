import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { HStack } from '@astryxdesign/core/Layout';
import type { Gallery, Story } from './Showroom.js';

/** The room a story gets in its gallery, so a picture of it lays out as the story does there. */
export const STAGE_WIDTH = 720;
export const WIDE_STAGE_WIDTH = 1040;

/** A tooltip or menu a story holds open is drawn in the top layer, which no ancestor's transform reaches. */
const LAYER_SCALE = `[data-showroom-thumb] [popover] { zoom: var(--showroom-thumb-scale); }`;

interface Size {
  width: number;
  height: number;
}

function fit(room: Size, inset: number, sample: Size): { x: number; y: number; scale: number } {
  const inner = { width: room.width - inset * 2, height: room.height - inset * 2 };
  const scale = Math.min(1, inner.width / sample.width, inner.height / sample.height);
  return { x: inset + (inner.width - sample.width * scale) / 2, y: inset + (inner.height - sample.height * scale) / 2, scale };
}

/** A story mounted again and shrunk to fit a 4:3 box. */
export function ShowroomThumb({ gallery, story, inset }: { gallery: Gallery; story: Story; inset: number }): React.JSX.Element {
  const box = useRef<HTMLDivElement>(null);
  const sample = useRef<HTMLDivElement>(null);
  const [placement, setPlacement] = useState<{ x: number; y: number; scale: number }>();

  useLayoutEffect(() => {
    const place = (): void => {
      if (!box.current || !sample.current) return;
      const { offsetWidth: width, offsetHeight: height } = sample.current;
      if (width === 0 || height === 0) return;
      setPlacement(fit({ width: box.current.clientWidth, height: box.current.clientHeight }, inset, { width, height }));
    };
    place();
    const observer = new ResizeObserver(place);
    if (box.current) observer.observe(box.current);
    if (sample.current) observer.observe(sample.current);
    return () => observer.disconnect();
  }, [inset]);

  const stage = (
    <div
      style={{
        ...STAGE,
        display: 'flex',
        width: story.wide === true ? WIDE_STAGE_WIDTH : STAGE_WIDTH,
        transform: placement && `translate(${placement.x}px, ${placement.y}px) scale(${placement.scale})`,
        visibility: placement === undefined ? 'hidden' : 'visible',
        '--showroom-thumb-scale': placement?.scale ?? 1,
      } as React.CSSProperties}
    >
      <HStack ref={sample} gap={3} vAlign="center" style={{ flexWrap: 'wrap', ...(story.wide === true ? { flex: '1 1 auto' } : {}) }}>
        {story.render({ isIsolated: false })}
      </HStack>
    </div>
  );
  return (
    <div ref={box} inert data-showroom-thumb={story.id} style={BOX}>
      <style href="showroom-thumb" precedence="high">{LAYER_SCALE}</style>
      {gallery.frame ? gallery.frame(stage) : stage}
    </div>
  );
}

interface Copy extends Size {
  elements: HTMLElement;
  /** What the sample draws, within the room it was given: a pill in a column is the pill, not the column. */
  drawn: Size & { x: number; y: number };
}

function drawnIn(sample: HTMLElement): Copy['drawn'] {
  const whole = sample.getBoundingClientRect();
  const range = document.createRange();
  range.selectNodeContents(sample);
  const drawn = range.getBoundingClientRect();
  // The canvas scales its samples; offsetWidth is the size before that.
  const zoom = whole.width / sample.offsetWidth;
  if (drawn.width === 0 || drawn.height === 0) return { x: 0, y: 0, width: sample.offsetWidth, height: sample.offsetHeight };
  return { x: (drawn.left - whole.left) / zoom, y: (drawn.top - whole.top) / zoom, width: drawn.width / zoom, height: drawn.height / zoom };
}

/** Kept past the sample's own life, so the index still shows a story the page has since narrowed away from. */
const copies = new Map<string, Copy>();
const keyOf = (gallery: string, story: string): string => `${gallery}/${story}`;

function copyOf(gallery: string, story: string): Copy | undefined {
  const page = document.querySelector(`[data-testid="showroom-${CSS.escape(gallery)}"]`);
  const sample = page?.querySelector<HTMLElement>(`[data-showroom-sample="${CSS.escape(story)}"]`);
  if (!sample || sample.offsetWidth === 0 || sample.offsetHeight === 0) return copies.get(keyOf(gallery, story));
  const elements = sample.cloneNode(true) as HTMLElement;
  // A copy answers no lookup the page makes for the sample itself: not by id, test id or sample name.
  for (const each of [elements, ...elements.querySelectorAll<HTMLElement>('[id], [data-testid], [data-showroom-sample]')]) {
    if (!each.closest('svg')) each.removeAttribute('id');
    each.removeAttribute('data-testid');
    each.removeAttribute('data-showroom-sample');
  }
  const copy = { elements, width: sample.offsetWidth, height: sample.offsetHeight, drawn: drawnIn(sample) };
  copies.set(keyOf(gallery, story), copy);
  return copy;
}

/** Copies the samples on the page that the index has not pictured yet, before the page narrows and unmounts them. */
export function keepPictures(gallery: string, stories: readonly string[]): void {
  for (const story of stories) if (!copies.has(keyOf(gallery, story))) copyOf(gallery, story);
}

const SETTLE_MS = 600;

/**
 * A picture of a sample the page is showing, made from a copy of its elements once the box nears the window.
 * It mounts nothing: a second mount of a story could overwrite a fixture store the page's own sample reads.
 */
export function ShowroomPicture({ gallery, story, inset, style }: { gallery: string; story: string; inset: number; style?: React.CSSProperties }): React.JSX.Element {
  const box = useRef<HTMLDivElement>(null);
  const stage = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const room = box.current;
    const host = stage.current;
    if (!room || !host) return;
    const draw = (): void => {
      const copy = copyOf(gallery, story);
      if (!copy) return;
      host.style.width = `${copy.width}px`;
      host.style.height = `${copy.height}px`;
      const { x, y, scale } = fit({ width: room.clientWidth, height: room.clientHeight }, inset, copy.drawn);
      host.style.transform = `translate(${x - copy.drawn.x * scale}px, ${y - copy.drawn.y * scale}px) scale(${scale})`;
      host.replaceChildren(copy.elements);
    };
    let settled: number | undefined;
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return;
        draw();
        // Once more, for a sample that was still loading when the box first came into view.
        window.clearTimeout(settled);
        settled = window.setTimeout(draw, SETTLE_MS);
      },
      { rootMargin: '240px' },
    );
    observer.observe(room);
    return () => {
      observer.disconnect();
      window.clearTimeout(settled);
    };
  }, [gallery, story, inset]);

  return (
    <div ref={box} inert data-showroom-picture={story} style={{ ...BOX, ...style }}>
      <div ref={stage} style={STAGE} />
    </div>
  );
}

const BOX: React.CSSProperties = {
  position: 'relative',
  aspectRatio: '4 / 3',
  overflow: 'hidden',
  borderRadius: 'var(--radius-container)',
  border: '1px solid var(--color-border)',
  background: 'var(--color-background-surface)',
};

const STAGE: React.CSSProperties = {
  position: 'absolute',
  insetBlockStart: 0,
  insetInlineStart: 0,
  transformOrigin: '0 0',
};
