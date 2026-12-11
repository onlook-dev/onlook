import { FLAGS, RENDERER_FLAGS, type FlagKey, type StudioFlags } from '@studio/events';
import { devSwitches } from '../env/dev-switches.js';

export { FLAGS, type FlagKey };
export type FlagResolver = (key: FlagKey) => boolean | undefined;
export type FlagReadScope = 'install' | 'account';
type OnFlagsRead = (listener: (scope: FlagReadScope) => void) => unknown;
export interface FirstSignedInRead {
  flags: StudioFlags;
  turnedOn: readonly FlagKey[];
  failed: readonly { key: FlagKey; error: unknown }[];
}

const ON_AT_FIRST_SIGN_IN = (Object.keys(FLAGS) as FlagKey[]).filter((key) => (FLAGS[key] as { onAtFirstSignIn?: true }).onAtFirstSignIn === true);

let remote: Partial<Record<FlagKey, boolean>> | undefined;
let unanswered: FlagKey[] = [];
let waiting = new Map<FlagKey, (() => void)[]>();

export function primeFlags(resolver: FlagResolver | undefined): void {
  if (remote !== undefined) return;
  remote = {};
  if (resolver === undefined) return;
  for (const key of Object.keys(FLAGS) as FlagKey[]) {
    try {
      const value = resolver(key);
      if (typeof value === 'boolean') remote[key] = value;
    } catch {
      continue;
    }
  }
  const answered = remote;
  unanswered = ON_AT_FIRST_SIGN_IN.filter((key) => answered[key] === undefined);
}

/** Runs `run` now if the flag is on, or once the first signed-in read turns it on (ONL-3608). */
export function whenFlagOn(key: FlagKey, run: () => void): void {
  if (flagOn(key)) {
    run();
    return;
  }
  if (!ON_AT_FIRST_SIGN_IN.includes(key)) return;
  waiting.set(key, [...(waiting.get(key) ?? []), run]);
}

/** A flag marked `onAtFirstSignIn` that had no answer at launch may turn on, never off, at the first signed-in read (ONL-3608). */
export function followFirstSignedInRead(provider: object, announce: (read: FirstSignedInRead) => void): void {
  const onRead: unknown = Reflect.get(provider, 'onFlagsRead');
  const resolver: unknown = Reflect.get(provider, 'flag');
  if (typeof onRead !== 'function' || typeof resolver !== 'function' || unanswered.length === 0) return;
  let isDone = false;
  let stop: unknown;
  const hear = (scope: FlagReadScope): void => {
    if (scope !== 'account' || isDone) return;
    isDone = true;
    if (typeof stop === 'function') stop();
    const read = applySignedInRead(resolver as FlagResolver);
    if (read.turnedOn.length > 0 || read.failed.length > 0) announce(read);
  };
  try {
    stop = (onRead as OnFlagsRead)(hear);
  } catch {
    return;
  }
  if (isDone && typeof stop === 'function') stop();
}

function applySignedInRead(resolver: FlagResolver): FirstSignedInRead {
  const keys = unanswered;
  unanswered = [];
  const turnedOn: FlagKey[] = [];
  const failed: { key: FlagKey; error: unknown }[] = [];
  for (const key of keys) {
    let value: boolean | undefined;
    try {
      value = resolver(key);
    } catch {
      continue;
    }
    if (value !== true || remote === undefined) continue;
    remote[key] = true;
    if (!flagOn(key)) continue;
    const runs = waiting.get(key) ?? [];
    waiting.delete(key);
    const errors: unknown[] = [];
    for (const run of runs) {
      try {
        run();
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length === 0) {
      turnedOn.push(key);
      continue;
    }
    remote[key] = undefined;
    failed.push({ key, error: errors[0] });
  }
  return { flags: rendererFlags(), turnedOn, failed };
}

/** Every flag as this launch resolves it, `undefined` until `primeFlags` has run (ONL-2901). */
export function flagSnapshot(): Record<FlagKey, boolean> | undefined {
  if (remote === undefined) return undefined;
  return Object.fromEntries((Object.keys(FLAGS) as FlagKey[]).map((key) => [key, flagOn(key)])) as Record<FlagKey, boolean>;
}

export function resetFlagsForTesting(): void {
  remote = undefined;
  unanswered = [];
  waiting = new Map();
}

// `STUDIO_FLAGS` forces flags at runtime, `key` on and `-key` off, off winning; builds can enable defaults with `STUDIO_FLAG_DEFAULTS`.
export function flagOn(key: FlagKey): boolean {
  const forced = (devSwitches.flags ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (forced.includes(`-${key}`)) return false;
  const baked = (import.meta.env?.MAIN_VITE_FLAG_DEFAULTS ?? '').split(',');
  return forced.includes(key) || (remote?.[key] ?? (baked.includes(key) || FLAGS[key].default));
}

// A flag answered under a name of its own is left out while off, so the payload a build without it sends is unchanged.
export function rendererFlags(): StudioFlags {
  return Object.fromEntries(RENDERER_FLAGS.filter(([key, name]) => name === key || flagOn(key)).map(([key, name]) => [name, flagOn(key)])) as StudioFlags;
}
