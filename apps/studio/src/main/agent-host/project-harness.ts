import { isInPlaceWorkspace, type HarnessId } from '@studio/events';
import { canonicalPath } from '../lib/canonical-path.js';
import { pinnedHarness } from '../onboarding/state.js';
import { knownProject, setProjectHarness } from '../workspace/store.js';
import { selectedHarness } from './appserver/index.js';
import { readArchivedChats } from './chat-history.js';
import { STORED_HARNESSES } from './harness.js';
import { harnessIdOf, sessionUpdatedAt, type SessionHarness } from './sessions.js';
import { hasAgentAnswer } from './transcript-protocol.js';
import { answeredTranscripts } from './transcript.js';

const neverAnswered = new Set<string>();
const answeredChats = new Map<string, readonly SessionHarness[]>();
const asking = new Map<string, Promise<void>>();
const registrations = new Map<string, number>();

/**
 * Awaited before a Project from before the Harness field picks one: reading its saved chats on this
 * thread holds the window for as long as they take to parse (ONL-3441).
 */
export function prefetchProjectHarness(cwd: string): Promise<void> {
  const key = canonicalPath(cwd);
  if (answeredChats.has(key) || neverAnswered.has(key)) return Promise.resolve();
  if (knownProject(cwd)?.harness !== undefined) return Promise.resolve();
  const asked = asking.get(key);
  if (asked !== undefined) return asked;
  const registration = registrations.get(key) ?? 0;
  const run = answeredTranscripts(cwd)
    // Not for the Project registered here since: its answer is about chats that are gone.
    .then((answered) => { if ((registrations.get(key) ?? 0) === registration) answeredChats.set(key, answered); })
    .catch(() => undefined)
    // Its own entry: a later ask for this path is a different question, still waiting on its answer.
    .finally(() => { if (asking.get(key) === run) asking.delete(key); });
  asking.set(key, run);
  return run;
}

/** Called with the chats: a Project registered at this path next is a different Project (ONL-3441). */
export function forgetProjectHarness(cwd: string): void {
  const key = canonicalPath(cwd);
  registrations.set(key, (registrations.get(key) ?? 0) + 1);
  neverAnswered.delete(key);
  answeredChats.delete(key);
  asking.delete(key);
}

/** A Project that never got an answer follows the Settings default (ONL-2914). */
export function projectHarness(cwd: string): HarnessId {
  if (onlyClaudeRuns(cwd)) return 'claude';
  return pinnedHarness() ?? boundHarness(cwd) ?? selectedHarness();
}

/** Codex runs every command unasked, so in the person's own folder only Claude, whose destructive commands Onlook stops, runs (ONL-3462). */
export function onlyClaudeRuns(cwd: string): boolean {
  const record = knownProject(cwd);
  return record !== undefined && isInPlaceWorkspace(record);
}

export function bindProjectHarness(cwd: string, harness: SessionHarness): void {
  const record = knownProject(cwd);
  if (record === undefined || record.harness !== undefined) return;
  setProjectHarness(cwd, harnessIdOf(harness));
}

function boundHarness(cwd: string): HarnessId | undefined {
  const record = knownProject(cwd);
  if (record === undefined) return undefined;
  if (record.harness !== undefined) return record.harness;
  const key = canonicalPath(cwd);
  if (neverAnswered.has(key)) return undefined;
  const chats = answeredChats.get(key);
  // Nothing to read the history from yet, so the Project follows the Settings default until there is.
  if (chats === undefined) {
    void prefetchProjectHarness(cwd);
    return undefined;
  }
  const ran = historyHarness(cwd, chats);
  if (ran === undefined) {
    neverAnswered.add(key);
    return undefined;
  }
  setProjectHarness(cwd, ran);
  return ran;
}

/** For Projects from before the field: the runtime that answered here, the later-opened one when both did. */
function historyHarness(cwd: string, chats: readonly SessionHarness[]): HarnessId | undefined {
  const answered = STORED_HARNESSES.filter(
    (harness) =>
      chats.includes(harness) ||
      readArchivedChats(cwd, harness).some((chat) => hasAgentAnswer(chat.events)),
  );
  const opened = (harness: SessionHarness): string => sessionUpdatedAt(cwd, harness) ?? '';
  const [latest] = answered.sort((a, b) => opened(b).localeCompare(opened(a)));
  return latest === undefined ? undefined : harnessIdOf(latest);
}

export function resetProjectHarnessCache(): void {
  neverAnswered.clear();
  answeredChats.clear();
}
