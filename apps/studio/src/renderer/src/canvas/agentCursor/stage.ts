import type { OutsideAgentChange, OutsideAgentGesture } from '@studio/events';
import { diffShown, grabOffset, holdSheet, type Hold, type Shown, type ShownChange } from './changes.js';
import { carriedShare, dragPath, slideShare, type Drag, type Hand } from './drag.js';
import { pathAt, planPath, type Box, type Point, type Segment } from './motion.js';

export const BRACE_LIMIT_MS = 3_000;
export const SHUTTER_WAIT_MAX_MS = 2_500;
const GHOST_MS = 220;
const APPEAR_MS = 200;
const SLIDE_MS = 450;
const MARQUEE_MS = 450;
const GHOST_LEAD_MS = 60;
const GHOST_WAIT_MAX_MS = 1_200;

/** A box drawn over the canvas, in canvas units. */
export interface Mark {
  place: (box: Box) => void;
  opacity: (value: number) => void;
  scale: (value: number) => void;
  remove: () => void;
}

type ShownPages = ReadonlyMap<string, ReadonlyMap<string, Shown>>;

export interface StageDeps {
  /** Every page's objects, now. */
  pages: () => ShownPages;
  /** The page the person sees. */
  page: () => string | undefined;
  writeHolds: (css: string) => void;
  ghost: (box: Box) => Mark;
  marquee: (box: Box) => Mark;
  /** The cursor as a hand that can carry something, or null while none shows on this page. */
  hand: (seed: number) => Hand | null;
  /** When the cursor's current travel ends. */
  handFreeAt: () => number;
  /** A capture's ring on a Frame. */
  shutter: (nodeId: string, seq: number) => void;
  /** The cursor plays `path`; once done, it rests on `after`. */
  play: (path: Segment[], after: string | null) => void;
  chromeAbove: (id: string) => number;
  reduced: () => boolean;
  now: () => number;
  frame: (step: () => void) => number;
  cancel: (handle: number) => void;
  timer: (run: () => void, ms: number) => unknown;
  clearTimer: (handle: unknown) => void;
}

interface Glide {
  items: { id: string; back: Point }[];
  grab: Point;
  drop: Point;
  drag: Drag | null;
  startedAt: number;
}

interface Ghost {
  mark: Mark;
  fadeAt: number | null;
}

interface Appear {
  id: string;
  box: Box;
  marquee: { mark: Mark; drag: Drag } | null;
  /** When the fade-in starts. */
  showAt: number;
}

interface Brace {
  seq: number;
  change: OutsideAgentChange;
  /** The change plays with the cursor as its hand. */
  cursor: boolean;
  before: ShownPages;
  /** The page `seen` was read on. */
  page: string | undefined;
  seen: ShownChange;
  landed: { nodeId: string | null } | null;
  /** Where things stood once the change was seen and played; nothing new is held after it. */
  settled: { page: string | undefined; at: ReadonlyMap<string, Shown> } | null;
  limit: unknown;
}

const NONE: ReadonlyMap<string, Shown> = new Map();
const nothingSeen = (seen: ShownChange): boolean => seen.moved.length + seen.gone.length + seen.added.length === 0;
const samePlace = (a: Shown, b: Shown): boolean => a.at.x === b.at.x && a.at.y === b.at.y;

export interface GestureStage {
  gesture: (gesture: OutsideAgentGesture) => void;
  /** The canvas document, or the page the person sees, changed. */
  canvasChanged: () => void;
  dispose: () => void;
}

