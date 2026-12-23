import { IPC_EMIT } from '@studio/events';
import type { WebContents } from 'electron';
import { captureThumbnailOnLeave } from '../canvas/index.js';
import { capture, resolveWorkspaceTelemetryProperties } from '../telemetry/index.js';
import { projectCreations } from '../workspace/create-project.js';
import { isRemovingProject } from '../workspace/remove-project.js';
import { projectAt } from '../workspace/store.js';
import type { TabBook } from './book.js';
import type { CloseLoss } from './close-confirm.js';
import { tabCloseDecision } from './closing.js';
import { tabName } from './name.js';
import type { TabPresentation } from './presentation.js';
import { ClosedTabs, reopenPlan } from './reopen.js';
import { send } from './send.js';
import type { Tab } from './tab.js';
import { tabClosed, tabCreated, type TabCloseMethod, type TabSelectMethod } from './telemetry.js';
import type { TabViewPool } from './view-pool.js';
import { unregisterView, workspaceOf } from './views.js';
import { closeEveryTab } from './workspace-close.js';

export interface TabCloserPort {
  activate(id: string, method: TabSelectMethod): void;
  isAtProjectLimit(): boolean;
  /** Asks the person before a close that would lose something; resolves false on `Wait`. */
  confirmClose(name: string, losses: readonly CloseLoss[]): Promise<boolean>;
  /** No Tab holds this worktree any more: what ran for it stops. */
  retire(worktree: string): void;
  tabsChanged(): void;
  flushDraft?(contents: WebContents): Promise<void>;
}

export type QuietClose = { closed: true } | { closed: false; losses: CloseLoss[]; underway?: 'asking-person' | 'saving-drafts' };

interface CloseRequest {
  id: number;
  tab: Tab | undefined;
  workspace: string | undefined;
  phase: 'confirming' | 'flushing' | 'closed' | 'cancelled' | 'superseded';
  promise: Promise<boolean>;
}

/** How a Tab leaves and comes back: the confirmation, the close itself, and the Tabs closed that can be reopened. */
export class TabCloser {
  private readonly book: TabBook;
  private readonly views: TabViewPool;
  private readonly presentation: TabPresentation;
  private readonly port: TabCloserPort;
  private readonly closed = new ClosedTabs();
  private readonly closeRequests = new Map<string, CloseRequest>();
  private nextCloseId = 0;

  constructor(book: TabBook, views: TabViewPool, presentation: TabPresentation, port: TabCloserPort) {
    this.book = book;
    this.views = views;
    this.presentation = presentation;
    this.port = port;
  }

  get canReopen(): boolean {
    return this.closed.has(canReopenWorkspace);
  }

  /** Where this Project's Tab sat when it closed in this run, taken because it is coming back (ONL-3621). */
  takeClosedPlace(workspacePath: string): number | undefined {
    return this.closed.takeFor(workspacePath)?.place;
  }

  reopenClosed(): void {
    const plan = reopenPlan(this.closed, {
      canReopen: canReopenWorkspace,
      openTabFor: (workspacePath) => this.book.tabForWorkspace(workspacePath),
      isAtLimit: this.port.isAtProjectLimit(),
      openProjectCount: this.book.projectTabCount(),
    });
    if (plan.kind === 'none') {
      this.port.tabsChanged();
      return;
    }
    if (plan.kind === 'activate') {
      this.port.activate(plan.tabId, 'click');
      return;
    }
    if (plan.kind === 'blocked') return;
    const id = this.book.nextTabId();
    const tab: Tab = { id, workspacePath: plan.workspacePath, isWorking: false };
    this.book.enter(tab);
    this.book.placeAmongProjects(id, plan.place);
    capture('tab_created', tabCreated({ tab, openCount: this.book.openTabCount, method: 'reopen' }, resolveWorkspaceTelemetryProperties));
    this.port.activate(id, 'tab_created');
    this.book.persist();
  }

  closeActive(): void {
    if (this.book.selectedId !== undefined) void this.requestClose(this.book.selectedId, 'hotkey');
  }

  /**
   * An active session always confirms; the teardown stays synchronous, so nothing half-closes while the modal is up.
   * Resolves false only on `Wait`; a tab already gone is nothing to close, not a refusal (ONL-2315).
   */
  requestClose(id: string, method: TabCloseMethod = 'close_button'): Promise<boolean> {
    const tab = this.book.tabById(id);
    const current = this.closeRequests.get(id);
    if (current !== undefined && current.tab === tab && current.workspace === tab?.workspacePath) return current.promise;
    const request: CloseRequest = { id: ++this.nextCloseId, tab, workspace: tab?.workspacePath, phase: 'confirming', promise: Promise.resolve(true) };
    this.closeRequests.set(id, request);
    request.promise = this.finishClose(id, method, request).finally(() => {
      if (this.closeRequests.get(id)?.id === request.id) this.closeRequests.delete(id);
    });
    return request.promise;
  }

