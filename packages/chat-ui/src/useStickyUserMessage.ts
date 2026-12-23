/** A hook, not `position: sticky` in CSS: plain sticky leaves EVERY passed prompt stuck and stacked, and one row at a time is a decision about scroll position that no selector expresses. */
/** The real `[data-role="user"]` row is pinned, never a copy of it. */

import { useEffect } from 'react';

/** The stacking is the point, not a defect to design out. */
const STUCK_GAP = 8;

/** A `top` offset, never padding: padding changes the row's height IN FLOW, and the resulting stick/reflow/un-stick fight is the reported jitter. */
const PIN_TOP = 8;

const SCRIM_RAMP = 40;

/** A passed prompt, or an import's running setup row (ONL-2961); `data-role` stays the harness's turn key, so the setup row carries its own mark. */
const PIN_ROWS = '[data-role="user"], [data-chat-pin]';

export interface StickyPlan {
  /** Row to pin, or -1 when no prompt has been passed. */
  pinned: number;
  /** `--stuck`, 0 to 1. */
  scrim: number;
  /** `translateY` for the pinned row, or null when the next prompt is not yet pushing it out. */
  lift: number | null;
  entrance: number | null;
}

/** Measurements in, decision out, so every read lands before the first write; `heightOf` runs once, for the pinned row only (ONL-2553). */
export function planStickyPass(
  tops: readonly number[],
  heightOf: (index: number) => number,
  replyTopOf?: (index: number) => number | undefined,
): StickyPlan {
  /* `<= PIN_TOP`, not 0: a 0 test leaves an 8px band where a row is pinned but not yet counted as passed. */
  let pinned = -1;
  for (let i = 0; i < tops.length; i++) {
    if ((tops[i] as number) <= PIN_TOP) pinned = i;
    else break;
  }
  if (pinned === -1) return { pinned, scrim: 0, lift: null, entrance: null };

  const replyTop = replyTopOf?.(pinned);
  let height: number | undefined;
  let entrance: number | null = null;
  let scrim: number;
  if (replyTop !== undefined) {
    height = heightOf(pinned);
    const gap = replyTop - (tops[pinned] as number) - height;
    const start = Math.min(PIN_TOP, gap);
    if (replyTop >= start) return { pinned: -1, scrim: 0, lift: null, entrance: null };
    const travel = start - replyTop;
    const distance = height + PIN_TOP;
    entrance = Math.min(0, travel - distance);
    scrim = Math.min(1, travel / distance);
  } else {
    const travel = PIN_TOP - (tops[pinned] as number);
    scrim = Math.min(1, Math.max(0, travel / SCRIM_RAMP));
  }

  const nextTop = tops[pinned + 1];
  if (nextTop === undefined) return { pinned, scrim, lift: null, entrance };
  const pinnedHeight = height ?? heightOf(pinned);
  const lift =
    nextTop < PIN_TOP + pinnedHeight + STUCK_GAP ? nextTop - STUCK_GAP - pinnedHeight - PIN_TOP : null;
  return { pinned, scrim, lift, entrance };
}

/* The app's stylesheet gives these their values; the pinned row sits under every other user row. */
const PINNED_ROW = 'var(--studio-layer-raised)';
const OTHER_ROW = 'var(--studio-layer-over)';

function clear(row: HTMLElement): void {
  row.style.position = '';
  row.style.top = '';
  row.style.zIndex = '';
  row.style.transform = '';
  row.style.removeProperty('--stuck');
  row.removeAttribute('data-stuck');
}

/** Inline values, never geometry: reading `style` costs no layout, and skipping an unchanged write keeps the pass off the critical path. */
function isCleared(row: HTMLElement): boolean {
  return row.style.position === '' && !row.hasAttribute('data-stuck');
}

/** A rail collapsed with `display: none` keeps this subtree mounted, and every read in an unrendered box answers 0: that pins the last unanswered prompt under a fully opaque scrim (ONL-3802). */
function hasLayoutBox(scroller: HTMLElement): boolean {
  return scroller.offsetWidth > 0 && scroller.offsetHeight > 0;
}

function unshiftedTop(row: HTMLElement, scroller: HTMLElement): number {
  let top = 0;
  let node: HTMLElement | null = row;
  while (node !== null && node !== scroller) {
    top += node.offsetTop;
    node = node.offsetParent as HTMLElement | null;
  }
  return top - (row.style.position === 'relative' ? Number.parseFloat(row.style.top) || 0 : 0);
}