export function createGestureStage(deps: StageDeps): GestureStage {
  let brace: Brace | null = null;
  let shutterWait: unknown = null;
  const holds = new Map<string, Hold>();
  const ghosts = new Map<string, Ghost>();
  let glide: Glide | null = null;
  const appears = new Map<string, Appear>();
  let handle = 0;

  const write = (): void => deps.writeHolds(holdSheet(holds));

  const finish = (): void => {
    if (handle !== 0) deps.cancel(handle);
    handle = 0;
    if (brace !== null) deps.clearTimer(brace.limit);
    brace = null;
    holds.clear();
    for (const ghost of ghosts.values()) ghost.mark.remove();
    ghosts.clear();
    for (const appear of appears.values()) appear.marquee?.mark.remove();
    appears.clear();
    glide = null;
    write();
  };

  const step = (): void => {
    handle = 0;
    const now = deps.now();
    let busy = false;
    if (glide !== null) {
      const g = glide;
      g.items.forEach((item, index) => {
        let share: number;
        if (g.drag === null) share = now < g.startedAt + SLIDE_MS ? slideShare(g.startedAt, SLIDE_MS, now) : 0;
        else if (index === 0 && now >= g.drag.dragStart && now < g.drag.dragEnd) {
          const pos = pathAt(g.drag.path, now).pos;
          holds.set(item.id, { translate: { x: pos.x - g.drop.x, y: pos.y - g.drop.y } });
          return;
        } else share = carriedShare(g.drag, now, g.grab, g.drop);
        if (share <= 0) holds.delete(item.id);
        else holds.set(item.id, { translate: { x: item.back.x * share, y: item.back.y * share } });
      });
      const end = g.drag === null ? g.startedAt + SLIDE_MS : g.drag.dragEnd;
      if (now < end) busy = true;
      else {
        for (const item of g.items) holds.delete(item.id);
        glide = null;
      }
    }
    for (const [id, ghost] of ghosts) {
      if (ghost.fadeAt === null) continue;
      const t = (now - ghost.fadeAt) / GHOST_MS;
      if (t >= 1) {
        ghost.mark.remove();
        ghosts.delete(id);
        continue;
      }
      busy = true;
      const eased = Math.max(0, t) ** 2;
      ghost.mark.opacity(1 - eased);
      if (!deps.reduced()) ghost.mark.scale(1 - 0.02 * eased);
    }
    for (const [id, appear] of appears) {
      if (appear.marquee !== null) {
        const { mark, drag } = appear.marquee;
        if (now < drag.dragStart) mark.opacity(0);
        else if (now < drag.dragEnd) {
          const pos = pathAt(drag.path, now).pos;
          mark.opacity(1);
          mark.place({ x: appear.box.x, y: appear.box.y, width: Math.max(0, pos.x - appear.box.x), height: Math.max(0, pos.y - appear.box.y) });
        } else {
          mark.place(appear.box);
          mark.opacity(1 - Math.min(1, (now - drag.dragEnd) / APPEAR_MS));
        }
      }
      const t = (now - appear.showAt) / APPEAR_MS;
      if (t >= 1) {
        holds.delete(id);
        appear.marquee?.mark.remove();
        appears.delete(id);
        continue;
      }
      busy = true;
      holds.set(id, { opacity: t <= 0 ? 0 : 1 - (1 - t) ** 3 });
    }
    write();
    if (busy) handle = deps.frame(step);
    else if (brace?.settled != null) finish();
  };

  const wake = (): void => {
    if (handle === 0) handle = deps.frame(step);
  };

  const onPage = (page: string | undefined, pages: ShownPages = deps.pages()): ReadonlyMap<string, Shown> => (page === undefined ? NONE : pages.get(page) ?? NONE);

  const dropGhost = (id: string): void => {
    ghosts.get(id)?.mark.remove();
    ghosts.delete(id);
  };

  /** Until the change has played, the holds are exactly what the change did on the page the person sees, from the frame it arrives in. */
  const hold = (b: Brace): void => {
    const page = deps.page();
    const seen = diffShown(onPage(page, b.before), onPage(page));
    holds.clear();
    if (b.change === 'move') for (const moved of seen.moved) holds.set(moved.id, { translate: moved.back });
    if (b.change === 'draw' || b.change === 'appear') for (const added of seen.added) holds.set(added.id, { opacity: 0 });
    const gone = new Set(b.change === 'remove' ? seen.gone.map((g) => g.id) : []);
    for (const id of [...ghosts.keys()]) if (!gone.has(id)) dropGhost(id);
    for (const g of seen.gone) {
      if (!gone.has(g.id) || ghosts.has(g.id)) continue;
      const mark = deps.ghost(g.outer);
      mark.opacity(1);
      ghosts.set(g.id, { mark, fadeAt: null });
    }
    b.page = page;
    b.seen = seen;
    write();
  };

  /** After the change has played, the canvas is the person's again: whatever moves an object out of its settled place, or turns the page, lets go of it. */
  const yieldTo = (settled: NonNullable<Brace['settled']>): void => {
    if (deps.page() !== settled.page) {
      finish();
      return;
    }
    const now = onPage(settled.page);
    const moved = (id: string): boolean => {
      const was = settled.at.get(id);
      const is = now.get(id);
      return was === undefined || is === undefined || !samePlace(was, is);
    };
    for (const id of [...holds.keys()]) if (moved(id)) holds.delete(id);
    if (glide !== null) glide.items = glide.items.filter((item) => !moved(item.id));
    for (const [id, appear] of [...appears]) {
      if (!moved(id)) continue;
      appear.marquee?.mark.remove();
      appears.delete(id);
    }
    for (const id of [...ghosts.keys()]) if (now.has(id)) dropGhost(id);
    write();
  };

  const settle = (b: Brace): void => {
    b.settled = { page: b.page, at: onPage(b.page) };
    play(b, b.landed?.nodeId ?? null);
  };

  const play = (b: Brace, nodeId: string | null): void => {
    const now = deps.now();
    const reduced = deps.reduced();
    const seen = b.seen;
    if (b.change === 'move') {
      if (reduced || seen.moved.length === 0) {
        for (const moved of seen.moved) holds.delete(moved.id);
        write();
        wake();
        return;
      }
      const leadMove = seen.moved.find((m) => m.id === nodeId) ?? seen.moved[0]!;
      const offset = grabOffset(leadMove.from, deps.chromeAbove(leadMove.id));
      const grab = { x: leadMove.from.x + offset.x, y: leadMove.from.y + offset.y };
      const drop = { x: leadMove.to.x + offset.x, y: leadMove.to.y + offset.y };
      const hand = b.cursor ? deps.hand(b.seq) : null;
      const drag = hand === null ? null : dragPath(hand, grab, drop);
      if (drag !== null) deps.play(drag.path, leadMove.id);
      glide = { items: [leadMove, ...seen.moved.filter((m) => m !== leadMove)].map((m) => ({ id: m.id, back: m.back })), grab, drop, drag, startedAt: now };
      wake();
      return;
    }
    if (b.change === 'remove') {
      const waitFor = Math.min(GHOST_WAIT_MAX_MS, Math.max(0, deps.handFreeAt() - now - GHOST_LEAD_MS));
      for (const ghost of ghosts.values()) ghost.fadeAt = now + waitFor;
      wake();
      return;
    }
    const lead = nodeId === null ? seen.added[0] : seen.added.find((a) => a.id === nodeId);
    for (const added of seen.added) {
      let marquee: Appear['marquee'] = null;
      const hand = b.change === 'draw' && b.cursor && added === lead && !reduced ? deps.hand(b.seq) : null;
      if (hand !== null) {
        const box = added.outer;
        const drag = dragPath(hand, { x: box.x, y: box.y }, { x: box.x + box.width, y: box.y + box.height }, MARQUEE_MS);
        const corner = drag.path.at(-1)!.to;
        const settle = planPath(corner, { x: 0, y: 0 }, { x: box.x + box.width * 0.62, y: box.y + box.height * 0.55 }, { zoom: hand.zoom, targetSize: 200, now: drag.dragEnd + APPEAR_MS, seed: b.seq + 3 });
        deps.play([...drag.path, ...settle], added.id);
        marquee = { mark: deps.marquee({ ...box, width: 0, height: 0 }), drag };
        marquee.mark.opacity(0);
      }
      appears.set(added.id, { id: added.id, box: added.outer, marquee, showAt: marquee === null ? now : marquee.drag.dragEnd });
    }
    wake();
  };

  return {
    gesture(gesture) {
      if (gesture.kind === 'shutter') {
        if (shutterWait !== null) deps.clearTimer(shutterWait);
        const { nodeId, seq } = gesture;
        shutterWait = deps.timer(() => {
          shutterWait = null;
          deps.shutter(nodeId, seq);
        }, Math.min(SHUTTER_WAIT_MAX_MS, Math.max(0, deps.handFreeAt() - deps.now())));
        return;
      }
      if (gesture.kind === 'brace') {
        finish();
        const b: Brace = { seq: gesture.seq, change: gesture.change, cursor: gesture.cursor !== false, before: deps.pages(), page: deps.page(), seen: { moved: [], gone: [], added: [] }, landed: null, settled: null, limit: null };
        b.limit = deps.timer(() => {
          if (brace === b) finish();
        }, BRACE_LIMIT_MS);
        brace = b;
        return;
      }
      if (gesture.kind !== 'land' || brace === null || brace.seq !== gesture.seq) return;
      if (!gesture.ok) {
        finish();
        return;
      }
      brace.landed = { nodeId: gesture.nodeId };
      hold(brace);
      if (!nothingSeen(brace.seen)) settle(brace);
    },
    canvasChanged() {
      if (brace === null) return;
      if (brace.settled !== null) {
        yieldTo(brace.settled);
        return;
      }
      hold(brace);
      if (brace.landed !== null && !nothingSeen(brace.seen)) settle(brace);
    },
    dispose() {
      finish();
      if (shutterWait !== null) deps.clearTimer(shutterWait);
    },
  };
}
