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
const LAUNCH_ONLY: ReadonlySet<FlagKey> = new Set(['task-manager', 'machine-check', 'local-mcp-server']);

let remote: Partial<Record<FlagKey, boolean>> | undefined;
let unanswered: FlagKey[] = [];
type Setup = { phase: 'waiting'; runs: (() => void)[] } | { phase: 'failed' };
let setup = new Map<FlagKey, Setup>();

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
  const current = setup.get(key);
  if (current?.phase === 'failed') return;
  setup.set(key, { phase: 'waiting', runs: [...(current?.runs ?? []), run] });
}

/** A flag marked `onAtFirstSignIn` that had no answer at launch may turn on, never off, at the first signed-in read (ONL-3608). */
export function followFirstSignedInRead(provider: object, announce: (read: FirstSignedInRead) => void): void {
  const onRead: unknown = Reflect.get(provider, 'onFlagsRead');
  const resolver: unknown = Reflect.get(provider, 'flag');
  if (typeof onRead !== 'function' || typeof resolver !== 'function' || unanswered.length === 0) return;
  type Subscription = { phase: 'listening'; stop?: () => void } | { phase: 'finished' };
  const subscription: { current: Subscription } = { current: { phase: 'listening' } };
  const hear = (scope: FlagReadScope): void => {
    const current = subscription.current;
    if (scope !== 'account' || current.phase === 'finished') return;
    subscription.current = { phase: 'finished' };
    current.stop?.();
    const read = applySignedInRead(resolver as FlagResolver);
    if (read.turnedOn.length > 0 || read.failed.length > 0) announce(read);
  };
  let stop: unknown;
  try {
    stop = (onRead as OnFlagsRead)(hear);
  } catch {
    return;
  }
  if (typeof stop !== 'function') return;
  if (subscription.current.phase === 'finished') stop();
  else subscription.current.stop = stop as () => void;
}

function applySignedInRead(resolver: FlagResolver): FirstSignedInRead {
  const keys = unanswered;
  unanswered = [];
  return applyEnables(keys, resolver);
}

export function applyRefreshedFlags(answers: Readonly<Partial<Record<FlagKey, boolean>>>): FirstSignedInRead {
  const keys = (Object.keys(FLAGS) as FlagKey[]).filter((key) => !LAUNCH_ONLY.has(key) && !flagOn(key));
  return applyEnables(keys, (key) => answers[key]);
}

function applyEnables(keys: readonly FlagKey[], resolver: FlagResolver): FirstSignedInRead {
  const turnedOn: FlagKey[] = [];
  const failed: { key: FlagKey; error: unknown }[] = [];
  for (const key of keys) {
    const current = setup.get(key);
    if (current?.phase === 'failed') continue;
    let value: boolean | undefined;
    try {
      value = resolver(key);
    } catch {
      continue;
    }
    if (value !== true || remote === undefined) continue;
    const previous = remote[key];
    remote[key] = true;
    if (!flagOn(key)) continue;
    setup.delete(key);
    const errors: unknown[] = [];
    for (const run of current?.runs ?? []) {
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
    remote[key] = previous;
    setup.set(key, { phase: 'failed' });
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
  setup = new Map();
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
