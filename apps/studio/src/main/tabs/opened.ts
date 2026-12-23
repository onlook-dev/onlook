import { projectKey } from '../project/key.js';
import { projectSet } from '../project/state.js';
import type { TabSelectMethod } from './telemetry.js';

/** Electron-free on purpose, as `closed.ts` is: the listener lives outside this folder. */
type OpenedListener = (workspacePath: string) => void;

let onOpened: OpenedListener | undefined;

export function observeProjectOpened(listener: OpenedListener): void {
  onOpened = listener;
}

export function resetProjectOpened(): void {
  onOpened = undefined;
  opened.clear();
}

/** Projects a Tab has already brought up; let go of when the Project's last Tab closes. */
const opened = projectSet('tabs.project-opened', { closes: true });

/**
 * Why a Tab came forward, and whether that means the person opened its Project.
 * Exhaustive so a new way of selecting a Tab has to answer the question (ONL-3621).
 */
export function opensProject(method: TabSelectMethod): boolean {
  switch (method) {
    // Main moved the selection because another Tab closed; nobody opened what took its place.
    case 'tab_closed':
      return false;
    case 'click':
    case 'hotkey_jump':
    case 'hotkey_cycle':
    case 'tab_created':
    case 'agent':
    case 'task_manager':
      return true;
  }
}

/** Told once per run of Tabs on the Project, which is how long its session lives (ONL-3621). */
export function noteProjectOpened(workspacePath: string): void {
  const key = projectKey(workspacePath);
  if (opened.has(key)) return;
  opened.add(key);
  onOpened?.(workspacePath);
}