function flowTop(row: HTMLElement, scroller: HTMLElement): number {
  if (row.style.position !== 'sticky') return unshiftedTop(row, scroller);
  const parent = row.parentElement;
  if (!parent) return unshiftedTop(row, scroller);
  const rowStyle = getComputedStyle(row);
  const parentStyle = getComputedStyle(parent);
  const gap = Number.parseFloat(parentStyle.rowGap) || 0;
  const previous = row.previousElementSibling;
  if (previous instanceof HTMLElement) {
    return unshiftedTop(previous, scroller) + previous.offsetHeight + gap
      + (Number.parseFloat(getComputedStyle(previous).marginBlockEnd) || 0)
      + (Number.parseFloat(rowStyle.marginBlockStart) || 0);
  }
  const next = row.nextElementSibling;
  if (next instanceof HTMLElement) {
    return unshiftedTop(next, scroller) - row.offsetHeight - gap
      - (Number.parseFloat(getComputedStyle(next).marginBlockStart) || 0)
      - (Number.parseFloat(rowStyle.marginBlockEnd) || 0);
  }
  return unshiftedTop(parent, scroller) + parent.clientTop
    + (Number.parseFloat(parentStyle.paddingBlockStart) || 0)
    + (Number.parseFloat(rowStyle.marginBlockStart) || 0);
}

/** A tapped task takes no height in flow and shows only while pinned (ONL-2899). */
function pinnedHeight(row: HTMLElement): number {
  return row.querySelector<HTMLElement>('.chat-suggestion-pin-body')?.offsetHeight ?? row.offsetHeight;
}

function observeTranscriptRows(scroller: HTMLElement, observer: ResizeObserver, observed: Set<Element>): Set<Element> {
  const transcript = scroller.querySelector('[data-testid="chat-transcript"]');
  const inner = transcript?.firstElementChild;
  const containers = new Set([scroller, ...Array.from(scroller.children), ...(transcript ? [transcript] : []), ...(inner ? [inner] : [])]);
  const targets = new Set([...containers, ...Array.from(inner?.children ?? [])]);
  for (const target of observed) {
    if (targets.has(target)) continue;
    observer.unobserve(target);
    observed.delete(target);
  }
  for (const target of targets) {
    if (observed.has(target)) continue;
    observer.observe(target);
    observed.add(target);
  }
  return containers;
}

