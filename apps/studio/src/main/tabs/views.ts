import type { WebContents } from 'electron';
import { ViewRouting } from './view-routing.js';
import { canonicalPath } from '../lib/canonical-path.js';

export const views = new ViewRouting();

const watched = new Set<number>();
const leaving = new Set<(viewId: number) => void>();

/** Called for a view that stops showing a Project, so nothing it reported stays addressable (ONL-3503). */
export function onViewLeaving(listener: (viewId: number) => void): void {
  leaving.add(listener);
}

function left(viewId: number): void {
  views.unregister(viewId);
  for (const listener of [...leaving]) listener(viewId);
}

/** Called on every navigation and again at session start; the `destroyed` hook attaches once per sender (ONL-2226). */
export function registerView(sender: WebContents, cwd: string): void {
  views.register(sender.id, cwd, {
    send: (channel, payload) => {
      if (!sender.isDestroyed()) sender.send(channel, payload);
    },
  });
  if (!watched.has(sender.id)) {
    watched.add(sender.id);
    sender.once('destroyed', () => {
      watched.delete(sender.id);
      left(sender.id);
    });
  }
}

export function unregisterView(sender: WebContents): void {
  left(sender.id);
}

export function workspaceOf(viewId: number): string | undefined {
  return views.workspaceOf(viewId);
}

export function openWorkspaces(): ReadonlySet<string> {
  return views.openWorkspaces();
}

export function hasOpenProjectView(cwd: string): boolean {
  const target = canonicalPath(cwd);
  return Array.from(openWorkspaces()).some((open) => canonicalPath(open) === target);
}

let projectTabs: ((cwd: string) => boolean) | undefined;

/** Seated rather than imported: the tab host reaches most of main, and canvas is one of the modules it reaches. */
export function seatProjectTabs(has: (cwd: string) => boolean): void {
  projectTabs = has;
}

/** A tab of the Project, whether or not its renderer has registered: a tab that is still opening has its Frames on their way (ONL-3503). */
export function hasProjectTab(cwd: string): boolean {
  return projectTabs === undefined ? hasOpenProjectView(cwd) : projectTabs(cwd);
}
