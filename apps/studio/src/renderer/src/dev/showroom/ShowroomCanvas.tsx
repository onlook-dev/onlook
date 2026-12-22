import { useEffect, useImperativeHandle, useRef, useState } from 'react';
import { HStack } from '@astryxdesign/core/Layout';
import { Text } from '@astryxdesign/core/Text';

interface View {
  x: number;
  y: number;
  scale: number;
}

interface Point {
  x: number;
  y: number;
}

const MARGIN = 32;
const HOME: View = { x: MARGIN, y: MARGIN, scale: 1 };
const SMALLEST = 0.1;
const LARGEST = 4;
const STEP = 1.25;

function zoomAbout(view: View, scale: number, at: Point): View {
  const next = Math.min(LARGEST, Math.max(SMALLEST, scale));
  const by = next / view.scale;
  return { scale: next, x: at.x - (at.x - view.x) * by, y: at.y - (at.y - view.y) * by };
}

/** WebKit reports a trackpad pinch as gesture events, where Chromium sends a wheel with ctrl held. */
type GestureEvent = Event & { scale: number; clientX: number; clientY: number };

const isTyping = (target: EventTarget | null): boolean =>
  target instanceof HTMLElement && (target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName));

const isInSample = (target: EventTarget | null): boolean => target instanceof Element && target.closest('[data-showroom-sample]') !== null;

export interface ShowroomCanvasHandle {
  /** Slide a story to the canvas's top corner, at the zoom the reader chose. */
  reveal: (story: string) => void;
}

