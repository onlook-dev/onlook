import type { BaseWindow, WebContents } from 'electron';
import {
  IPC_EMIT,
  type ChromeExtent,
  type ChromeExtentApplied,
  type ChromeSlotAction,
  type ChromeSlotsPush,
  type ChromeWindowState,
  type DuplicateProjectRequest,
  type ProjectCreateState,
  type TabAssignment,
  type TabCommand,
  type TabLinkTarget,
  type TabPresenceFacts,
  type TabPreview,
  type TabStatus,
  type TabsState,
  type WorkspaceCreated,
  type PreviewAction,
  type PreviewOpenRequest,
  type PreviewState,
} from '@studio/events';
import { openPreview, tearOffPreview } from './preview.js';
import { seatTabFreezer, type TabFreeze } from '../canvas/capture-view.js';
import { seatTabDrawing } from '../canvas/not-drawing.js';
import { hiddenViewsDraw } from '../env/headless.js';
import { canonicalPath } from '../lib/canonical-path.js';
import { readWindows } from '../location/state.js';
import { announceImportLanding, setNotificationHost } from '../notifications/index.js';
import { setTelemetryRendererWorkspace } from '../telemetry/index.js';
import { setTurnSeenLocator, type ProjectPresence } from '../telemetry/turn-seen.js';
import { setViewSource } from '../window/host.js';
import { RailOrders } from './rail-orders.js';
import type { ProjectCreateRequest } from '../workspace/create-project.js';
import { focusBackgroundTab } from './background-focus.js';
import { setRendererSource } from './broadcast.js';
import { installChordHint, type ChordHint } from './chord-hint.js';
import type { QuietClose } from './closer.js';
import { confirmClose } from './close-dialog.js';
import { composeTabs, type TabPieces } from './compose.js';
import { registerTabIpc } from './ipc.js';
import { retireWorktree } from './retire.js';
import { send } from './send.js';
import { tabTarget } from './shortcuts.js';
import { observeTabSignals, type TabCommandSource } from './signals.js';
import type { TabCloseMethod, TabCreateMethod, TabSelectMethod } from './telemetry.js';
import type { TabViewPool } from './view-pool.js';
import { workspaceOf } from './views.js';
import { TabWindow } from './window.js';

/** The window's Tabs: one call into the piece that owns each job. `compose.ts` builds the pieces and fills their ports. */
export class TabHost {
  private readonly pieces: TabPieces;

  constructor() {
    this.pieces = composeTabs({
      window: (events) => new TabWindow(events),
      saved: readWindows()[0],
      confirmClose,
      retire: retireWorktree,
    });
  }

  get chordHint(): ChordHint {
    return this.pieces.chordHint;
  }

  get window(): BaseWindow {
    return this.pieces.window.window;
  }

  get chromeContents(): WebContents {
    return this.pieces.window.chromeContents;
  }

  get windowState(): ChromeWindowState {
    return this.pieces.window.windowState;
  }

  isBandContents(webContentsId: number): boolean {
    return this.pieces.window.isBandContents(webContentsId);
  }

  defersStartupCrash(webContentsId: number): boolean {
    return this.pieces.book.defersStartupCrash(webContentsId);
  }

  expand(extent: ChromeExtent): ChromeExtentApplied {
    return this.pieces.window.expand(extent);
  }

  show(): void {
    this.pieces.window.show();
  }

  state(): TabsState {
    return this.pieces.strip.state();
  }

  previewOf(tabId: string): TabPreview {
    return this.pieces.strip.previewOf(tabId);
  }

  rename(tabId: string, name: string): void {
    this.pieces.strip.rename(tabId, name);
  }

  reorder(tabId: string, toIndex: number): void {
    this.pieces.strip.reorder(tabId, toIndex);
  }

  noteContext(viewId: number, repoIdentity: string | undefined): void {
    this.pieces.strip.noteContext(viewId, repoIdentity);
  }

  noteWorking(cwd: string, isWorking: boolean): void {
    this.pieces.strip.noteWorking(cwd, isWorking);
  }

  noteStatus(cwd: string, status: TabStatus | undefined): void {
    this.pieces.strip.noteStatus(cwd, status);
  }

  noteOutsideWorking(cwd: string, isWorking: boolean): void {
    this.pieces.strip.noteOutsideWorking(cwd, isWorking);
  }

  noteLabelsChanged(): void {
    this.pieces.strip.broadcast();
  }

  get openTabCount(): number {
    return this.pieces.book.openTabCount;
  }

  tabForWorkspace(workspacePath: string): string | undefined {
    return this.pieces.book.tabForWorkspace(workspacePath);
  }