export function useStickyUserMessage(scrollerRef: React.RefObject<HTMLDivElement | null>): void {
  useEffect(() => {
    const scroller = scrollerRef.current;
    if (!scroller) return;
    let layout: { phase: 'dirty' | 'measured'; row: HTMLElement | undefined; top: number; replyTop: number | undefined } = {
      phase: 'dirty', row: undefined, top: 0, replyTop: undefined,
    };

    function invalidateLayout(): void {
      layout = { ...layout, phase: 'dirty' };
    }

    function apply(): void {
      if (!scroller) return;
      /* The pass holds its last decision until it can measure again; the box coming back wakes the observer below. */
      if (!hasLayoutBox(scroller)) return;
      const rows = Array.from(scroller.querySelectorAll<HTMLElement>(PIN_ROWS));
      if (rows.length === 0) return;

      const scrollTop = scroller.scrollTop;
      const tops = rows.map((row) => (row === layout.row && layout.phase === 'measured' ? layout.top : flowTop(row, scroller)) - scrollTop);
      let candidate = -1;
      let replyTop: number | undefined;
      const plan = planStickyPass(tops, (index) => pinnedHeight(rows[index] as HTMLElement), (index) => {
        candidate = index;
        const row = rows[index] as HTMLElement;
        if (layout.phase === 'measured' && row === layout.row) {
          replyTop = layout.replyTop;
          return replyTop === undefined ? undefined : replyTop - scrollTop;
        }
        if (!row.matches('[data-role="user"]:not([data-origin="suggestion"])')) return undefined;
        const reply = row.nextElementSibling;
        replyTop = reply instanceof HTMLElement && reply.matches('[data-role="assistant"]')
          ? flowTop(reply, scroller)
          : undefined;
        return replyTop === undefined ? undefined : replyTop - scrollTop;
      });
      layout = {
        phase: 'measured', row: rows[candidate], replyTop,
        top: candidate === -1 ? 0 : (tops[candidate] as number) + scrollTop,
      };

      for (let i = 0; i < rows.length; i++) {
        const row = rows[i] as HTMLElement;
        if (i !== plan.pinned) {
          if (plan.pinned === -1) {
            if (!isCleared(row)) clear(row);
            continue;
          }
          if (row.hasAttribute('data-stuck')) clear(row);
          /* The pinned row at 1 and every other user row at 2 is what keeps the scrim off the next prompt. */
          if (row.style.position !== 'relative') row.style.position = 'relative';
          if (row.style.zIndex !== OTHER_ROW) row.style.zIndex = OTHER_ROW;
          continue;
        }
        const offset = Math.min(plan.entrance ?? 0, plan.lift ?? 0);
        const position = offset === 0 ? 'sticky' : 'relative';
        const top = offset === 0 ? `${String(PIN_TOP)}px` : `${String(offset + PIN_TOP - (tops[i] as number))}px`;
        if (row.style.position !== position) row.style.position = position;
        if (row.style.top !== top) row.style.top = top;
        if (row.style.zIndex !== PINNED_ROW) row.style.zIndex = PINNED_ROW;
        if (!row.hasAttribute('data-stuck')) row.setAttribute('data-stuck', 'true');
        // A DOM write, so scrolling never re-renders the transcript.
        const scrim = String(plan.scrim);
        if (row.style.getPropertyValue('--stuck') !== scrim) row.style.setProperty('--stuck', scrim);
      }
    }

    // Many scroll events land in one frame; the rAF merges them and still runs before that frame paints (ONL-2553).
    let pass: { phase: 'idle' } | { phase: 'scheduled'; frame: number } | { phase: 'disposed' } = { phase: 'idle' };
    const schedule = (): void => {
      if (pass.phase !== 'idle') return;
      const frame = requestAnimationFrame(() => {
        if (pass.phase !== 'scheduled' || pass.frame !== frame) return;
        pass = { phase: 'idle' };
        apply();
      });
      pass = { phase: 'scheduled', frame };
    };
    // A resize callback already runs once per frame, after layout and before paint, so deferring it to a rAF would paint one frame on the old pin (ONL-2553).
    const applyNow = (): void => {
      if (pass.phase === 'disposed') return;
      if (pass.phase === 'scheduled') cancelAnimationFrame(pass.frame);
      pass = { phase: 'idle' };
      apply();
    };

    const dispose = (): void => {
      if (pass.phase === 'scheduled') cancelAnimationFrame(pass.frame);
      pass = { phase: 'disposed' };
    };

    // The scrim's containing block, and where the offsetParent walk every measurement depends on has to end.
    scroller.style.position = 'relative';

    apply();
    // The transcript changes height without scrolling — a streaming reply, a tool group expanding — and that moves the rows this measures.
    // Native, not Astryx's shared `observeResize`: it keys one callback per element, and `useTranscriptFollow` observes this same scroller and children, so one registration would drop the other's (ONL-2650).
    const widths = new WeakMap<Element, number>();
    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        if (containers.has(entry.target)) {
          const width = entry.contentRect.width;
          if (widths.get(entry.target) !== width) invalidateLayout();
          widths.set(entry.target, width);
        } else if (layout.row && (entry.target === layout.row || entry.target === layout.row.nextElementSibling || (entry.target.compareDocumentPosition(layout.row) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0)) {
          invalidateLayout();
        }
      }
      applyNow();
    });
    const observed = new Set<Element>();
    let containers = observeTranscriptRows(scroller, observer, observed);
    const mutations = new MutationObserver((records) => {
      const membershipChanged = records.some(record => record.type === 'childList' && containers.has(record.target as Element));
      const stylesChanged = records.some(record => {
        if (record.type !== 'attributes' || !observed.has(record.target as Element)) return false;
        const target = record.target as Element;
        return !(target.matches(PIN_ROWS) && (record.attributeName === 'style' || record.attributeName === 'data-stuck'));
      });
      if (!membershipChanged && !stylesChanged) return;
      if (membershipChanged) containers = observeTranscriptRows(scroller, observer, observed);
      invalidateLayout();
      schedule();
    });
    mutations.observe(scroller, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'style', 'hidden', 'open', 'data-state', 'data-chat-pin', 'data-role'] });
    scroller.addEventListener('scroll', schedule, { passive: true });

    return () => {
      dispose();
      scroller.removeEventListener('scroll', schedule);
      observer.disconnect();
      mutations.disconnect();
      for (const row of Array.from(
        scroller.querySelectorAll<HTMLElement>(PIN_ROWS),
      )) {
        clear(row);
      }
    };
  }, [scrollerRef]);
}
