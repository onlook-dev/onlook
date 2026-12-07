import type { WebContents } from 'electron';
import { IPC_EMIT, type TabPresenceFacts } from '@studio/events';
import { canonicalPath } from '../lib/canonical-path.js';
import { tabsOnScreenPinned } from '../diagnostics/gate.js';
import type { TurnSeenShownBy } from '../telemetry/events.js';
import { noteProjectShown, type ProjectPresence } from '../telemetry/turn-seen.js';
import type { TabBook } from './book.js';
import { tabOnScreen, tabShown } from './on-screen.js';
import { send } from './send.js';
import type { TabWindow } from './window.js';

/** What each Tab's renderer is told about being seen: in front of the person, and drawn at all. */
export class TabPresence {
  private readonly book: TabBook;
  private readonly window: TabWindow;
  private readonly refreshServerVisibility: () => void;

  constructor(book: TabBook, window: TabWindow, refreshServerVisibility: () => void = () => undefined, private readonly isPreviewSelected: () => boolean = () => false) {
    this.book = book;
    this.window = window;
    this.refreshServerVisibility = refreshServerVisibility;
  }

  onScreenFrom(sender: WebContents): TabPresenceFacts {
    const facts = { isActive: !this.isPreviewSelected() && sender.id === this.book.activeContents()?.id, isWindowFocused: this.window.window.isFocused(), isPinned: tabsOnScreenPinned() };
    return { isOnScreen: tabOnScreen(facts), isShown: tabShown(facts) };
  }

  pushOnScreen(): void {
    this.refreshServerVisibility();
    for (const id of this.book.tabIds) {
      const contents = this.book.contentsFor(id);
      if (contents !== undefined) send(contents, IPC_EMIT.tabOnScreen, this.onScreenFrom(contents));
    }
  }

  noteActiveProjectShown(by: TurnSeenShownBy): void {
    if (this.isPreviewSelected()) return;
    if (!this.window.window.isFocused()) return;
    const path = this.book.activeWorkspacePath();
    if (path !== undefined) noteProjectShown(path, by);
  }

  presenceFor(cwd: string): ProjectPresence {
    const active = this.book.activeWorkspacePath();
    return { windowFocused: this.window.window.isFocused(), projectTabActive: !this.isPreviewSelected() && active !== undefined && canonicalPath(active) === canonicalPath(cwd) };
  }
}