  private async finishClose(id: string, method: TabCloseMethod, request: CloseRequest): Promise<boolean> {
    const tab = this.book.tabById(id);
    if (!tab) { request.phase = 'superseded'; return true; }
    const workspace = tab.workspacePath;
    const isCurrent = (): boolean => this.closeRequests.get(id)?.id === request.id && this.book.tabById(id) === tab && tab.workspacePath === workspace;
    const confirmation = this.book.decisionsFor(tab).close;
    if (confirmation.needsConfirm) {
      const chosen = await this.port.confirmClose(tabName(tab), confirmation.losses);
      if (!isCurrent()) {
        request.phase = 'superseded';
        return true;
      }
      if (!chosen) {
        request.phase = 'cancelled';
        capture('tab_closed', tabClosed({ tab, openCount: this.book.recordCount, method, modalChoice: 'wait' }));
        return false;
      }
    }
    request.phase = 'flushing';
    for (;;) {
      const view = tab.view;
      if (view !== undefined && workspace !== undefined) await this.port.flushDraft?.(view.webContents);
      if (!isCurrent()) {
        request.phase = 'superseded';
        return true;
      }
      if (tab.view === view) break;
    }
    this.close(id, method, confirmation.needsConfirm ? 'close_anyway' : undefined);
    request.phase = 'closed';
    return true;
  }

  async closeQuietly(id: string, method: TabCloseMethod): Promise<QuietClose> {
    const tab = this.book.tabById(id);
    if (!tab) return { closed: true };
    const current = this.closeRequests.get(id);
    if (current !== undefined) return { closed: false, losses: [], underway: current.phase === 'confirming' ? 'asking-person' : 'saving-drafts' };
    const { needsConfirm, losses } = this.book.decisionsFor(tab).close;
    if (needsConfirm) return { closed: false, losses };
    await this.requestClose(id, method);
    const left = this.book.tabById(id);
    return left === undefined ? { closed: true } : { closed: false, losses: this.book.decisionsFor(left).close.losses };
  }

  /** Every tab on the path, not the first: a second tab on one worktree is representable, and its session would outlive a delete (ONL-2315). */
  async closeForWorkspace(workspacePath: string): Promise<boolean> {
    const rounds = this.book.tabIdsForWorkspace(workspacePath).length;
    return closeEveryTab(
      () => this.book.tabIdsForWorkspace(workspacePath)[0],
      (id) => this.requestClose(id, 'remove'),
      rounds,
    );
  }

  close(id: string, method: TabCloseMethod = 'close_button', modalChoice?: 'close_anyway' | 'wait'): void {
    const tab = this.book.tabById(id);
    if (!tab) return;
    const registered = tab.view === undefined ? undefined : workspaceOf(tab.view.webContents.id);
    // Held before the exit arm deletes the field it resolves from, so the ask cannot be moved past its own input (ONL-2471).
    const leaving = tab.workspacePath;
    if (leaving !== undefined && method !== 'remove') this.closed.push({ workspacePath: leaving, place: this.book.projectPlaceOf(id) });
    const decision = tabCloseDecision(
      { workspacePath: tab.workspacePath, registeredWorkspace: registered },
      this.book.recordCount === 1,
      (workspace) => this.book.heldByAnotherTab(workspace, id),
    );
    if (tab.view !== undefined) unregisterView(tab.view.webContents);
    if (decision.exitToProjects && tab.view !== undefined) {
      // The destroy arm past this branch takes none: it closes the guests a capture needs (ONL-2471).
      captureThumbnailOnLeave(leaving);
      // Main retires the project itself; a renderer mid-landing declines a plain folder press (ONL-2265).
      projectCreations.release(id);
      this.book.setWorkspace(tab, undefined);
      // The same retirement as a delete: this is the common close, one tab open (ONL-2209).
      if (decision.stopSession && decision.retire !== undefined) this.port.retire(decision.retire);
      if (tab.lifecycle?.recovery !== undefined) {
        const view = tab.view;
        this.views.release(tab);
        this.presentation.viewDiscarded(tab);
        this.views.destroyView(view);
        this.book.select(undefined);
        this.port.activate(id, 'tab_closed');
        this.book.persist();
        return;
      }
      this.port.tabsChanged();
      this.book.persist();
      send(tab.view.webContents, IPC_EMIT.chromeActionForwarded, { tabId: id, slot: 'folder', closing: true });
      // A view still on its scaffold has nobody listening for that push; the assignment is what moves it.
      this.presentation.assign(tab);
      return;
    }
    this.book.remove(id);
    this.presentation.forgetShown(id);
    this.presentation.forgetPresentDeadline(id);
    this.presentation.forgetSlots(id);
    // A frame that arrives while the view is closing would put it back in the window.
    this.presentation.endWatch(tab);
    // Or a reused id inherits the closed tab's clock.
    this.views.forgetCooling(id);
    capture(
      'tab_closed',
      tabClosed({ tab, openCount: this.book.recordCount, method, ...(modalChoice === undefined ? {} : { modalChoice }) }),
    );
    // A worktree cut for a tab nobody can see becomes a project the user never made (ONL-2244).
    projectCreations.release(id);
    this.book.unlist(id);
    if (tab.view !== undefined) this.views.destroyView(tab.view);
    // Nothing else stops a tab's agent (ONL-2243).
    if (decision.stopSession && decision.retire !== undefined) this.port.retire(decision.retire);
    if (this.book.selectedId === id) {
      this.book.select(undefined);
      const next = this.book.tabIds[this.book.tabIds.length - 1];
      if (next !== undefined) this.port.activate(next, 'tab_closed');
    } else {
      // Closing the tab on screen leaves the selected one behind it (ONL-3121).
      if (this.presentation.shownId !== this.book.selectedId) this.presentation.present();
      this.port.tabsChanged();
    }
    this.book.persist();
  }
}

function canReopenWorkspace(workspacePath: string): boolean {
  return projectAt(workspacePath).ok && !isRemovingProject(workspacePath);
}
