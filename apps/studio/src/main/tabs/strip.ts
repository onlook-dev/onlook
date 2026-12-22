import { app } from 'electron';
import {
  IPC_EMIT,
  MAX_PROJECT_TABS,
  selectedWorkspaceFor,
  type ChromeSlotsPush,
  type TabPreview,
  type TabStatus,
  type TabSummary,
  type TabsState,
} from '@studio/events';
import { projectThumbnail } from '../canvas/thumbnail/index.js';
import { canonicalPath } from '../lib/canonical-path.js';
import { gitStatusCadence } from '../git-status/cadence.js';
import { readGitPillDefaults } from '../git-status/defaults.js';
import { gitStatusRowFor } from '../git-status/store.js';
import { pageShot } from '../images/page-shot.js';
import { renameProjectByUser } from '../workspace/rename.js';
import { listWorkspaces } from '../workspace/store.js';
import type { TabBook } from './book.js';
import { updateDockBadge } from './dock-badge.js';
import { logger } from './log.js';
import { tabName } from './name.js';
import { reorderedTabs } from './reorder.js';
import { send } from './send.js';
import { statusToRecord } from './status.js';
import type { TabViewPool } from './view-pool.js';
import { visibleWorktree } from './visible.js';

/** The facts about the strip that live with other pieces. */
export interface TabStripFacts {
  chrome(): ChromeSlotsPush | undefined;
  isCreatingDraft(): boolean;
  reservedOpenCount(): number;
  canReopen(): boolean;
  canGoBack(): boolean;
  canGoForward(): boolean;
}

/** What the strip shows: one chip per Tab, what each says, and the telling of every renderer when any of it moves. */
export class TabStrip {
  private readonly book: TabBook;
  private readonly views: TabViewPool;
  private readonly facts: TabStripFacts;
  /** Kept apart from each Tab's own flag: either agent finishing must not still the other's spinner. */
  private readonly outsideWorking = new Set<string>();

  constructor(book: TabBook, views: TabViewPool, facts: TabStripFacts) {
    this.book = book;
    this.views = views;
    this.facts = facts;
  }

  state(): TabsState {
    const tabs: TabSummary[] = this.book.tabIds.flatMap((id) => {
      const tab = this.book.tabById(id);
      if (!tab) return [];
      const summary: TabSummary = { id: tab.id, name: tabName(tab), purpose: this.book.purposeOf(tab) };
      if (tab.isWorking || (tab.workspacePath !== undefined && this.outsideWorking.has(canonicalPath(tab.workspacePath)))) summary.isWorking = true;
      if (tab.status !== undefined) summary.status = tab.status;
      if (tab.health !== undefined) summary.health = tab.health;
      if (tab.lifecycle?.recovery !== undefined) summary.recovery = tab.lifecycle.recovery;
      if (tab.workspacePath !== undefined) summary.workspacePath = tab.workspacePath;
      return [summary];
    });
    const selection = this.book.activation.selection;
    const selectedId = selection?.id;
    const previews = [...this.book.previews.values()].filter(record => record.surface.placement === 'attached').map(({ id, sourceId, surface }) => ({ id, sourceId, name: surface.state().name }));
    const active = selectedId === undefined ? undefined : this.book.tabById(selectedId);
    const isCreatingDraft = this.facts.isCreatingDraft();
    const chrome = this.facts.chrome();
    const isHome = selection?.kind !== 'preview' && (active === undefined || this.book.purposeOf(active) === 'projects');
    const underLimit = tabs.filter((tab) => tab.purpose === 'project').length + this.facts.reservedOpenCount() < MAX_PROJECT_TABS;
    const base = {
      tabs,
      ...(previews.length === 0 ? {} : { previews }),
      // On Projects the `+` offers New Blank Draft alone; `sourceForActive()` reaches the registry off disk, so it goes last (ONL-3410).
      canCreate: this.book.hasReachedProduct() && !isCreatingDraft && underLimit && (isHome || this.book.sourceForActive() !== undefined),
      isCreatingDraft,
      isHome,
      ...(chrome !== undefined && chrome.tabId === selectedId ? { chrome } : {}),
      ...(this.facts.canReopen() ? { canReopen: true as const } : {}),
      ...(selection?.kind !== 'preview' && this.facts.canGoBack() ? { canGoBack: true as const } : {}),
      ...(selection?.kind !== 'preview' && this.facts.canGoForward() ? { canGoForward: true as const } : {}),
    };
    const state = selectedId === undefined ? base : { ...base, activeId: selectedId };
    return state;
  }

