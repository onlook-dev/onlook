import type { HarnessId, StartHold } from '@studio/events';
import { projectHarness } from '../agent-host/project-harness.js';
import { wslProject } from '../env/wsl.js';
import { isStarterServedProject } from '../server/index.js';
import { projectShownInPlace } from '../workspace/store.js';
import { createStartHolds, setupUsable, shownHold } from './start-hold.js';

export const startHolds = createStartHolds({ isWsl: (cwd) => wslProject(cwd) !== undefined });

export function noteSetupSettled(harness: HarnessId, status: string): void {
  const usable = setupUsable(harness, status);
  if (usable !== undefined) startHolds.setupSettled(harness, usable);
}

let localAgentApps: () => boolean = () => false;
const appListeners = new Set<() => void>();

export function offerLocalAgentApps(read: () => boolean): void {
  localAgentApps = read;
}

export function noteLocalAgentAppsChanged(): void {
  for (const listener of [...appListeners]) listener();
}

export function observeStartHolds(listener: () => void): () => void {
  const unsubscribe = startHolds.subscribe(listener);
  appListeners.add(listener);
  return () => {
    unsubscribe();
    appListeners.delete(listener);
  };
}

export function startHoldFor(cwd: string): StartHold | null {
  const held = startHolds.read(cwd, projectHarness(cwd));
  return held === null ? null : { ...held, hasLocalAgentApp: localAgentApps() };
}

export function shownStartHold(cwd: string, hasSavedSetup: boolean): StartHold | null {
  return shownHold({ hasSavedSetup, isStarterServed: isStarterServedProject(cwd), isShownInPlace: projectShownInPlace(cwd) }, () => startHoldFor(cwd));
}
