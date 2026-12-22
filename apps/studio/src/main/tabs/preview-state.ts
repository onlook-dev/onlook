import type { PreviewAction, PreviewState } from '@studio/events';
import type { Rect } from '../window/bounds.js';

/** A drag reports itself even when the drop point fell outside every work area and left no bounds (ONL-3777). */
export interface Drop { at?: Rect; by: 'drag' }

export interface PreviewSurface {
  readonly senderId: number;
  readonly pageId: number;
  readonly placement: PreviewState['placement'];
  state(): PreviewState;
  show(): void;
  /** Restacking alone: unlike `show`, it is not a moment worth a picture. */
  raise(): void;
  hide(): void;
  /** Where the new window goes; centred without one. */
  detach(drop?: Drop): void;
  attach(): void;
  focus(): void;
  layout(): void;
  refreshRecovery(worktreePath: string): void;
  act(action: PreviewAction): void;
  dispose(): void;
}

export interface PreviewRecord {
  id: string;
  sourceId: string;
  key: number;
  surface: PreviewSurface;
}

export type Placement<Window> = { kind: 'tab'; shown: boolean } | { kind: 'window'; window: Window } | { kind: 'disposed' };
export type PlacementEvent<Window> = { kind: 'show' | 'hide' | 'attach' | 'dispose' } | { kind: 'detach'; window: Window };

export function placePreview<Window>(state: Placement<Window>, event: PlacementEvent<Window>): Placement<Window> {
  if (state.kind === 'disposed') return state;
  if (event.kind === 'dispose') return { kind: 'disposed' };
  if (state.kind === 'tab') {
    if (event.kind === 'detach') return { kind: 'window', window: event.window };
    if (event.kind === 'show' || event.kind === 'hide') return { kind: 'tab', shown: event.kind === 'show' };
  } else if (event.kind === 'attach') return { kind: 'tab', shown: true };
  return state;
}

type Navigation = { phase: 'loading'; run: number; url: string } | { phase: 'ready' | 'failed'; url: string } | { phase: 'closed' };

export class PreviewNavigation {
  private sequence = 0;
  private current: Navigation;
  get state(): Readonly<Navigation> { return this.current; }

  constructor(url: string) { this.current = { phase: 'ready', url }; }

  begin(url: string): number | undefined {
    if (this.state.phase === 'closed') return undefined;
    const run = ++this.sequence;
    this.current = { phase: 'loading', run, url };
    return run;
  }

  started(url: string): void {
    if (this.state.phase === 'loading' && this.state.url === url) return;
    this.begin(url);
  }

  redirected(url: string): void {
    if (this.state.phase !== 'closed') this.current = { ...this.state, url };
  }

  finish(run: number | undefined, phase: 'ready' | 'failed'): boolean {
    if (this.state.phase !== 'loading' || run !== this.state.run) return false;
    this.current = { phase, url: this.state.url };
    return true;
  }

  loaded(url: string): boolean {
    const current = this.current;
    return current.phase === 'loading' && current.url === url && this.finish(current.run, 'ready');
  }

  failed(): void { if (this.state.phase !== 'closed') this.current = { phase: 'failed', url: this.state.url }; }
  close(): void { this.current = { phase: 'closed' }; }
}
