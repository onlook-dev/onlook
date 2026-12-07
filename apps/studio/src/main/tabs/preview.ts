import { join } from 'node:path';
import electron, { type BaseWindow, type WebContentsView } from 'electron';
import { is } from '@electron-toolkit/utils';
import { IPC_EMIT, IPC_INVOKE, IPC_SEND, PREVIEW_TAB_HEIGHT, PREVIEW_TOOLBAR_HEIGHT, previewUrl, type PreviewAction, type PreviewState } from '@studio/events';
import { t } from '@studio/i18n';
import { rendererDevServerUrl } from '../env/dev-switches.js';
import { isMac } from '../env/platform.js';
import { flagOn } from '../flags/index.js';
import { framesSession } from '../frames/partition.js';
import { registerPreviewPage } from '../frames/preview-access.js';
import { handle, on } from '../ipc/bridge.js';
import { registerPreviewSender } from '../ipc/roles.js';
import { log } from '../log/index.js';
import { capture } from '../telemetry/index.js';
import { appViewPreferences } from '../window/preferences.js';
import { markAuxiliaryWindow, protectAppContents } from '../window/host.js';
import { PreviewNavigation, PreviewTabs, type PreviewSurface } from './preview-state.js';
import type { TabBook } from './book.js';
import type { TabWindow } from './window.js';

const logger = log('preview');
const MAX_PREVIEWS = 9;

class PreviewViews implements PreviewSurface {
  private readonly toolbar: WebContentsView;
  private readonly page: WebContentsView;
  private readonly navigation = new PreviewNavigation();
  private owner: BaseWindow;
  private snapshot: PreviewState;
  private operation = 0;
  private visibility: 'shown' | 'hidden' | 'disposed' = 'hidden';

  constructor(id: string, name: string, url: string, private readonly primary: TabWindow, private readonly closed: () => void) {
    this.owner = primary.window;
    this.snapshot = { id, name, url, revision: 0, phase: 'loading', placement: 'attached', canGoBack: false, canGoForward: false };
    this.toolbar = new electron.WebContentsView({ webPreferences: appViewPreferences(join(import.meta.dirname, '../preload/preview.cjs')) });
    this.toolbar.setBackgroundColor('#0a0a0a');
    registerPreviewSender(this.toolbar.webContents);
    protectAppContents(this.toolbar.webContents);
    this.page = new electron.WebContentsView({ webPreferences: { session: framesSession(), sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true } });
    this.page.setBackgroundColor('#0a0a0a');
    registerPreviewPage(this.page.webContents);
    const gate = (event: { preventDefault(): void }, target: string): void => {
      if (previewUrl(target) === undefined) event.preventDefault();
    };
    this.page.webContents.on('will-navigate', gate);
    this.page.webContents.on('will-redirect', (event, target, _inPlace, mainFrame) => {
      if (!mainFrame) return;
      gate(event, target);
      if (previewUrl(target) !== undefined) this.update({ url: target });
    });
    this.page.webContents.setWindowOpenHandler(({ url: target }) => {
      if (previewUrl(target) !== undefined) this.navigate(target);
      return { action: 'deny' };
    });
    this.page.webContents.on('did-start-navigation', (_event, target, inPlace, mainFrame) => {
      if (!mainFrame || inPlace) return;
      this.operation = this.navigation.begin();
      this.update({ phase: 'loading', url: previewUrl(target) ?? this.snapshot.url });
    });
    this.page.webContents.on('did-navigate-in-page', (_event, target, mainFrame) => {
      if (mainFrame) this.update({ url: target });
    });
    this.page.webContents.on('did-finish-load', () => {
      if (this.navigation.finish(this.operation, 'ready')) this.update({ phase: 'ready', url: this.page.webContents.getURL() });
    });
    this.page.webContents.on('did-fail-load', (_event, code, _description, target, mainFrame) => {
      if (mainFrame && code !== -3 && target === this.snapshot.url && this.navigation.finish(this.operation, 'failed')) this.update({ phase: 'failed' });
    });
    this.page.webContents.on('render-process-gone', () => {
      this.operation = this.navigation.begin();
      if (this.navigation.finish(this.operation, 'failed')) this.update({ phase: 'failed' });
    });
    this.toolbar.webContents.on('did-finish-load', () => this.publish());
    this.toolbar.webContents.once('destroyed', closed);
    this.page.webContents.once('destroyed', closed);
    const server = rendererDevServerUrl();
    const loading = is.dev && server
      ? this.toolbar.webContents.loadURL(`${server}/preview.html`)
      : this.toolbar.webContents.loadFile(join(import.meta.dirname, '../renderer/preview.html'));
    void loading.catch((error: unknown) => logger.warn('preview controls could not load', { error }));
    this.navigate(url);
  }

