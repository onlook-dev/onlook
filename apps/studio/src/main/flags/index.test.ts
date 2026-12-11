import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { build, type Rollup } from 'vite';
import { FLAGS, flagOn, followFirstSignedInRead, primeFlags, rendererFlags, resetFlagsForTesting, whenFlagOn, type FirstSignedInRead, type FlagKey, type FlagReadScope, type FlagResolver } from './index.js';

// Bun reads `import.meta.env` from the process environment, so a `.env` entry would otherwise bake a default into the unbuilt `flagOn`.
const ENV_KEYS = ['STUDIO_FLAGS', 'MAIN_VITE_FLAG_DEFAULTS'] as const;
const saved = ENV_KEYS.map((key) => process.env[key]);

beforeEach(() => {
  for (const key of ENV_KEYS) delete process.env[key];
});

afterEach(() => {
  ENV_KEYS.forEach((key, index) => {
    const value = saved[index];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  });
});

test('GitHub import leaves the renderer flag payload unchanged while off', () => {
  const off = rendererFlags();
  expect(Object.keys(off)).not.toContain('githubImport');
  process.env['STUDIO_FLAGS'] = 'github-import';
  expect(rendererFlags()).toStrictEqual({ ...off, githubImport: true });
});

test('website attribution linking defaults off and supports team-first provider targeting', async () => {
  expect(FLAGS['web-attribution-link'].default).toBe(false);
  expect(flagOn('web-attribution-link')).toBe(false);
  const flags = await builtFlags([]);
  expect(flags.flagOn('web-attribution-link')).toBe(false);
  flags.primeFlags((key) => key === 'web-attribution-link');
  expect(flags.flagOn('web-attribution-link')).toBe(true);
  process.env['STUDIO_FLAGS'] = '-web-attribution-link';
  expect(flags.flagOn('web-attribution-link')).toBe(false);
  const baked = await builtFlags(['web-attribution-link']);
  delete process.env['STUDIO_FLAGS'];
  expect(baked.flagOn('web-attribution-link')).toBe(true);
});

test('touched files defaults off and opts in through the renderer payload', async () => {
  expect(flagOn('touched-files')).toBe(false);
  expect(rendererFlags().touchedFiles).toBeUndefined();
  const flags = await builtFlags([]);
  flags.primeFlags((key) => key === 'touched-files');
  expect(flags.flagOn('touched-files')).toBe(true);
  process.env['STUDIO_FLAGS'] = 'touched-files';
  expect(rendererFlags().touchedFiles).toBe(true);
});

