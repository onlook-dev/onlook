import type { BaseWindow, WebContentsView } from 'electron';
import { IPC_SEND } from '@studio/events';
import { onView } from '../ipc/bridge.js';
import { createTabPaintGate, type TabCaptureResult, type TabPaintGate } from './paint.js';
import { frameOwnerFor } from './frame-owner.js';

type Purpose = 'first' | 'presentation' | 'warm';

export interface FrameObservation {
  timeoutMs: number;
  painted(): void;
  failed(): void;
  ready?(): void;
  navigated?(): void;
  gone?(): void;
  loaded?(): void;
  overdue?(): void;
}

export interface FrameLease extends Omit<TabPaintGate, 'deadline'> {
  giveUp(): void;
  renew(): void;
}

interface Observation {
  purpose: Purpose;
  effects: FrameObservation;
  cancelDeadline: () => void;
  cancelOverdue: () => void;
  lease: FrameLease;
}

interface Waiting {
  kind: 'waiting';
  gate: TabPaintGate;
  observations: Map<Purpose, Observation>;
  unbind(): void;
}

type WaitPhase = { kind: 'idle' | 'disposed' } | Waiting;

const ignore = (): void => {};
const disposedLease: FrameLease = {
  request: ignore, presented: ignore, restart: ignore, recapture: ignore,
  cancel: ignore, giveUp: ignore, renew: ignore,
};

export class ViewFrameWait {
  private phase: WaitPhase = { kind: 'idle' };

  constructor(
    private readonly view: WebContentsView,
    private readonly window: BaseWindow,
    private readonly captured: (result: TabCaptureResult) => void,
  ) {}

  ensure(purpose: Purpose, effects: FrameObservation): FrameLease {
    if (this.phase.kind === 'disposed' || this.view.webContents.isDestroyed()) return disposedLease;
    if (purpose === 'presentation' && this.phase.kind === 'waiting') this.phase.observations.get('warm')?.lease.cancel();
    const operation = this.operation(purpose);
    const existing = operation.observations.get(purpose);
    if (existing !== undefined) return existing.lease;
    const current = (): boolean => this.phase === operation && operation.observations.get(purpose) === observation;
    const resetDeadline = (): void => {
      observation.cancelDeadline();
      observation.cancelDeadline = operation.gate.deadline(observation, effects.timeoutMs, () => { if (current()) effects.failed(); });
    };
    const cancel = (): void => {
      if (!current()) return;
      observation.cancelDeadline();
      observation.cancelOverdue();
      operation.observations.delete(purpose);
      if (operation.observations.size !== 0) return;
      operation.gate.cancel();
      operation.unbind();
      this.phase = { kind: 'idle' };
    };
    const lease: FrameLease = {
      request: () => { if (current()) operation.gate.request(); },
      presented: () => { if (current()) operation.gate.presented(); },
      restart: () => {
        if (!current()) return;
        operation.gate.restart();
        resetDeadline();
      },
      recapture: () => { if (current()) operation.gate.recapture(); },
      cancel,
      giveUp: () => { if (current()) { effects.failed(); cancel(); } },
      renew: () => { if (current()) resetDeadline(); },
    };
    const observation: Observation = { purpose, effects, lease, cancelDeadline: () => {}, cancelOverdue: () => {} };
    operation.observations.set(purpose, observation);
    resetDeadline();
    if (effects.overdue !== undefined) observation.cancelOverdue = operation.gate.deadline({}, effects.timeoutMs, () => { if (current()) effects.overdue?.(); });
    return lease;
  }

  private operation(purpose: Purpose): Waiting {
    if (this.phase.kind === 'waiting') return this.phase;
    const contents = this.view.webContents;
    const owner = frameOwnerFor(contents);
    const observations = new Map<Purpose, Observation>();
    const gate = createTabPaintGate({
      contents,
      completion: purpose === 'first' ? 'renderer' : 'capture',
      timeoutMs: null,
      failed: () => {},
      captured: this.captured,
      painted: () => {
        if (this.phase !== operation) return;
        const completed = [...observations.values()];
        operation.unbind();
        this.phase = { kind: 'idle' };
        for (const observation of completed) observation.effects.painted();
      },
    });
    const ready = onView(contents, IPC_SEND.uiReady, () => {
      if (this.phase !== operation) return;
      for (const observation of [...observations.values()]) observation.effects.ready?.();
    });
    const presented = onView(contents, IPC_SEND.tabPresented, (_event, report) => {
      if (this.phase === operation && owner.accepts(report)) gate.presented();
    });
    const navigating = (_event: unknown, _url: string, isInPlace: boolean, isMainFrame: boolean): void => {
      if (!isMainFrame || isInPlace || this.phase !== operation) return;
      for (const observation of [...observations.values()]) {
        if (observation.purpose === 'warm') continue;
        observation.lease.restart();
        observation.effects.navigated?.();
      }
    };
    const loaded = (): void => {
      if (this.phase !== operation) return;
      for (const observation of [...observations.values()]) observation.effects.loaded?.();
    };
    const gone = (): void => {
      if (this.phase !== operation) return;
      gate.cancel();
      operation.unbind();
      this.phase = { kind: 'disposed' };
      for (const observation of [...observations.values()]) observation.effects.gone?.();
    };
    const operation: Waiting = {
      kind: 'waiting', gate, observations,
      unbind: () => {
        ready();
        presented();
        contents.removeListener('did-start-navigation', navigating);
        contents.removeListener('did-finish-load', loaded);
        contents.removeListener('destroyed', gone);
        this.window.removeListener('closed', gone);
      },
    };
    contents.on('did-start-navigation', navigating);
    contents.on('did-finish-load', loaded);
    contents.once('destroyed', gone);
    this.window.once('closed', gone);
    this.phase = operation;
    return operation;
  }
}
