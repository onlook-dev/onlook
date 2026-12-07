import { captureThumbnailOnLeave } from '../canvas/index.js';
import { hasUnsavedCode } from '../code/dirty.js';
import { capture, resolveWorkspaceTelemetryId } from '../telemetry/index.js';
import { projectCreations } from '../workspace/create-project.js';
import { needsTelling } from './assignment.js';
import type { TabBook } from './book.js';
import { logger } from './log.js';
import { awaitsFirstPaint } from './presentation-machine.js';
import type { TabPresence } from './presence.js';
import type { TabPresentation } from './presentation.js';
import { tabSelected, type TabSelectMethod } from './telemetry.js';
import type { TabViewPool } from './view-pool.js';
import type { TabWindow } from './window.js';
import { noteAgentBroughtTab, notePersonSwitchedTab } from './signals.js';

export interface TabActivationPort {
  /** The selection left this Tab; a Settings request it had not taken goes with the person. */
  followSettingsRequest(leavingId: string | undefined): void;
  tabsChanged(): void;
}

/** A press on a Tab: wakes it, warms it, selects it, puts it on screen and tells everyone who shows the selection. */
export class TabActivation {
  private readonly book: TabBook;
  private readonly window: TabWindow;
  private readonly views: TabViewPool;
  private readonly presentation: TabPresentation;
  private readonly presence: TabPresence;
  private readonly port: TabActivationPort;

  /** Counts presses, so a wake that finishes after a later press does not select its Tab. */
  private activation = 0;
  private wake: { phase: 'idle' } | { phase: 'waking'; run: number; tabId: string; forPerson: boolean } = { phase: 'idle' };

  constructor(book: TabBook, window: TabWindow, views: TabViewPool, presentation: TabPresentation, presence: TabPresence, port: TabActivationPort) {
    this.book = book;
    this.window = window;
    this.views = views;
    this.presentation = presentation;
    this.presence = presence;
    this.port = port;
  }

  /** The Tab a press is waking from sleep, until it is awake or another press takes over. */
  get wakingTabId(): string | undefined {
    return this.wake.phase === 'waking' ? this.wake.tabId : undefined;
  }

  /** The person's own press is still waking its Tab, so an agent's reveal would be dropped. */
  get holdsAgentReveals(): boolean {
    return this.wake.phase === 'waking' && this.wake.forPerson && this.book.hasTab(this.wake.tabId);
  }

  private supersedeWake(): number {
    this.wake = { phase: 'idle' };
    return ++this.activation;
  }

  cancelWake(): void { this.supersedeWake(); }

  private finishWake(run: number, tabId: string): boolean {
    if (this.wake.phase !== 'waking' || this.wake.run !== run) return false;
    this.wake = { phase: 'idle' };
    return this.book.hasTab(tabId);
  }

  /** `setVisible`, never detach/attach: a view once `setVisible(false)` stays invisible through every later `addChildView`, with no error (ONL-2201). */
  activate(id: string, method: TabSelectMethod = 'click', tookSpare = false): void {
    if (method === 'agent' && this.holdsAgentReveals) return;
    const activation = this.supersedeWake();
    const incoming = this.book.tabById(id);
    if (!incoming) return;
    this.presentation.pressed(incoming);
    // A press on the already-selected Tab re-requests its frame now, instead of waiting out the deadline (ONL-3121).
    if (this.book.selectedId === id) {
      this.presentation.present();
      if (!awaitsFirstPaint(incoming)) this.presentation.requestFirstPaint(incoming);
      return;
    }
    if (incoming.idle !== undefined) {
      this.wake = { phase: 'waking', run: activation, tabId: id, forPerson: method !== 'agent' };
      this.views.noteActivity(id);
      const woke = (): boolean => {
        return this.finishWake(activation, id) && this.book.tabById(id) === incoming;
      };
      void this.views.resume(incoming).then(() => {
        if (woke()) this.activate(id, method, tookSpare);
      }).catch((error: unknown) => {
        logger.warn('resuming an idle tab failed', { tab_id: id, error });
        if (!woke() || this.book.decisionsFor(incoming).isBusy || hasUnsavedCode(incoming.view?.webContents.id)) return;
        this.views.teardown(id);
        this.activate(id, method, tookSpare);
      });
      return;
    }
    const outgoing = this.book.selectedId === undefined ? undefined : this.book.tabById(this.book.selectedId);
    capture('tab_selected', tabSelected({ from: outgoing, to: incoming, openCount: this.book.openTabCount, method }, resolveWorkspaceTelemetryId));
    if (method === 'agent') noteAgentBroughtTab();
    else notePersonSwitchedTab();
    // While the leaving tab's guests are still live; the gate declines it if nothing changed (ONL-2471).
    captureThumbnailOnLeave(outgoing?.workspacePath);

    // Warmed before the reveal: a cold tab promotes the spare, so its first frame already carries rails (ONL-2318).
    // A destroyed view is no renderer: `warm` replaces it, and a Tab counted warm here is never told what it is (ONL-3153).
    const wasCold = incoming.view === undefined || incoming.view.webContents.isDestroyed();
    this.presentation.dropCover();
    // Re-keyed by the promotion, so every id below is the warmed tab's own (ONL-2318).
    const tab = this.presentation.warm(incoming);
    const wasWarmed = tab.warming !== undefined;
    const leavingId = this.book.selectedId;
    this.book.select(tab.id);
    this.presentation.present();
    // After the reveal, which reads the warm's phase to decide whether this view has a frame to show; the press is still what ends the warm.
    this.presentation.forgetWarm(tab);
    this.port.followSettingsRequest(leavingId);
    if (!this.presentation.promoteRestored(tab) && needsTelling({ wasCold, tookSpare, wasWarmedCold: wasWarmed, isCreating: projectCreations.inFlight(tab.id) })) {
      this.presentation.assign(tab);
    }
    // The acknowledgement lands in the RECORD: hiding the dot in the renderer alone brings it back on the next switch away (ONL-2364).
    if (tab.status === 'done') this.book.setStatus(tab, undefined);
    // A chrome view still grown for the outgoing tab's popover sits over the incoming tab as a dead sheet that eats every click.
    this.window.expand({ kind: 'band' });
    this.views.noteActivity(tab.id);
    this.port.tabsChanged();
    this.book.persist();
    this.presence.pushOnScreen();
    this.presence.noteActiveProjectShown(method);
  }
}