  createFromFor(tabId: string): string | undefined {
    return this.pieces.book.createFromFor(tabId);
  }

  contentsFor(id: string): WebContents | undefined {
    return this.pieces.book.contentsFor(id);
  }

  /** Its page is frozen to save memory, so its renderer runs nothing until it is woken. */
  isFrozen(id: string): boolean {
    return this.pieces.book.tabById(id)?.idle?.isFrozen() ?? false;
  }

  activeContents(): WebContents | undefined {
    return this.pieces.book.activeContents();
  }

  everyRenderer(): WebContents[] {
    return this.pieces.views.everyRenderer();
  }

  viewRoles(): ReturnType<TabViewPool['viewRoles']> {
    return this.pieces.views.viewRoles();
  }

  firstPaintSources(): WebContents[] {
    return this.pieces.views.firstPaintSources();
  }

  reload(id: string): void {
    if (this.pieces.book.previews.has(id)) { this.actOnPreview(id, { kind: 'reload' }); return; }
    this.pieces.views.reload(id);
  }

  openPreview(sender: WebContents, request: PreviewOpenRequest): boolean { return openPreview(this.pieces.book, this.pieces.activation, sender, request); }
  isAttachedPreview(id: string): boolean { return this.pieces.book.previews.get(id)?.surface.placement === 'attached'; }
  tearOffPreview(id: string): void { tearOffPreview(this.pieces.book, this.pieces.activation, id); }
  actOnPreview(id: string, action: PreviewAction): void { this.pieces.activation.actOnPreview(id, action); }
  previewState(senderId: number): PreviewState | null { return [...this.pieces.book.previews.values()].find(record => record.surface.senderId === senderId)?.surface.state() ?? null; }
  previewAction(senderId: number, action: PreviewAction): void {
    const record = [...this.pieces.book.previews.values()].find(candidate => candidate.surface.senderId === senderId);
    if (record !== undefined) this.actOnPreview(record.id, action);
  }

  refreshPreviewRecovery(worktreePath: string): void {
    for (const record of this.pieces.book.previews.values()) record.surface.refreshRecovery(worktreePath);
  }

  /** Armed once the window is up, and with it the warming of the Tabs a relaunch restored cold. */
  armSpare(): void {
    this.pieces.views.arm();
    this.pieces.presentation.warmRestored();
  }

  beginQuit(): void {
    this.pieces.activation.disposePreviews();
    this.pieces.presentation.cancelRestoration();
    this.pieces.window.beginQuit();
    this.pieces.presentation.clearPresentDeadline();
    this.pieces.views.dispose();
  }

  activate(id: string, method: TabSelectMethod = 'click', tookSpare = false): void {
    this.pieces.activation.activate(id, method, tookSpare);
  }

  navigate(delta: -1 | 1): void {
    const place = this.pieces.navigation.step(delta);
    if (place === undefined) return;
    if (this.pieces.activation.selection?.id !== place.tabId) this.activate(place.tabId, 'click');
    const contents = this.pieces.book.contentsFor(place.tabId);
    if (place.pageId !== undefined && contents !== undefined) send(contents, IPC_EMIT.navGoToPage, { pageId: place.pageId });
    this.pieces.strip.broadcast();
  }

  pageVisited(sender: WebContents, pageId: string): void {
    const tab = this.pieces.book.tabFor(sender);
    if (tab === undefined) return;
    const redirect = this.pieces.navigation.pageShown(tab.id, pageId, this.pieces.book.selectedId === tab.id);
    if (redirect !== undefined) send(sender, IPC_EMIT.navGoToPage, { pageId: redirect });
    this.pieces.strip.broadcast();
  }

  pagesGone(sender: WebContents, pageIds: readonly string[]): void {
    const tab = this.pieces.book.tabFor(sender);
    if (tab === undefined) return;
    this.pieces.navigation.pagesGone(tab.id, pageIds);
    this.pieces.strip.broadcast();
  }

  assignmentFrom(sender: WebContents): TabAssignment | null {
    return this.pieces.presentation.assignmentFrom(sender);
  }

  handleSlots(sender: WebContents, push: ChromeSlotsPush): void {
    this.pieces.presentation.handleSlots(sender, push);
    railOrders.heard(sender.id, push);
  }

  freezeTab(contentsId: number): Promise<TabFreeze> {
    return this.pieces.presentation.freezeTab(contentsId);
  }

  onScreenFrom(sender: WebContents): TabPresenceFacts {
    return this.pieces.presence.onScreenFrom(sender);
  }

