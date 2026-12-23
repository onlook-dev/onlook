import { join } from 'node:path';
import electron, { type BaseWindow, type WebContents, type WebContentsView } from 'electron';
import { IPC_EMIT, PREVIEW_TAB_HEIGHT, PREVIEW_TOOLBAR_HEIGHT, previewUrl, type PreviewAction, type PreviewOpenRequest, type PreviewState } from '@studio/events';
import { t } from '@studio/i18n';
import { flagOn } from '../flags/index.js';
import { framesSession } from '../frames/partition.js';
import { hardenGuestPreferences } from '../frames/guest-policy.js';
import { previewPageAllows, registerPreviewPage } from '../frames/preview-access.js';
import { PageShots } from '../images/page-shot.js';
import { registerViewSender } from '../ipc/roles.js';
import { projectKey } from '../project/key.js';
import { setupState } from '../project-setup/state.js';
import { shownStartHold } from '../project-setup/start-holds.js';
import { serverHost } from '../server/index.js';
import { capture } from '../telemetry/index.js';
import { boundsAtDrop } from '../window/bounds.js';
import { appViewPreferences } from '../window/preferences.js';
import { auxiliaryWindowOptions, showAuxiliaryWindow } from '../window/auxiliary.js';
import { markAuxiliaryWindow, protectAppContents } from '../window/host.js';
import { windowPresence } from '../window/presence.js';
import { projectShownInPlace, registeredProject } from '../workspace/store.js';
import type { TabActivation } from './activation.js';
import type { TabBook } from './book.js';
import { loadAuxiliaryPage } from './load.js';
import { previewRecovery } from './preview-recovery.js';
import { placePreview, PreviewNavigation, type Drop, type Placement, type PlacementEvent, type PreviewSurface } from './preview-state.js';
import type { TabWindow } from './window.js';

const PREVIEW_WINDOW = { width: 1100, height: 760 } as const;

export class PreviewViews implements PreviewSurface {
  private readonly toolbar: WebContentsView;
  private readonly page: WebContentsView;
  private readonly navigation: PreviewNavigation;
  private readonly shots: PageShots;
  private position: Placement<BaseWindow> = { kind: 'tab', shown: false };
  private revision = 0;

  constructor(private readonly id: string, private readonly name: string, url: string, private readonly worktreePath: string, private readonly primary: TabWindow, private readonly closed: () => void) {
    this.navigation = new PreviewNavigation(url);
    this.shots = new PageShots(id, () => this.compositedPage());
    this.toolbar = new electron.WebContentsView({ webPreferences: appViewPreferences(join(import.meta.dirname, '../preload/preview.cjs')) });
    this.toolbar.setBackgroundColor('#0a0a0a');
    registerViewSender(this.toolbar.webContents, 'preview');
    protectAppContents(this.toolbar.webContents);
    this.page = new electron.WebContentsView({ webPreferences: hardenGuestPreferences({ session: framesSession() }) });
    this.page.setBackgroundColor('#0a0a0a');
    registerPreviewPage(this.page.webContents, worktreePath);
    const gate = (event: { preventDefault(): void }, target: string): void => {
      if (!previewPageAllows(this.page.webContents, target)) event.preventDefault();
    };
    this.page.webContents.on('will-navigate', gate);
    this.page.webContents.on('will-redirect', (event, target, _inPlace, mainFrame) => {
      if (!mainFrame) return;
      gate(event, target);
      if (previewPageAllows(this.page.webContents, target)) { this.navigation.redirected(target); this.refresh(); }
    });
    this.page.webContents.setWindowOpenHandler(({ url: target }) => { this.navigate(target); return { action: 'deny' }; });
    this.page.webContents.on('did-start-navigation', (_event, target, inPlace, mainFrame) => {
      if (!mainFrame || inPlace || !previewPageAllows(this.page.webContents, target)) return;
      this.shots.forget();
      this.navigation.started(target);
      this.refresh();
    });
    this.page.webContents.on('did-navigate-in-page', (_event, target, mainFrame) => {
      if (mainFrame) { this.navigation.redirected(target); this.refresh(); }
    });
    this.page.webContents.on('did-finish-load', () => {
      if (this.navigation.loaded(this.page.webContents.getURL())) this.refresh();
      this.shots.take();
    });
    this.page.webContents.on('did-fail-load', (_event, code, _description, target, mainFrame) => {
      const current = this.navigation.state;
      if (mainFrame && code !== -3 && current.phase === 'loading' && target === current.url) this.navigation.finish(current.run, 'failed');
      this.refresh();
    });
    // The picture outlives the page that posed for it, so a card would offer a working page the Preview no longer shows (ONL-3777).
    this.page.webContents.on('render-process-gone', () => { this.shots.forget(); this.navigation.failed(); this.refresh(); });
    this.toolbar.webContents.on('did-finish-load', () => this.refresh());
    this.toolbar.webContents.once('destroyed', closed);
    this.page.webContents.once('destroyed', closed);
    loadAuxiliaryPage(this.toolbar.webContents, 'preview');
    this.navigate(url);
  }

