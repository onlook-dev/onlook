import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { isWindows } from '../env/platform.js';
import { type Env, userEnvSync } from '../env/shell-env.js';
import { readEnvSwitch } from '../env/switch.js';
import { log } from '../log/index.js';
import { forced } from '../onboarding/forced.js';
import { readStateFile, writeStateFile } from '../state/file.js';
import { stateRoot, stateRootOverridden } from '../state/root.js';

const logger = log('claude');

/** `home` is the CLI's own default, which an existing sign-in is keyed to; `onlook` is a directory Onlook owns (ONL-3438). */
export type ClaudeConfigPlace = 'home' | 'onlook';

/** `home` names no directory on purpose: the CLI resolves its default itself, as it did before Onlook had an opinion. */
export type ClaudeConfigLocation =
  | { readonly place: 'override'; readonly dir: string }
  | { readonly place: 'onlook'; readonly dir: string }
  | { readonly place: 'home' };

const RECORD_VERSION = 1;

function recordPath(): string {
  return join(stateRoot(), 'claude-config-location.json');
}

function onlookDir(): string {
  return join(stateRoot(), 'claude');
}

/** A record from a newer build still answers: the place is one word, and re-deciding is what moves a sign-in. */
function recorded(): ClaudeConfigPlace | undefined {
  let file;
  try {
    file = readStateFile(recordPath(), RECORD_VERSION);
  } catch {
    return undefined;
  }
  if (file.kind === 'missing') return undefined;
  const place = (file.data as { place?: unknown } | null)?.place;
  return place === 'home' || place === 'onlook' ? place : undefined;
}

function record(place: ClaudeConfigPlace): void {
  // A forced first run with no state root of its own would write the profile it is pretending not to have (ONL-2443).
  if (forced() !== undefined && !stateRootOverridden()) return;
  try {
    if (!writeStateFile(recordPath(), RECORD_VERSION, { place })) {
      logger.warn('a newer Onlook owns the Claude configuration location', { place });
    }
  } catch (error) {
    // A launch that cannot record still runs; it decides the same way again from the same directories.
    logger.error('the Claude configuration location could not be recorded', { error });
  }
}

/** The environment first, as the CLI's own Node resolves it; Bun's `homedir()` answers from the real passwd entry. */
function homeDirectory(): string {
  const own = isWindows() ? process.env['USERPROFILE'] : process.env['HOME'];
  return own === undefined || own === '' ? homedir() : own;
}

/** Either default path means a Claude setup this person already uses; the sign-in itself is never read. */
function homeSetupExists(): boolean {
  const home = homeDirectory();
  return existsSync(join(home, '.claude.json')) || existsSync(join(home, '.claude'));
}

function decide(): ClaudeConfigPlace {
  // An Onlook directory already there holds an earlier launch's sign-in, whatever the home directory looks like now.
  if (existsSync(onlookDir())) return 'onlook';
  return homeSetupExists() ? 'home' : 'onlook';
}

let chosen: ClaudeConfigPlace | undefined;

/** Decided once per install and recorded, so it cannot flip between launches. */
export function installClaudeConfigPlace(): ClaudeConfigPlace {
  if (chosen !== undefined) return chosen;
  const found = recorded();
  const place = found ?? decide();
  if (found === undefined) record(place);
  chosen = place;
  return place;
}

let hostConfigLocation: ClaudeConfigLocation | undefined;

function namedOutside(env: Env, processEnv?: NodeJS.ProcessEnv): string | undefined {
  const pinnedHere = hostConfigLocation?.place === 'onlook' ? hostConfigLocation.dir : undefined;
  for (const value of [readEnvSwitch('CLAUDE_CONFIG_DIR', processEnv), env['CLAUDE_CONFIG_DIR']]) {
    if (value !== undefined && value !== '' && value !== pinnedHere) return value;
  }
  return undefined;
}

export function claudeConfigLocation(env: Env = {}, processEnv?: NodeJS.ProcessEnv): ClaudeConfigLocation {
  const outside = namedOutside(env, processEnv);
  if (outside !== undefined) return { place: 'override', dir: outside };
  return installClaudeConfigPlace() === 'home' ? { place: 'home' } : { place: 'onlook', dir: onlookDir() };
}

/** The directory Onlook names for the CLI, or nothing to leave the CLI's own default alone. */
export function claudeConfigDir(env: Env = {}, processEnv?: NodeJS.ProcessEnv): string | undefined {
  const location = claudeConfigLocation(env, processEnv);
  return location.place === 'home' ? undefined : location.dir;
}

/** The in-process Agent SDK reads `process.env`, so the host carries what its children carry. */
export function pinClaudeConfigDirForHost(): void {
  const location = claudeConfigLocation(userEnvSync() ?? {});
  hostConfigLocation = location;
  const dir = location.place === 'home' ? undefined : location.dir;
  if (dir === undefined) delete process.env['CLAUDE_CONFIG_DIR'];
  else process.env['CLAUDE_CONFIG_DIR'] = dir;
}

export function resetClaudeConfigPlaceForTests(): void {
  chosen = undefined;
  hostConfigLocation = undefined;
}