  presenceFor(cwd: string): ProjectPresence {
    return this.pieces.presence.presenceFor(cwd);
  }

  open(createFrom?: string, method: TabCreateMethod = 'launch', request?: ProjectCreateRequest): string | undefined {
    return this.pieces.opener.open(createFrom, method, request);
  }

  openFromActive(method: 'plus' | 'hotkey' = 'plus'): string | undefined {
    return this.pieces.opener.openFromActive(method);
  }

  openBackground(createFrom: string, method: TabCreateMethod): Promise<WorkspaceCreated | null> | 'at-limit' | undefined {
    return this.pieces.opener.openBackground(createFrom, method);
  }

  revealWorkspace(workspacePath: string): boolean {
    return this.pieces.opener.revealWorkspace(workspacePath);
  }

  revealLink(target: TabLinkTarget): boolean {
    return this.pieces.opener.revealLink(target);
  }

  /** The person's own press is still waking a Tab, so an agent's reveal would be dropped. */
  holdsAgentReveals(): boolean {
    return this.pieces.activation.holdsAgentReveals;
  }

  restoreSaved(): void {
    this.pieces.opener.restoreSaved();
  }

  reopenClosed(): void {
    this.pieces.closer.reopenClosed();
  }

  closeActive(): void {
    const selected = this.pieces.activation.selection;
    if (selected?.kind === 'preview') { this.pieces.activation.closePreview(selected.id); return; }
    this.pieces.closer.closeActive();
  }

  requestClose(id: string, method: TabCloseMethod = 'close_button'): Promise<boolean> {
    if (this.pieces.activation.closePreview(id)) return Promise.resolve(true);
    return this.pieces.closer.requestClose(id, method);
  }

  closeQuietly(id: string, method: TabCloseMethod): Promise<QuietClose> {
    return this.pieces.closer.closeQuietly(id, method);
  }

  isAtProjectLimit(): boolean {
    return this.pieces.opens.isAtProjectLimit();
  }

  closeForWorkspace(workspacePath: string): Promise<boolean> {
    return this.pieces.closer.closeForWorkspace(workspacePath);
  }

  createInTab(viewId: number, request: ProjectCreateRequest): void {
    this.pieces.opens.createInTab(viewId, request);
  }

  duplicateInTab(viewId: number, request: DuplicateProjectRequest): void {
    this.pieces.opens.duplicateInTab(viewId, request);
  }

  retryCreate(viewId: number): void {
    this.pieces.opens.retryCreate(viewId);
  }

  dismissCreate(viewId: number): void {
    this.pieces.opens.dismissCreate(viewId);
  }

  createStateFor(sender: WebContents): ProjectCreateState | null {
    return this.pieces.opens.createStateFor(sender);
  }

  setDraftCreating(isCreating: boolean): void {
    this.pieces.opens.setDraftCreating(isCreating);
  }

  beginDraftCreation(): boolean {
    return this.pieces.opens.beginDraftCreation();
  }

  newDraft(): void {
    this.pieces.opens.newDraft();
  }

  takeDraftRequest(senderId: number): boolean {
    return this.pieces.opens.takeDraftRequest(senderId);
  }

  focusProjectOpen(viewId: number, workspacePath: string): boolean {
    return this.pieces.opens.focusProjectOpen(viewId, workspacePath);
  }

  reserveProjectOpen(viewId: number, workspacePath: string): boolean {
    return this.pieces.opens.reserveProjectOpen(viewId, workspacePath);
  }

  releaseProjectOpen(viewId: number, workspacePath?: string): void {
    this.pieces.opens.releaseProjectOpen(viewId, workspacePath);
  }

  noteWorkspace(viewId: number, workspacePath: string | undefined): void {
    this.pieces.opens.noteWorkspace(viewId, workspacePath);
  }

  revealSettings(): void {
    this.pieces.settingsRequest.reveal();
  }

  takeSettingsRequest(senderId: number): boolean {
    return this.pieces.settingsRequest.take(senderId);
  }

  handleCommand(command: TabCommand, source: TabCommandSource): boolean {
    if (!this.window.isFocused()) return false;
    if ('windowId' in source) {
      if (source.windowId !== this.window.id) return false;
    } else if (source.viewId !== this.chromeContents.id && source.viewId !== this.activeContents()?.id && ![...this.pieces.book.previews.values()].some(record => record.surface.senderId === source.viewId || record.surface.pageId === source.viewId)) {
      return false;
    }
    if (command.kind === 'new') {
      // Still consumed, but nothing below runs: the focus would pull out of a rename in the band (ONL-3410).
      if (this.openFromActive('hotkey') === undefined) return true;
    } else if (command.kind === 'reopen') {
      this.reopenClosed();
    } else {
      const activeId = this.state().activeId;
      const state = this.state();
      const id = tabTarget(state.tabs, activeId, command, state.previews);
      if (id === undefined || id === activeId) return true;
      this.activate(id, command.kind === 'jump' ? 'hotkey_jump' : 'hotkey_cycle');
      this.pieces.chordHint.noteSwap();
    }
    this.activeContents()?.focus();
    return true;
  }

