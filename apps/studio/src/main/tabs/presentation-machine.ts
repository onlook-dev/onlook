import type { Owned, Tab } from './tab.js';
import { frameFor } from './view-frame.js';

/** `held` and `waiting` are off screen; `loading` was handed over past the present deadline and is still watched (ONL-3121, ONL-3528). */
export type FirstPaintPhase =
  | { readonly kind: 'held' }
  | { readonly kind: 'waiting' | 'loading'; readonly run: number };

/** The prewarm queue's turn, independent of its view's frame (ONL-3153). */
export interface WarmPhase {
  readonly run: number;
  readonly turn: 'held' | 'passed';
}

/** `covering`: the outgoing view is over the incoming Tab. `settling`: the incoming Tab is what the user sees, and its frame is still watched (ONL-3121, ONL-3528). */
export type CoverPhase =
  | { readonly kind: 'none' }
  | { readonly kind: 'covering' | 'settling'; readonly tabId: string; readonly run: number };

/** One deadline at a time, for the Tab the user picked to reach the screen (ONL-3121). */
export type DeadlinePhase =
  | { readonly kind: 'idle' }
  | { readonly kind: 'armed'; readonly tabId: string; readonly run: number };

export type FirstPaintEvent =
  | { type: 'held-back' | 'handed-over' | 'view-discarded'; tab: Tab }
  | { type: 'watch-started' | 'ui-ready' | 'navigated' | 'overdue' | 'given-up' | 'first-painted' | 'view-gone'; tab: Tab; run: number };

export type FrameEvent = { type: 'frame-drawn' | 'frame-resized'; tab: Tab };

export type CoverEvent =
  | { type: 'cover-raised' | 'cover-behind'; tabId: string; run: number }
  | { type: 'cover-frame-due' | 'cover-painted'; run: number }
  | { type: 'cover-handed-over' | 'cover-dropped' };

export type DeadlineEvent =
  | { type: 'deadline-armed'; tabId: string; run: number }
  | { type: 'deadline-elapsed'; run: number }
  | { type: 'deadline-cleared' };

export type ShownEvent = { type: 'shown' | 'forgotten'; tabId: string };

export type WarmEvent =
  | { type: 'warm-started' | 'warm-ready' | 'warm-primed' | 'warm-overdue' | 'warm-view-gone'; tab: Tab; run: number }
  | { type: 'warm-ended'; tab: Tab };

export type FailureEvent = { type: 'paint-failed' | 'paint-recovered'; tab: Tab };

export type PresentationEvent = FirstPaintEvent | FrameEvent | CoverEvent | DeadlineEvent | ShownEvent | WarmEvent | FailureEvent;

/** `moved` and `stayed` were taken; `stale` answered for a run no longer in force and `refused` is not a step this phase can take, and both are dropped and reported. */
export type Verdict = 'moved' | 'stayed' | 'stale' | 'refused';

export interface PresentationRefusal {
  event: PresentationEvent['type'];
  phase: string;
  tabId?: string;
}

const STALE = 'stale';
const REFUSED = 'refused';
type Dropped = typeof STALE | typeof REFUSED;

const NO_COVER: CoverPhase = { kind: 'none' };
const IDLE: DeadlinePhase = { kind: 'idle' };

/** Held off screen until its first frame (ONL-2318). */
export function awaitsFirstPaint(tab: { readonly firstPaint?: FirstPaintPhase | undefined }): boolean {
  return tab.firstPaint?.kind === 'held' || tab.firstPaint?.kind === 'waiting';
}

/** A first-paint watch is live and the Tab can still be asked for its frame. */
export function isWatched(tab: { readonly firstPaint?: FirstPaintPhase | undefined }): boolean {
  const kind = tab.firstPaint?.kind;
  return kind === 'waiting' || kind === 'loading';
}

/** Its last frame is the one its view would show now, so raising it needs no capture first (ONL-3528). */
export function hasFrameToShow(tab: Pick<Tab, 'view'>): boolean {
  return tab.view !== undefined && frameFor(tab.view).drawable;
}