  get senderId(): number { return this.toolbar.webContents.id; }
  get pageId(): number { return this.page.webContents.id; }
  get placement(): PreviewState['placement'] { return this.position.kind === 'window' ? 'detached' : 'attached'; }
  private get owner(): BaseWindow | undefined { return this.position.kind === 'disposed' ? undefined : this.position.kind === 'window' ? this.position.window : this.primary.window; }

  state(): PreviewState {
    const current = this.navigation.state;
    if (current.phase === 'closed') throw new Error('Preview is closed');
    const history = this.page.webContents.navigationHistory;
    return { id: this.id, name: this.name, revision: this.revision, phase: current.phase, url: current.url, placement: this.placement, canGoBack: history.canGoBack(), canGoForward: history.canGoForward(),
      ...(current.phase === 'failed' ? { recovery: this.recovery(current.url).actions, ...this.held() } : {}),
    };
  }

  private held(): Pick<PreviewState, 'startHold'> {
    if (!registeredProject(this.worktreePath)) return {};
    const startHold = shownStartHold(this.worktreePath, setupState.read(this.worktreePath).saved !== null);
    return startHold === null ? {} : { startHold };
  }

  private recovery(url: string): ReturnType<typeof previewRecovery> {
    const host = serverHost();
    if (host === undefined || !previewPageAllows(this.page.webContents, url) || !registeredProject(this.worktreePath)) return { actions: 'reload' };
    const canStart = !projectShownInPlace(this.worktreePath) || (setupState.read(this.worktreePath).saved?.definition.servers.length ?? 0) > 0;
    return previewRecovery(url, host.snapshotFor(this.worktreePath), canStart);
  }

  refreshRecovery(worktreePath: string): void {
    if (this.navigation.state.phase === 'failed' && projectKey(worktreePath) === projectKey(this.worktreePath)) this.refresh();
  }

  private refresh(): void {
    if (this.position.kind === 'disposed' || this.page.webContents.isDestroyed() || this.toolbar.webContents.isDestroyed()) return;
    this.revision += 1;
    this.layout();
    this.toolbar.webContents.send(IPC_EMIT.previewChanged, this.state());
  }

  private navigate(value: string): void {
    const url = previewUrl(value);
    if (url === undefined || this.position.kind === 'disposed' || !previewPageAllows(this.page.webContents, url)) return;
    const run = this.navigation.begin(url);
    this.refresh();
    void this.page.webContents.loadURL(url).catch(() => { if (this.navigation.finish(run, 'failed')) this.refresh(); });
  }

  act(action: PreviewAction): void {
    if (this.position.kind === 'disposed') return;
    if (action.kind === 'start-app') {
      const current = this.navigation.state;
      if (current.phase !== 'failed') return;
      const { intent } = this.recovery(current.url);
      if (intent !== undefined) serverHost()?.press(intent, this.worktreePath);
      return;
    }
    const history = this.page.webContents.navigationHistory;
    if (action.kind === 'navigate') this.navigate(action.url);
    else if (action.kind === 'reload') this.navigate(this.state().url);
    else if (action.kind === 'back' && history.canGoBack()) history.goBack();
    else if (action.kind === 'forward' && history.canGoForward()) history.goForward();
  }

  private get isShown(): boolean { return this.position.kind === 'window' || (this.position.kind === 'tab' && this.position.shown); }

  /**
   * `wasShown` is read before `placePreview`, which answers the same state for a `show` that was already
   * shown, and which `raiseChrome()` re-enters whenever the band grows. That re-entry is what finally
   * pictures a page whose app mounts after its load event: `takeIfNone` is a no-op once one is held, so it
   * keeps retrying only while there is nothing to show (ONL-3777).
   */
  show(): void {
    const wasShown = this.isShown;
    this.position = placePreview(this.position, { kind: 'show' });
    const owner = this.owner;
    if (owner === undefined || owner.isDestroyed()) return;
    owner.contentView.addChildView(this.page);
    owner.contentView.addChildView(this.toolbar);
    this.layout();
    if (wasShown) this.shots.takeIfNone(); else this.shots.take();
  }

  hide(): void { this.position = placePreview(this.position, { kind: 'hide' }); this.layout(); }