  /** Main's order, not a press: it reaches the Project's tab whether or not it is in front, once that tab has landed the Project (ONL-3492). */
  setRails(workspacePath: string, hidden: { left?: boolean; right?: boolean }, limitMs = 10_000): Promise<boolean> {
    const tabId = this.tabForWorkspace(workspacePath);
    const contents = tabId === undefined ? undefined : this.contentsFor(tabId);
    if (tabId === undefined || contents === undefined) return Promise.resolve(false);
    return railOrders.order(tabId, contents, hidden, { isSettled: this.pieces.presentation.settledSlotOwner(tabId) === contents.id, limitMs });
  }

  handleAction(action: ChromeSlotAction): void {
    if (!this.pieces.book.hasReachedProduct()) return;
    if (action.slot === 'folder') {
      this.pieces.opener.goHome();
      return;
    }
    if (action.tabId !== this.pieces.book.selectedId || action.tabId !== this.pieces.presentation.shownId) return;
    const contents = this.contentsFor(action.tabId);
    if (contents === undefined) return;
    // Refused, not queued: a kept control shows a band the renderer now thawing never published, so its press belongs to no one (ONL-3410).
    if (this.pieces.presentation.settledSlotOwner(action.tabId) !== contents.id) return;
    send(contents, IPC_EMIT.chromeActionForwarded, action);
  }
}

const railOrders = new RailOrders();
let host: TabHost | undefined;

export function createTabHost(): TabHost {
  host = new TabHost();
  setNotificationHost({
    locate: (cwd) => {
      const state = host?.state();
      const ownerId = host?.tabForWorkspace(cwd);
      const owner = state?.tabs.find((tab) => tab.id === ownerId);
      if (owner === undefined || host === undefined) return undefined;
      const active = state?.tabs.find((tab) => tab.id === state.activeId);
      return { tabId: owner.id, name: owner.name, focused: host.window.isFocused(), activeProject: active?.workspacePath !== undefined && canonicalPath(active.workspacePath) === canonicalPath(cwd) };
    },
    toast: (notice) => host?.activeContents()?.send(IPC_EMIT.tabNotice, notice),
    open: (tabId) => {
      if (host === undefined || !host.state().tabs.some((tab) => tab.id === tabId)) return false;
      host.activate(tabId);
      focusBackgroundTab(host.window, host.activeContents());
      return true;
    },
  });
  setTurnSeenLocator((cwd) => host?.presenceFor(cwd));
  setTelemetryRendererWorkspace(workspaceOf);
  installChordHint(host.chordHint);
  // The window is a `BaseWindow` of views; fan-out or a lookup written against `BrowserWindow` reaches none of them (ONL-2206).
  setRendererSource(() => host?.everyRenderer() ?? []);
  seatTabFreezer((contentsId) => host?.freezeTab(contentsId) ?? Promise.resolve({ state: 'not-shown' }));
  seatTabDrawing((contentsId) => host === undefined || host.window.isDestroyed() ? undefined : {
    minimized: host.window.isMinimized(),
    tabShown: host.activeContents()?.id === contentsId,
    hiddenViewsDraw: hiddenViewsDraw(),
  });
  setViewSource({
    active: () => host?.activeContents(),
    all: () => host?.everyRenderer() ?? [],
  });
  observeTabSignals({
    workspace: (viewId, workspacePath) => {
      host?.noteWorkspace(viewId, workspacePath);
      // A Tab naming its Project is where an import's landing becomes announceable (ONL-3182).
      if (workspacePath !== undefined) announceImportLanding(workspacePath);
    },
    working: (cwd, isWorking) => host?.noteWorking(cwd, isWorking),
    status: (cwd, status) => host?.noteStatus(cwd, status),
    closeActive: () => host?.closeActive(),
    labels: () => host?.noteLabelsChanged(),
    command: (command, source) => host?.handleCommand(command, source) ?? false,
    backgroundTab: (sourcePath) => host?.openBackground(sourcePath, 'agent'),
    settings: () => host?.revealSettings(),
  });

  registerTabIpc(host);
  return host;
}

export function tabHost(): TabHost | undefined {
  return host;
}