export function firstPaintStep(phase: FirstPaintPhase | undefined, event: FirstPaintEvent): FirstPaintPhase | undefined | Dropped {
  switch (event.type) {
    case 'held-back':
      return phase === undefined ? { kind: 'held' } : REFUSED;
    case 'watch-started':
      return phase?.kind === 'held' ? { kind: 'waiting', run: event.run } : REFUSED;
    case 'handed-over':
      if (phase === undefined || phase.kind === 'loading') return phase;
      // Nothing is watching a Tab still only held back, so there is nothing left to wait for.
      return phase.kind === 'held' ? undefined : { kind: 'loading', run: phase.run };
    case 'view-discarded':
      // The view takes its watch with it: whatever that view answers later belongs to a run that is over.
      return undefined;
    case 'ui-ready':
    case 'navigated':
    case 'overdue':
    case 'given-up':
    case 'first-painted':
    case 'view-gone':
      if (phase === undefined || phase.kind === 'held' || phase.run !== event.run) return STALE;
      return watchedStep(phase, event.type);
    default: {
      const unreached: never = event;
      throw new Error(`unhandled first-paint event ${(unreached as { type: string }).type}`);
    }
  }
}

type Watched = Exclude<FirstPaintPhase, { kind: 'held' }>;

function watchedStep(phase: Watched, type: 'ui-ready' | 'navigated' | 'overdue' | 'given-up' | 'first-painted' | 'view-gone'): FirstPaintPhase | undefined | Dropped {
  switch (type) {
    case 'ui-ready':
    case 'navigated':
      return phase;
    case 'overdue':
      return phase;
    case 'given-up':
    case 'first-painted':
    case 'view-gone':
      return undefined;
    default: {
      const unreached: never = type;
      throw new Error(`unhandled first-paint event ${String(unreached)}`);
    }
  }
}

export function coverStep(phase: CoverPhase, event: CoverEvent): CoverPhase | Dropped {
  switch (event.type) {
    case 'cover-raised':
      return phase.kind === 'none' ? { kind: 'covering', tabId: event.tabId, run: event.run } : REFUSED;
    // The Tab went on screen from the frame it already held, so the wait starts where a cover ends.
    case 'cover-behind':
      return phase.kind === 'none' ? { kind: 'settling', tabId: event.tabId, run: event.run } : REFUSED;
    case 'cover-handed-over':
      if (phase.kind === 'none') return REFUSED;
      return phase.kind === 'covering' ? { kind: 'settling', tabId: phase.tabId, run: phase.run } : phase;
    case 'cover-dropped':
      return phase.kind === 'none' ? phase : NO_COVER;
    case 'cover-frame-due':
      return phase.kind === 'none' || phase.run !== event.run ? STALE : phase;
    case 'cover-painted':
      return phase.kind === 'none' || phase.run !== event.run ? STALE : NO_COVER;
    default: {
      const unreached: never = event;
      throw new Error(`unhandled cover event ${(unreached as { type: string }).type}`);
    }
  }
}

export function deadlineStep(phase: DeadlinePhase, event: DeadlineEvent): DeadlinePhase | Dropped {
  switch (event.type) {
    case 'deadline-armed':
      return phase.kind === 'idle' ? { kind: 'armed', tabId: event.tabId, run: event.run } : REFUSED;
    case 'deadline-cleared':
      return phase.kind === 'idle' ? phase : IDLE;
    case 'deadline-elapsed':
      return phase.kind === 'idle' || phase.run !== event.run ? STALE : IDLE;
    default: {
      const unreached: never = event;
      throw new Error(`unhandled deadline event ${(unreached as { type: string }).type}`);
    }
  }
}

export function warmStep(phase: WarmPhase | undefined, event: WarmEvent): WarmPhase | undefined | Dropped {
  if (event.type === 'warm-ended') return undefined;
  if (event.type === 'warm-started') return phase === undefined ? { run: event.run, turn: 'held' } : REFUSED;
  if (phase === undefined || phase.run !== event.run) return STALE;
  const type = event.type;
  const frame = event.tab.view === undefined ? undefined : frameFor(event.tab.view);
  switch (type) {
    case 'warm-ready':
      if (frame === undefined || frame.ready) return REFUSED;
      frame.dispatch('ready');
      return { ...phase };
    case 'warm-primed':
      if (frame === undefined || !frame.ready || frame.drawable) return REFUSED;
      frame.dispatch('drawn');
      return { ...phase, turn: 'passed' };
    case 'warm-overdue':
      return frame?.drawable || phase.turn === 'passed' ? REFUSED : { ...phase, turn: 'passed' };
    case 'warm-view-gone':
      return undefined;
    default: {
      const unreached: never = type;
      throw new Error(`unhandled warm event ${String(unreached)}`);
    }
  }
}

type Phases = Owned<'firstPaint' | 'warming'>;

const phasesOf = (tab: Tab): Phases => tab as Phases;

export class PresentationMachine {
  private shownId: string | undefined;
  private coverPhase: CoverPhase = NO_COVER;
  private deadlinePhase: DeadlinePhase = IDLE;
  private runs = 0;
  private readonly refused: (refusal: PresentationRefusal) => void;