async function builtFlags(defaults: string[]): Promise<{ flagOn: (key: FlagKey) => boolean; primeFlags: (resolver: FlagResolver | undefined) => void }> {
  const output = await build({
    configFile: false,
    logLevel: 'silent',
    define: { 'import.meta.env.MAIN_VITE_FLAG_DEFAULTS': JSON.stringify(defaults.join(',')) },
    build: {
      ssr: true,
      write: false,
      minify: false,
      rollupOptions: {
        input: `${import.meta.dirname}/index.ts`,
        preserveEntrySignatures: 'strict',
        output: { format: 'es' },
      },
    },
  }) as Rollup.RollupOutput;
  const chunk = output.output.find((entry) => entry.type === 'chunk');
  if (!chunk || chunk.type !== 'chunk') throw new Error('Flag build produced no module');
  const source = `${chunk.code}\nvoid "${crypto.randomUUID()}";`;
  return await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`) as {
    flagOn: (key: FlagKey) => boolean;
    primeFlags: (resolver: FlagResolver | undefined) => void;
  };
}

async function builtFlagOn(defaults: string[]): Promise<(key: FlagKey) => boolean> {
  return (await builtFlags(defaults)).flagOn;
}

test('sections is on for every build unless STUDIO_FLAGS turns it off (ONL-2661)', async () => {
  expect(flagOn('sections')).toBe(true);
  expect((await builtFlagOn([]))('sections')).toBe(true);
  process.env['STUDIO_FLAGS'] = 'sections';
  expect(flagOn('sections')).toBe(true);
});

test('connectors defaults off and follows the PostHog flag answer or explicit override', async () => {
  const flags = await builtFlags([]);
  expect(flags.flagOn('connectors')).toBe(false);
  flags.primeFlags((key) => key === 'connectors');
  expect(flags.flagOn('connectors')).toBe(true);
  const disabled = await builtFlags([]);
  disabled.primeFlags(() => false);
  expect(disabled.flagOn('connectors')).toBe(false);
  process.env['STUDIO_FLAGS'] = 'connectors';
  expect(disabled.flagOn('connectors')).toBe(true);
});

test('baked teams enables the flag without a runtime override', async () => {
  expect((await builtFlagOn(['teams']))('teams')).toBe(true);
});

test('runtime STUDIO_FLAGS forces teams on with nothing baked', async () => {
  const built = await builtFlagOn([]);
  process.env['STUDIO_FLAGS'] = ' other, teams, ';
  expect(flagOn('teams')).toBe(true);
  expect(built('teams')).toBe(true);
  process.env['STUDIO_FLAGS'] = 'other';
  expect(built('teams')).toBe(false);
});

test('an empty runtime override does not disable a baked default', async () => {
  process.env['STUDIO_FLAGS'] = '';
  expect((await builtFlagOn(['teams']))('teams')).toBe(true);
});

test('a default-off flag stays off in a build that bakes teams alone', async () => {
  expect(flagOn('connectors')).toBe(false);
  expect((await builtFlagOn([]))('connectors')).toBe(false);
  expect((await builtFlagOn(['teams']))('connectors')).toBe(false);
});

test('lookup order is override then provider then build then compiled default', async () => {
  const flags = await builtFlags(['connectors', 'teams']);
  flags.primeFlags(() => false);
  expect(flags.flagOn('teams')).toBe(false);
  process.env['STUDIO_FLAGS'] = 'teams';
  expect(flags.flagOn('teams')).toBe(true);
  expect(flags.flagOn('connectors')).toBe(false);
  const enabled = await builtFlags([]);
  enabled.primeFlags(() => true);
  expect(enabled.flagOn('connectors')).toBe(true);
});

test('unknown keys are ignored because only registry keys reach the provider', async () => {
  const flags = await builtFlags([]);
  const calls: string[] = [];
  const provider: Record<string, boolean> = { connectors: true, unknown: true };
  flags.primeFlags((key) => { calls.push(key); return provider[key]; });
  expect(calls).toEqual(Object.keys(FLAGS));
  expect(calls).not.toContain('unknown');
  expect(flags.flagOn('connectors')).toBe(true);
  expect(flags.flagOn('teams')).toBe(false);
});

test('no provider means no change to source or build defaults', async () => {
  for (const defaults of [[], ['teams'], ['connectors', 'teams']]) {
    const flags = await builtFlags(defaults);
    flags.primeFlags(undefined);
    for (const key of Object.keys(FLAGS) as FlagKey[]) expect(flags.flagOn(key)).toBe(defaults.includes(key) || FLAGS[key].default);
    process.env['STUDIO_FLAGS'] = 'connectors';
    expect(flags.flagOn('connectors')).toBe(true);
    delete process.env['STUDIO_FLAGS'];
  }
});

test('undefined provider values fall through to build and compiled defaults', async () => {
  const flags = await builtFlags(['teams']);
  flags.primeFlags(() => undefined);
  expect(flags.flagOn('teams')).toBe(true);
  expect(flags.flagOn('connectors')).toBe(false);
});

test('provider values resolve only once at boot and stay pinned for every read', async () => {
  const flags = await builtFlags([]);
  let value = true;
  let calls = 0;
  flags.primeFlags(() => { calls += 1; return value; });
  value = false;
  flags.primeFlags(() => { throw new Error('must not re-prime'); });
  for (let read = 0; read < 3; read += 1) expect(flags.flagOn('teams')).toBe(true);
  expect(calls).toBe(Object.keys(FLAGS).length);
});

test('invalid or throwing provider values leave defaults defined', async () => {
  const flags = await builtFlags(['teams']);
  flags.primeFlags((key) => {
    if (key === 'connectors') return 'on' as unknown as boolean;
    if (key === 'teams') throw new Error('unavailable');
    return false;
  });
  expect(flags.flagOn('connectors')).toBe(false);
  expect(flags.flagOn('teams')).toBe(true);
});

test('a -key entry in STUDIO_FLAGS forces a flag off over every other source', async () => {
  const flags = await builtFlags(['teams']);
  flags.primeFlags(() => true);
  process.env['STUDIO_FLAGS'] = 'connectors, -teams';
  expect(flags.flagOn('teams')).toBe(false);
  expect(flags.flagOn('connectors')).toBe(true);
  process.env['STUDIO_FLAGS'] = 'teams,-teams';
  expect(flags.flagOn('teams')).toBe(false);
});

test('every first-run moment is off for a build that bakes none, so a customer sees main (ONL-2901)', async () => {
  const moments: FlagKey[] = ['frame-covers', 'rail-foot', 'invite-tip', 'start-control', 'prompt-tip', 'blank-first-moment', 'machine-check'];
  const built = await builtFlagOn([]);
  for (const key of moments) expect(built(key)).toBe(false);
  const baked = await builtFlagOn(moments);
  for (const key of moments) expect(baked(key)).toBe(true);
});

describe('a marked flag with no answer at launch, at the first signed-in read (ONL-3608)', () => {
  let hear: ((scope: FlagReadScope) => void) | undefined;
  let stopped = 0;
  const onFlagsRead = (listener: (scope: FlagReadScope) => void) => {
    hear = listener;
    return () => { stopped += 1; };
  };
  let cache: Partial<Record<FlagKey, boolean>>;
  const flag: FlagResolver = (key) => cache[key];
  let heard: FirstSignedInRead[];
  const announce = (read: FirstSignedInRead) => { heard.push(read); };

  beforeEach(() => {
    resetFlagsForTesting();
    hear = undefined;
    stopped = 0;
    cache = {};
    heard = [];
  });

  afterEach(() => {
    resetFlagsForTesting();
  });

  test('only flags that opt in may turn on mid-launch, and each defaults off', () => {
    const marked = (Object.keys(FLAGS) as FlagKey[]).filter((key) => (FLAGS[key] as { onAtFirstSignIn?: true }).onAtFirstSignIn === true);
    expect(marked.sort()).toEqual(['cloud-mcp', 'outside-agent-setup']);
    for (const key of marked) expect(FLAGS[key].default).toBe(false);
  });

  test('reads the provider module by key, so a module namespace that exports onFlagsRead is heard', async () => {
    const source = 'export const flag = (key) => globalThis.__onl3608?.[key]; export function onFlagsRead(listener) { globalThis.__onl3608hear = listener; return () => {}; }';
    const provider = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`) as object;
    const shared = globalThis as unknown as { __onl3608?: Record<string, boolean>; __onl3608hear?: (scope: FlagReadScope) => void };
    try {
      primeFlags(Reflect.get(provider, 'flag') as FlagResolver);
      followFirstSignedInRead(provider, announce);
      shared.__onl3608 = { 'outside-agent-setup': true };
      shared.__onl3608hear?.('account');
      expect(flagOn('outside-agent-setup')).toBe(true);
    } finally {
      delete shared.__onl3608;
      delete shared.__onl3608hear;
    }
  });

  test('turns on the marked flags the signed-in answer turns on, runs what waited on them and announces the renderer payload', () => {
    primeFlags(flag);
    const ran: string[] = [];
    whenFlagOn('outside-agent-setup', () => ran.push('setup'));
    whenFlagOn('cloud-mcp', () => ran.push('relay'));
    followFirstSignedInRead({ flag, onFlagsRead }, announce);
    expect(rendererFlags().outsideAgentSetup).toBeUndefined();
    cache = { 'outside-agent-setup': true, 'cloud-mcp': true };
    hear?.('install');
    expect(heard).toEqual([]);
    expect(ran).toEqual([]);
    hear?.('account');
    expect(flagOn('outside-agent-setup')).toBe(true);
    expect(flagOn('cloud-mcp')).toBe(true);
    expect(ran.sort()).toEqual(['relay', 'setup']);
    expect(heard).toHaveLength(1);
    expect([...(heard[0]?.turnedOn ?? [])].sort()).toEqual(['cloud-mcp', 'outside-agent-setup']);
    expect(heard[0]?.flags).toMatchObject({ cloudMcp: true, outsideAgentSetup: true });
    expect(stopped).toBe(1);
  });

  test('a launch whose other flags had saved answers still turns on a marked flag that had none', () => {
    cache = { teams: false, connectors: true, 'cloud-mcp': true };
    primeFlags(flag);
    followFirstSignedInRead({ flag, onFlagsRead }, announce);
    cache = { teams: true, connectors: false, 'cloud-mcp': true, 'outside-agent-setup': true };
    hear?.('account');
    expect(flagOn('outside-agent-setup')).toBe(true);
    expect(flagOn('teams')).toBe(false);
    expect(flagOn('connectors')).toBe(true);
    expect(heard[0]?.turnedOn).toEqual(['outside-agent-setup']);
  });

  test('a marked flag that had an answer at launch never changes under the running app', () => {
    cache = { 'outside-agent-setup': false, 'cloud-mcp': false };
    primeFlags(flag);
    followFirstSignedInRead({ flag, onFlagsRead }, announce);
    expect(hear).toBeUndefined();
    cache = { 'outside-agent-setup': true, 'cloud-mcp': true };
    expect(flagOn('outside-agent-setup')).toBe(false);
  });

  test('a flag that did not opt in keeps its launch value whatever the signed-in answer says', () => {
    primeFlags(flag);
    followFirstSignedInRead({ flag, onFlagsRead }, announce);
    cache = { sections: false, connectors: true, 'machine-check': true, 'outside-agent-setup': true };
    hear?.('account');
    expect(flagOn('sections')).toBe(true);
    expect(flagOn('connectors')).toBe(false);
    expect(flagOn('machine-check')).toBe(false);
    expect(heard[0]?.turnedOn).toEqual(['outside-agent-setup']);
  });

  test('only the first signed-in read counts, and an answer that turns nothing on announces nothing', () => {
    primeFlags(flag);
    let ran = 0;
    whenFlagOn('outside-agent-setup', () => { ran += 1; });
    followFirstSignedInRead({ flag, onFlagsRead }, announce);
    cache = { 'outside-agent-setup': false };
    hear?.('account');
    cache = { 'outside-agent-setup': true };
    hear?.('account');
    expect(flagOn('outside-agent-setup')).toBe(false);
    expect(heard).toEqual([]);
    expect(ran).toBe(0);
  });

  test('STUDIO_FLAGS forcing a flag off still wins over the signed-in answer', () => {
    process.env['STUDIO_FLAGS'] = '-cloud-mcp';
    primeFlags(flag);
    let ran = 0;
    whenFlagOn('cloud-mcp', () => { ran += 1; });
    followFirstSignedInRead({ flag, onFlagsRead }, announce);
    cache = { 'cloud-mcp': true, 'outside-agent-setup': true };
    hear?.('account');
    expect(flagOn('cloud-mcp')).toBe(false);
    expect(ran).toBe(0);
    expect(heard[0]?.turnedOn).toEqual(['outside-agent-setup']);
  });

  test('a flag whose waiting step throws stays off, is reported, and is left out of what the tabs hear', () => {
    primeFlags(flag);
    let ran = 0;
    whenFlagOn('cloud-mcp', () => { throw new Error('relay'); });
    whenFlagOn('cloud-mcp', () => { ran += 1; });
    followFirstSignedInRead({ flag, onFlagsRead }, announce);
    cache = { 'cloud-mcp': true, 'outside-agent-setup': true };
    hear?.('account');
    expect(ran).toBe(1);
    expect(flagOn('cloud-mcp')).toBe(false);
    expect(flagOn('outside-agent-setup')).toBe(true);
    expect(heard[0]?.failed.map(({ key }) => key)).toEqual(['cloud-mcp']);
    expect(heard[0]?.turnedOn).toEqual(['outside-agent-setup']);
    expect(heard[0]?.flags.cloudMcp).toBeUndefined();
    expect(heard[0]?.flags.outsideAgentSetup).toBe(true);
  });

  test('a provider that replays a read while subscribing, or returns no way to stop, is still heard once', () => {
    primeFlags(flag);
    cache = { 'outside-agent-setup': true };
    let replay: ((scope: FlagReadScope) => void) | undefined;
    const replaying = (listener: (scope: FlagReadScope) => void) => {
      replay = listener;
      listener('account');
      return () => { stopped += 1; };
    };
    expect(() => followFirstSignedInRead({ flag, onFlagsRead: replaying }, announce)).not.toThrow();
    expect(flagOn('outside-agent-setup')).toBe(true);
    expect(stopped).toBe(1);
    replay?.('account');
    expect(heard).toHaveLength(1);

    resetFlagsForTesting();
    heard = [];
    primeFlags(() => undefined);
    let late: ((scope: FlagReadScope) => void) | undefined;
    followFirstSignedInRead({ flag, onFlagsRead: (listener: (scope: FlagReadScope) => void) => { late = listener; return undefined; } }, announce);
    late?.('account');
    late?.('account');
    expect(flagOn('outside-agent-setup')).toBe(true);
    expect(heard).toHaveLength(1);
  });

  test('a step waits only on a flag that may turn on, and runs at once when its flag is already on', () => {
    primeFlags(flag);
    let ran = 0;
    whenFlagOn('sections', () => { ran += 1; });
    whenFlagOn('teams', () => { ran += 10; });
    followFirstSignedInRead({ flag, onFlagsRead }, announce);
    cache = { teams: true, 'cloud-mcp': true };
    hear?.('account');
    expect(ran).toBe(1);
  });

  test('a provider without the signal, a throwing subscribe, or a source build never changes a flag', () => {
    primeFlags(undefined);
    followFirstSignedInRead({ flag, onFlagsRead }, announce);
    expect(hear).toBeUndefined();
    resetFlagsForTesting();
    primeFlags(flag);
    followFirstSignedInRead({ flag }, announce);
    expect(hear).toBeUndefined();
    expect(() => followFirstSignedInRead({ flag, onFlagsRead: () => { throw new Error('subscribe'); } }, announce)).not.toThrow();
  });
});