  private compositedPage(): WebContents | undefined {
    if (this.position.kind === 'disposed' || this.page.webContents.isDestroyed()) return undefined;
    return this.isShown && this.navigation.state.phase !== 'failed' ? this.page.webContents : undefined;
  }

  layout(): void {
    const owner = this.owner;
    if (owner === undefined || owner.isDestroyed() || this.position.kind === 'disposed') return;
    const body = this.position.kind === 'tab' ? this.primary.body : { ...owner.getContentBounds(), x: 0, y: 0 };
    const height = PREVIEW_TOOLBAR_HEIGHT + (this.position.kind === 'window' ? PREVIEW_TAB_HEIGHT : 0);
    const failed = this.navigation.state.phase === 'failed';
    const shown = this.isShown;
    this.toolbar.setBounds({ ...body, height: failed ? body.height : height });
    this.page.setBounds({ ...body, y: body.y + height, height: Math.max(0, body.height - height) });
    this.toolbar.setVisible(shown);
    this.page.setVisible(shown && !failed);
  }

  private move(event: PlacementEvent<BaseWindow>): void {
    const previous = this.owner;
    this.position = placePreview(this.position, event);
    if (previous !== undefined && !previous.isDestroyed()) {
      previous.contentView.removeChildView(this.toolbar);
      previous.contentView.removeChildView(this.page);
    }
    this.show();
    this.refresh();
  }

  detach(drop?: Drop): void {
    if (this.position.kind !== 'tab') return;
    const window = new electron.BaseWindow({ ...PREVIEW_WINDOW, ...drop?.at, minWidth: 480, minHeight: 320, title: this.name, ...auxiliaryWindowOptions(PREVIEW_TAB_HEIGHT) });
    markAuxiliaryWindow(window);
    windowPresence.track(window);
    window.on('resize', () => this.layout());
    window.once('closed', () => { if (this.position.kind === 'window' && this.position.window === window) this.closed(); });
    this.move({ kind: 'detach', window });
    showAuxiliaryWindow(window);
    capture('preview_window_changed', { placement: 'window', by: drop?.by ?? 'control' });
  }

  attach(): void {
    if (this.position.kind !== 'window') return;
    const previous = this.position.window;
    this.move({ kind: 'attach' });
    if (!previous.isDestroyed()) previous.close();
    showAuxiliaryWindow(this.primary.window);
    capture('preview_window_changed', { placement: 'tab', by: 'control' });
  }

  focus(): void { const owner = this.owner; if (owner === undefined) return; showAuxiliaryWindow(owner); this.page.webContents.focus(); }

  dispose(): void {
    const previous = this.position;
    if (previous.kind === 'disposed') return;
    const owner = this.owner;
    this.position = placePreview(previous, { kind: 'dispose' });
    this.shots.forget();
    this.navigation.close();
    if (owner !== undefined && !owner.isDestroyed()) { owner.contentView.removeChildView(this.page); owner.contentView.removeChildView(this.toolbar); }
    if (!this.page.webContents.isDestroyed()) this.page.webContents.close();
    if (!this.toolbar.webContents.isDestroyed()) this.toolbar.webContents.close();
    if (previous.kind === 'window' && !previous.window.isDestroyed()) previous.window.close();
  }
}

export function openPreview(book: TabBook, activation: TabActivation, sender: Electron.WebContents, request: PreviewOpenRequest): boolean {
  if (!flagOn('preview-window') || !Number.isSafeInteger(request?.webContentsId) || typeof request?.name !== 'string' || request.name.length > 256) return false;
  const source = book.tabFor(sender);
  const guest = electron.webContents.fromId(request.webContentsId);
  if (source?.workspacePath === undefined || guest === undefined || guest.isDestroyed() || guest.hostWebContents !== sender || guest.session !== framesSession()) return false;
  const url = previewUrl(guest.getURL());
  if (url === undefined || (book.previews.size >= 9 && ![...book.previews.values()].some(record => record.sourceId === source.id && record.key === guest.id))) return false;
  activation.openPreview(source.id, guest.id, request.name.trim() || t('frame.preview.title'), url, source.workspacePath);
  capture('preview_opened', {});
  return true;
}

export function tearOffPreview(book: TabBook, activation: TabActivation, id: string): void {
  if (!flagOn('preview-window') || book.previews.get(id)?.surface.placement !== 'attached') return;
  const workAreas = electron.screen.getAllDisplays().map(display => display.workArea);
  const at = boundsAtDrop(electron.screen.getCursorScreenPoint(), PREVIEW_WINDOW, workAreas);
  activation.actOnPreview(id, { kind: 'detach' }, { by: 'drag', ...(at === undefined ? {} : { at }) });
}