  constructor(refused: (refusal: PresentationRefusal) => void) {
    this.refused = refused;
  }

  /** ⚠️ The Tab whose view is ON SCREEN, which is not the selected one while that is held back. */
  get shown(): string | undefined {
    return this.shownId;
  }

  get cover(): CoverPhase {
    return this.coverPhase;
  }

  get deadline(): DeadlinePhase {
    return this.deadlinePhase;
  }

  /** The number an operation's later answers must hand back. */
  nextRun(): number {
    this.runs += 1;
    return this.runs;
  }

  dispatch(event: PresentationEvent): Verdict {
    switch (event.type) {
      case 'held-back':
      case 'watch-started':
      case 'ui-ready':
      case 'navigated':
      case 'handed-over':
      case 'overdue':
      case 'given-up':
      case 'first-painted':
      case 'view-gone':
      case 'view-discarded': {
        const phase = event.tab.firstPaint;
        const next = firstPaintStep(phase, event);
        if (next === STALE || next === REFUSED) return this.dropped(next, event.type, phase?.kind ?? 'none', event.tab.id);
        if ((event.type === 'ui-ready' || event.type === 'navigated') && event.tab.view !== undefined) {
          const frame = frameFor(event.tab.view);
          const previous = frame.ready;
          frame.dispatch(event.type === 'ui-ready' ? 'ready' : 'navigated');
          return frame.ready === previous ? 'stayed' : 'moved';
        }
        if (next === phase) return 'stayed';
        if (next === undefined) delete phasesOf(event.tab).firstPaint;
        else phasesOf(event.tab).firstPaint = next;
        return 'moved';
      }
      case 'frame-drawn':
      case 'frame-resized': {
        if (event.tab.view === undefined) return 'stayed';
        const frame = frameFor(event.tab.view);
        const previous = frame.picture.kind;
        frame.dispatch(event.type === 'frame-drawn' ? 'drawn' : 'resized');
        return previous === frame.picture.kind ? 'stayed' : 'moved';
      }
      case 'cover-raised':
      case 'cover-behind':
      case 'cover-handed-over':
      case 'cover-frame-due':
      case 'cover-painted':
      case 'cover-dropped': {
        const next = coverStep(this.coverPhase, event);
        if (next === STALE || next === REFUSED) return this.dropped(next, event.type, this.coverPhase.kind);
        if (next === this.coverPhase) return 'stayed';
        this.coverPhase = next;
        return 'moved';
      }
      case 'deadline-armed':
      case 'deadline-cleared':
      case 'deadline-elapsed': {
        const next = deadlineStep(this.deadlinePhase, event);
        if (next === STALE || next === REFUSED) return this.dropped(next, event.type, this.deadlinePhase.kind);
        if (next === this.deadlinePhase) return 'stayed';
        this.deadlinePhase = next;
        return 'moved';
      }
      case 'shown':
        if (this.shownId === event.tabId) return 'stayed';
        this.shownId = event.tabId;
        return 'moved';
      case 'forgotten':
        if (this.shownId !== event.tabId) return 'stayed';
        this.shownId = undefined;
        return 'moved';
      case 'warm-started':
      case 'warm-ready':
      case 'warm-primed':
      case 'warm-overdue':
      case 'warm-view-gone':
      case 'warm-ended': {
        const phase = event.tab.warming;
        const next = warmStep(phase, event);
        if (next === STALE || next === REFUSED) return this.dropped(next, event.type, phase === undefined ? 'none' : `turn ${phase.turn}`, event.tab.id);
        if (next === phase) return 'stayed';
        if (next === undefined) delete phasesOf(event.tab).warming;
        else phasesOf(event.tab).warming = next;
        return 'moved';
      }
      case 'paint-failed':
        if (event.tab.view === undefined || frameFor(event.tab.view).failed || frameFor(event.tab.view).drawable) return 'stayed';
        frameFor(event.tab.view).dispatch('failed');
        return 'moved';
      case 'paint-recovered':
        if (event.tab.view === undefined || !frameFor(event.tab.view).failed) return 'stayed';
        frameFor(event.tab.view).dispatch('recovered');
        return 'moved';
      default: {
        const unreached: never = event;
        throw new Error(`unhandled presentation event ${(unreached as { type: string }).type}`);
      }
    }
  }

  private dropped(verdict: Dropped, event: PresentationEvent['type'], phase: string, tabId?: string): Verdict {
    if (verdict === REFUSED) this.refused({ event, phase, ...(tabId === undefined ? {} : { tabId }) });
    return verdict;
  }
}