export function ShowroomCanvas({ ref, start, children }: { ref?: React.Ref<ShowroomCanvasHandle>; start: number; children: React.ReactNode }): React.JSX.Element {
  const surface = useRef<HTMLDivElement>(null);
  const world = useRef<HTMLDivElement>(null);
  const [view, setView] = useState(HOME);
  const [isGliding, setIsGliding] = useState(false);

  useImperativeHandle(ref, () => ({
    reveal: (story) => {
      const target = document.getElementById(story);
      if (!world.current || !target) return;
      const from = world.current.getBoundingClientRect();
      const to = target.getBoundingClientRect();
      setIsGliding(true);
      setView((now) => ({ ...now, x: MARGIN - (to.left - from.left), y: MARGIN - (to.top - from.top) }));
    },
  }), []);

  useEffect(() => {
    const element = surface.current;
    if (!element) return;
    const pointOf = (event: { clientX: number; clientY: number }): Point => {
      const box = element.getBoundingClientRect();
      return { x: event.clientX - box.left, y: event.clientY - box.top };
    };
    const centre = (): Point => ({ x: element.clientWidth / 2, y: element.clientHeight / 2 });
    const onWheel = (event: WheelEvent): void => {
      event.preventDefault();
      setIsGliding(false);
      const at = pointOf(event);
      const { deltaX, deltaY } = event;
      if (event.ctrlKey || event.metaKey) setView((now) => zoomAbout(now, now.scale * Math.exp(-deltaY * 0.01), at));
      else setView((now) => ({ ...now, x: now.x - deltaX, y: now.y - deltaY }));
    };
    let pinched = 1;
    const onGestureStart = (event: Event): void => {
      event.preventDefault();
      setIsGliding(false);
      pinched = 1;
    };
    const onGestureChange = (event: Event): void => {
      event.preventDefault();
      const gesture = event as GestureEvent;
      const by = gesture.scale / pinched;
      pinched = gesture.scale;
      const at = pointOf(gesture);
      setView((now) => zoomAbout(now, now.scale * by, at));
    };
    const onKey = (event: KeyboardEvent): void => {
      if (event.metaKey || event.ctrlKey || event.altKey || isTyping(event.target)) return;
      if (event.key === '0') setView(HOME);
      else if (event.key === '=' || event.key === '+') setView((now) => zoomAbout(now, now.scale * STEP, centre()));
      else if (event.key === '-') setView((now) => zoomAbout(now, now.scale / STEP, centre()));
    };
    let dragged: Point | undefined;
    const onMouseDown = (event: MouseEvent): void => {
      if (!isInSample(event.target)) event.preventDefault();
    };
    const onPointerDown = (event: PointerEvent): void => {
      if (event.button !== 0 || isInSample(event.target)) return;
      element.setPointerCapture(event.pointerId);
      setIsGliding(false);
      dragged = { x: event.clientX, y: event.clientY };
    };
    const onPointerMove = (event: PointerEvent): void => {
      if (!dragged) return;
      const by = { x: event.clientX - dragged.x, y: event.clientY - dragged.y };
      dragged = { x: event.clientX, y: event.clientY };
      setView((now) => ({ ...now, x: now.x + by.x, y: now.y + by.y }));
    };
    const onPointerEnd = (): void => {
      dragged = undefined;
    };
    element.addEventListener('mousedown', onMouseDown);
    element.addEventListener('pointerdown', onPointerDown);
    element.addEventListener('pointermove', onPointerMove);
    element.addEventListener('pointerup', onPointerEnd);
    element.addEventListener('pointercancel', onPointerEnd);
    element.addEventListener('wheel', onWheel, { passive: false });
    element.addEventListener('gesturestart', onGestureStart);
    element.addEventListener('gesturechange', onGestureChange);
    window.addEventListener('keydown', onKey);
    return () => {
      element.removeEventListener('mousedown', onMouseDown);
      element.removeEventListener('pointerdown', onPointerDown);
      element.removeEventListener('pointermove', onPointerMove);
      element.removeEventListener('pointerup', onPointerEnd);
      element.removeEventListener('pointercancel', onPointerEnd);
      element.removeEventListener('wheel', onWheel);
      element.removeEventListener('gesturestart', onGestureStart);
      element.removeEventListener('gesturechange', onGestureChange);
      window.removeEventListener('keydown', onKey);
    };
  }, []);

  const step = (by: number): void => {
    const at = { x: (surface.current?.clientWidth ?? 0) / 2, y: (surface.current?.clientHeight ?? 0) / 2 };
    setView((now) => zoomAbout(now, now.scale * by, at));
  };

  return (
    /* clip, not hidden: a sample that scrolls a row into view would scroll a hidden box, and the surface with it. */
    <div style={{ position: 'fixed', insetBlock: 0, insetInlineEnd: 0, insetInlineStart: start, overflow: 'clip', background: 'var(--color-background-body)' }} data-testid="showroom-canvas">
      <style href="showroom-canvas" precedence="high">{LAYER_SCALE}</style>
      <div
        ref={surface}
        style={{ position: 'absolute', inset: 0, touchAction: 'none' }}
      >
        <div
          ref={world}
          data-testid="showroom-canvas-world"
          style={{
            position: 'absolute',
            insetBlockStart: 0,
            insetInlineStart: 0,
            width: 'max-content',
            /* A story that fills the window is held by this box instead, since it carries a transform. */
            minWidth: `calc(100% - ${MARGIN * 2}px)`,
            minHeight: `calc(100% - ${MARGIN * 2}px)`,
            transformOrigin: '0 0',
            transition: isGliding ? 'transform 180ms ease-out' : 'none',
            transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})`,
            '--showroom-canvas-scale': view.scale,
          } as React.CSSProperties}
        >
          {children}
        </div>
      </div>
      <HStack
        gap={0.5}
        vAlign="center"
        style={{
          position: 'absolute',
          insetBlockEnd: 'var(--spacing-4)',
          insetInlineEnd: 'var(--spacing-4)',
          padding: 'var(--spacing-1)',
          borderRadius: 'var(--radius-container)',
          border: '1px solid var(--color-border)',
          background: 'var(--color-background-body)',
        }}
      >
        <button type="button" aria-label="Zoom out" onClick={() => step(1 / STEP)} style={CONTROL}>
          <Text size="sm" color="secondary">−</Text>
        </button>
        <button type="button" aria-label="Back to 100%" onClick={() => setView(HOME)} style={{ ...CONTROL, minWidth: 52 }} data-testid="showroom-canvas-reset">
          <Text size="sm" color="primary">{`${Math.round(view.scale * 100)}%`}</Text>
        </button>
        <button type="button" aria-label="Zoom in" onClick={() => step(STEP)} style={CONTROL}>
          <Text size="sm" color="secondary">+</Text>
        </button>
      </HStack>
    </div>
  );
}

/** A tooltip or menu a sample holds open is drawn in the top layer, which no ancestor's transform reaches. */
const LAYER_SCALE = `[data-testid='showroom-canvas-world'] [popover] { zoom: var(--showroom-canvas-scale); }`;

const CONTROL: React.CSSProperties = {
  appearance: 'none',
  border: 0,
  margin: 0,
  minWidth: 28,
  padding: 'var(--spacing-1) var(--spacing-2)',
  font: 'inherit',
  background: 'transparent',
  color: 'inherit',
  cursor: 'pointer',
  textAlign: 'center',
  borderRadius: 'var(--radius-element)',
};