  get senderId(): number { return this.toolbar.webContents.id; }
  get pageId(): number { return this.page.webContents.id; }
  state(): PreviewState { return this.snapshot; }

  private update(patch: Partial<PreviewState>): void {
    if (this.visibility === 'disposed' || this.page.webContents.isDestroyed()) return;
    this.snapshot = { ...this.snapshot, ...patch, revision: this.snapshot.revision + 1,
      canGoBack: this.page.webContents.navigationHistory.canGoBack(), canGoForward: this.page.webContents.navigationHistory.canGoForward() };
    this.layout();
    if (this.visibility === 'shown') this.page.setVisible(this.snapshot.phase !== 'failed');
    this.publish();
  }

  private publish(): void {
    if (!this.toolbar.webContents.isDestroyed()) this.toolbar.webContents.send(IPC_EMIT.previewChanged, this.snapshot);
  }

  private navigate(value: string): void {
    const url = previewUrl(value);
    if (url === undefined || this.page.webContents.isDestroyed()) return;
    this.operation = this.navigation.begin();
    const operation = this.operation;
    this.update({ phase: 'loading', url });
    void this.page.webContents.loadURL(url).catch(() => {
      if (this.navigation.finish(operation, 'failed')) {
        this.update({ phase: 'failed' });
      }
    });
  }

  act(action: PreviewAction): void {
    if (this.page.webContents.isDestroyed()) return;
    const history = this.page.webContents.navigationHistory;
    if (action.kind === 'navigate') this.navigate(action.url);
    else if (action.kind === 'reload') this.navigate(this.snapshot.url);
    else if (action.kind === 'back' && history.canGoBack()) history.goBack();
    else if (action.kind === 'forward' && history.canGoForward()) history.goForward();
  }

  show(): void {
    if (this.owner.isDestroyed()) return;
    this.visibility = 'shown';
    this.owner.contentView.addChildView(this.page);
    this.owner.contentView.addChildView(this.toolbar);
    this.toolbar.setVisible(true);
    this.page.setVisible(this.snapshot.phase !== 'failed');
    this.layout();
  }

  hide(): void { this.visibility = 'hidden'; this.toolbar.setVisible(false); this.page.setVisible(false); }

  layout(): void {
    if (this.owner.isDestroyed()) return;
    const { width, height: windowHeight } = this.owner.getContentBounds();
    const body = this.snapshot.placement === 'attached' ? this.primary.body : { x: 0, y: 0, width, height: windowHeight };
    const top = this.snapshot.placement === 'detached' ? PREVIEW_TAB_HEIGHT : 0;
    const height = PREVIEW_TOOLBAR_HEIGHT + top;
    this.toolbar.setBounds({ ...body, height: this.snapshot.phase === 'failed' ? body.height : height });
    this.page.setBounds({ ...body, y: body.y + height, height: Math.max(0, body.height - height) });
    if (this.snapshot.phase === 'failed') this.page.setVisible(false);
  }