  previewOf(tabId: string): TabPreview {
    const path = this.book.tabById(tabId)?.workspacePath;
    if (path === undefined) {
      const picture = pageShot(tabId)?.picture;
      return picture === undefined ? {} : { previewUrl: picture };
    }
    const thumb = projectThumbnail(path);
    const row = gitStatusRowFor(path);
    return {
      ...(thumb === undefined ? {} : { previewUrl: thumb.url, editedAt: new Date(thumb.mtimeMs).toISOString() }),
      ...(row === undefined ? {} : { git: { row, defaults: readGitPillDefaults() } }),
    };
  }

  broadcast(): void {
    const state = this.state();
    updateDockBadge(state, app.dock);
    gitStatusCadence()?.aim(visibleWorktree(state));
    for (const contents of this.views.everyRenderer()) {
      send(contents, IPC_EMIT.tabsChanged, state);
    }
  }

  noteContext(viewId: number, repoIdentity: string | undefined): void {
    const tab = this.book.tabForViewId(viewId);
    if (!tab) return;
    this.views.noteActivity(tab.id);
    const source =
      repoIdentity === undefined
        ? undefined
        : selectedWorkspaceFor({ kind: 'workspace', repoIdentity }, listWorkspaces())?.sourcePath;
    this.book.setContextSource(tab, source);
    this.broadcast();
  }

  noteWorking(cwd: string, isWorking: boolean): void {
    const key = canonicalPath(cwd);
    let changed = false;
    for (const tab of this.book.everyTab()) {
      if (tab.workspacePath === undefined) continue;
      if (canonicalPath(tab.workspacePath) !== key) continue;
      // An agent reaching this project is activity, whether or not the flag moved.
      this.views.noteActivity(tab.id);
      if (tab.idle !== undefined) void this.views.resume(tab).catch((error: unknown) => logger.warn('resuming a working tab failed', { tab_id: tab.id, error }));
      if (tab.isWorking === isWorking) continue;
      this.book.setWorking(tab, isWorking);
      changed = true;
    }
    if (changed) this.broadcast();
  }

  noteOutsideWorking(cwd: string, isWorking: boolean): void {
    const key = canonicalPath(cwd);
    if (this.outsideWorking.has(key) === isWorking) return;
    if (isWorking) this.outsideWorking.add(key);
    else this.outsideWorking.delete(key);
    this.broadcast();
  }

  noteStatus(cwd: string, status: TabStatus | undefined): void {
    const key = canonicalPath(cwd);
    let changed = false;
    for (const tab of this.book.everyTab()) {
      if (tab.workspacePath === undefined) continue;
      if (canonicalPath(tab.workspacePath) !== key) continue;
      this.views.noteActivity(tab.id);
      if (tab.idle !== undefined) void this.views.resume(tab).catch((error: unknown) => logger.warn('resuming a changed tab failed', { tab_id: tab.id, error }));
      const next = statusToRecord(status, tab.id === this.book.selectedId);
      if (tab.status === next) continue;
      this.book.setStatus(tab, next);
      changed = true;
    }
    if (changed) this.broadcast();
  }

  /** Renaming a tab renames its project; there is no separate tab name. */
  rename(tabId: string, name: string): void {
    const tab = this.book.tabById(tabId);
    if (!tab || tab.workspacePath === undefined) return;
    renameProjectByUser(tab.workspacePath, name);
  }

  /** `toIndex` counts PROJECT tabs — the only sequence the user sees; `reorderedTabs` maps it onto the full order (ONL-2364). */
  reorder(tabId: string, toIndex: number): void {
    const visible = this.state().tabs.filter((tab) => tab.purpose === 'project').map((tab) => tab.id);
    const next = reorderedTabs(this.book.tabIds, visible, tabId, toIndex);
    if (next === this.book.tabIds) return;
    this.book.reorder(next);
    this.broadcast();
    // The drag landed in memory only until here; the new order is what relaunch reads (ONL-2324).
    this.book.persist();
  }
}
