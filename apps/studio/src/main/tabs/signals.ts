/** Electron-free on purpose: an import of `host.ts` here pulls `BaseWindow` into every caller's unit suite (ONL-2206). */
import type { TabStatus, WorkspaceCreated } from '@studio/events';

import type { TabCommand } from '@studio/events';

export type TabCommandSource = { viewId: number } | { windowId: number };
type CommandSignal = (command: TabCommand, source: TabCommandSource) => boolean;
type WorkspaceSignal = (viewId: number, workspacePath: string | undefined) => void;
type WorkingSignal = (cwd: string, isWorking: boolean) => void;
type StatusSignal = (cwd: string, status: TabStatus | undefined) => void;
type CloseActiveSignal = () => void;
type LabelsSignal = () => void;
type BackgroundTabSignal = (sourcePath: string) => Promise<WorkspaceCreated | null> | 'at-limit' | undefined;
type SettingsSignal = () => void;

let onWorkspace: WorkspaceSignal | undefined;
let onWorking: WorkingSignal | undefined;
let onStatus: StatusSignal | undefined;
let onCloseActive: CloseActiveSignal | undefined;
let onLabels: LabelsSignal | undefined;
let onCommand: CommandSignal | undefined;
let onBackgroundTab: BackgroundTabSignal | undefined;
let onSettings: SettingsSignal | undefined;

export function observeTabSignals(observer: {
  workspace: WorkspaceSignal;
  working: WorkingSignal;
  status: StatusSignal;
  closeActive: CloseActiveSignal;
  labels: LabelsSignal;
  command: CommandSignal;
  backgroundTab: BackgroundTabSignal;
  settings: SettingsSignal;
}): void {
  onWorkspace = observer.workspace;
  onWorking = observer.working;
  onStatus = observer.status;
  onCloseActive = observer.closeActive;
  onLabels = observer.labels;
  onCommand = observer.command;
  onBackgroundTab = observer.backgroundTab;
  onSettings = observer.settings;
}

/** Settings is a modal over the Tab that asked, so no Tab is revealed (ONL-2499). */
export function requestSettingsView(): void {
  onSettings?.();
}

export function requestTabCommand(command: TabCommand, source: TabCommandSource): boolean {
  return onCommand?.(command, source) ?? false;
}

export function noteTabLabelsChanged(): void {
  onLabels?.();
}

export function noteTabWorkspace(viewId: number, workspacePath: string | undefined): void {
  onWorkspace?.(viewId, workspacePath);
}

export function noteTabWorking(cwd: string, isWorking: boolean): void {
  onWorking?.(cwd, isWorking);
}

export function noteTabStatus(cwd: string, status: TabStatus | undefined): void {
  onStatus?.(cwd, status);
}

export function requestCloseActiveTab(): void {
  onCloseActive?.();
}

export function requestBackgroundTab(sourcePath: string): Promise<WorkspaceCreated | null> | 'at-limit' | undefined {
  return onBackgroundTab?.(sourcePath);
}

export function resetTabSignals(): void {
  onWorkspace = undefined;
  onWorking = undefined;
  onStatus = undefined;
  onCloseActive = undefined;
  onLabels = undefined;
  onCommand = undefined;
  onBackgroundTab = undefined;
  onSettings = undefined;
}

let onPersonSwitched: (() => void) | undefined;

/** The front tab changed by anything but an agent: a press, a chord, a new or closed tab. An agent's background open that gives the tab back within the same turn reads as no change to whoever checks after it. */
export function observePersonSwitchingTab(observer: (() => void) | undefined): void {
  onPersonSwitched = observer;
}

export function notePersonSwitchedTab(): void {
  onPersonSwitched?.();
}

let onAgentBrought: (() => void) | undefined;

/** An agent's reveal brought a tab to the front. */
export function observeAgentBringingTab(observer: (() => void) | undefined): void {
  onAgentBrought = observer;
}

export function noteAgentBroughtTab(): void {
  onAgentBrought?.();
}