  private move(owner: BaseWindow, placement: PreviewState['placement']): void {
    if (!this.owner.isDestroyed()) {
      this.owner.contentView.removeChildView(this.toolbar);
      this.owner.contentView.removeChildView(this.page);
    }
    this.owner = owner;
    this.snapshot = { ...this.snapshot, placement, revision: this.snapshot.revision + 1 };
    this.show();
    this.publish();
  }

  detach(): void {
    const window = new electron.BaseWindow({ width: 1100, height: 760, minWidth: 480, minHeight: 320, show: false, title: this.snapshot.name,
      backgroundColor: '#0a0a0a', titleBarStyle: isMac() ? 'hiddenInset' : 'default' });
    markAuxiliaryWindow(window);
    window.on('resize', () => this.layout());
    window.on('closed', () => { if (this.owner === window) this.closed(); });
    this.move(window, 'detached');
    window.show();
    window.focus();
    capture('preview_window_changed', { placement: 'window' });
  }

  attach(): void {
    const previous = this.owner;
    this.move(this.primary.window, 'attached');
    if (!previous.isDestroyed()) previous.close();
    this.primary.show();
    this.primary.window.focus();
    capture('preview_window_changed', { placement: 'tab' });
  }

  focus(): void {
    if (this.owner.isMinimized()) this.owner.restore();
    this.owner.show();
    this.owner.focus();
    this.page.webContents.focus();
  }

  dispose(): void {
    this.visibility = 'disposed';
    this.navigation.close();
    const owner = this.owner;
    if (!owner.isDestroyed()) {
      owner.contentView.removeChildView(this.page);
      owner.contentView.removeChildView(this.toolbar);
    }
    if (!this.page.webContents.isDestroyed()) this.page.webContents.close();
    if (!this.toolbar.webContents.isDestroyed()) this.toolbar.webContents.close();
    if (owner !== this.primary.window && !owner.isDestroyed()) owner.close();
  }
}

export function composePreviews(primary: TabWindow, book: TabBook, selecting: () => void, changed: () => void): PreviewTabs {
  const previews = new PreviewTabs({
    selecting,
    changed: () => { primary.raiseChrome(); changed(); },
    create: (id, name, url) => new PreviewViews(id, name, url, primary, () => previews.close(id)),
  });
  primary.setPreviewLayer(() => previews.raise());
  handle(IPC_INVOKE.previewOpen, (_project, request, event) => {
    if (!flagOn('preview-window') || !Number.isSafeInteger(request?.webContentsId) || typeof request?.name !== 'string' || request.name.length > 256) return false;
    const source = book.tabFor(event.sender);
    const guest = electron.webContents.fromId(request.webContentsId);
    if (source === undefined || guest === undefined || guest.isDestroyed() || guest.hostWebContents !== event.sender || guest.session !== framesSession()) return false;
    const url = previewUrl(guest.getURL());
    if (url === undefined || (previews.count >= MAX_PREVIEWS && !previews.hasSource(source.id, guest.id))) return false;
    previews.open(source.id, guest.id, request.name.trim() || t('frame.preview.title'), url);
    capture('preview_opened', {});
    return true;
  }, () => false);
  handle(IPC_INVOKE.previewState, event => previews.stateFor(event.sender.id));
  on(IPC_SEND.previewAction, (event, action) => previews.actFrom(event.sender.id, action));
  on(IPC_SEND.previewMenu, (event, request) => {
    if (event.sender !== primary.chromeContents || !previews.hasAttached(request?.tabId)) return;
    electron.Menu.buildFromTemplate([
      { label: t('frame.preview.detach'), click: () => previews.detach(request.tabId) },
      { label: t('frame.menu.reload'), click: () => previews.reload(request.tabId) },
      { type: 'separator' },
      { label: t('frame.preview.close'), click: () => previews.close(request.tabId) },
    ]).popup({ window: primary.window });
  });
  return previews;
}
