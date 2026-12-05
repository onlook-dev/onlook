import type { WebContents } from 'electron';
import { IPC_EMIT, IPC_SEND } from '@studio/events';
import { onView } from '../ipc/bridge.js';
import { send } from './send.js';

type DocumentPhase = { kind: 'loading' | 'requested' | 'ready' | 'disposed'; run: number };

export class FrameOwner {
  private phase: DocumentPhase = { kind: 'loading', run: 0 };

  navigate(): void {
    if (this.phase.kind !== 'disposed') this.phase = { kind: 'loading', run: this.phase.run + 1 };
  }

  request(): number | undefined {
    if (this.phase.kind === 'ready') return this.phase.run;
    if (this.phase.kind === 'loading') this.phase = { ...this.phase, kind: 'requested' };
    return undefined;
  }

  loaded(): number | undefined {
    if (this.phase.kind === 'disposed') return undefined;
    const reply = this.phase.kind === 'requested' ? this.phase.run : undefined;
    this.phase = { ...this.phase, kind: 'ready' };
    return reply;
  }

  accepts(run: number): boolean {
    return this.phase.kind === 'ready' && this.phase.run === run;
  }

  dispose(): void {
    this.phase = { ...this.phase, kind: 'disposed' };
  }
}

const owners = new WeakMap<WebContents, FrameOwner>();

export function frameOwnerFor(contents: WebContents): FrameOwner {
  const existing = owners.get(contents);
  if (existing !== undefined) return existing;
  const owner = new FrameOwner();
  owners.set(contents, owner);
  return owner;
}

const observed = new WeakSet<WebContents>();

export function observeFrameOwner(contents: WebContents): void {
  if (observed.has(contents)) return;
  observed.add(contents);
  const owner = frameOwnerFor(contents);
  const reply = (run: number | undefined): void => {
    if (run !== undefined) send(contents, IPC_EMIT.tabFrameOwner, run);
  };
  const ready = onView(contents, IPC_SEND.uiReady, () => reply(owner.request()));
  const loaded = (): void => reply(owner.loaded());
  const navigating = (_event: unknown, _url: string, isInPlace: boolean, isMainFrame: boolean): void => {
    if (isMainFrame && !isInPlace) owner.navigate();
  };
  contents.on('dom-ready', loaded);
  contents.on('did-start-navigation', navigating);
  contents.once('destroyed', () => {
    owner.dispose();
    ready();
    contents.removeListener('dom-ready', loaded);
    contents.removeListener('did-start-navigation', navigating);
  });
}
