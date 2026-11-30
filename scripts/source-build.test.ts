import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { bold, dim, green, red, stripAnsi, yellow } from './ansi.js';
import { minimumTier } from './tier.js';

const root = join(import.meta.dirname, '..');
const appRequire = createRequire(join(root, 'apps/studio/package.json'));
const builderRequire = createRequire(appRequire.resolve('electron-builder'));
const { load } = builderRequire('js-yaml') as { load(source: string): Record<string, unknown> };
const read = (path: string): string => readFileSync(join(root, path), 'utf8');
const source = load(read('apps/studio/electron-builder.yml'));
const official = load(read('apps/studio/electron-builder.official.yml'));

function macOutput(start: string, end: string, values: Record<string, unknown> = {}): string[] {
  const script = read('scripts/cut-dmg.ts');
  const from = script.indexOf(start);
  const to = script.indexOf(end, from);
  expect(from).toBeGreaterThanOrEqual(0);
  expect(to).toBeGreaterThan(from);
  const output: string[] = [];
  runInNewContext(new Bun.Transpiler({ loader: 'ts' }).transformSync(script.slice(from, to)), {
    bold, dim, green, red, yellow, minimumTier,
    console: { log: (...messages: string[]) => output.push(...messages.map(stripAnsi)) },
    banner: (lines: string[]) => output.push(...lines.map(stripAnsi)),
    step: () => {},
    officialBuild: false,
    identity: undefined,
    notaryEnv: { env: undefined, reason: 'missing credentials' },
    notaryProfile: undefined,
    intendedTier: 'unsigned',
    requireNotarized: false,
    channel: 'latest',
    stampedVersion: undefined,
    appManifest: { version: '1.2.3' },
    ...values,
  }, { timeout: 1000 });
  return output;
}

function macPreflight(values: Record<string, unknown> = {}): string[] {
  return macOutput("step('Signing preflight');", "step('Building renderer / preload / main (electron-vite)');", values);
}

test('default source packaging has no official identity, protocol or update feed', () => {
  expect(source.appId).toBe('com.onlook.studio.source');
  expect(source.productName).toBe('Onlook Source');
  expect(source.protocols).toEqual([]);
  expect(source.publish).toBeNull();
  expect(source.generateUpdatesFilesForAllChannels).toBe(false);
});

test('official packaging retains the established identity, protocol and update feed', async () => {
  expect(official.extends).toBe('./electron-builder.yml');
  expect(official.appId).toBe('com.onlook.studio');
  expect(official.productName).toBe('Onlook');
  expect(official.protocols).toEqual([{ name: 'Onlook attribution', schemes: ['onlook'] }]);
  expect(official.publish).toEqual({ provider: 'generic', url: 'https://pub-9ae0145bf4194910900ac1b79bf65df3.r2.dev/', channel: 'latest', useMultipleRangeRequest: false });
  expect(official.generateUpdatesFilesForAllChannels).toBe(true);
  const { validateConfiguration } = builderRequire('app-builder-lib/out/util/config/config.js');
  await validateConfiguration({ ...source, ...official }, { isEnabled: false });
});

test('both native cuts select build and packaging together', () => {
  for (const path of ['scripts/cut-dmg.ts', 'scripts/cut-windows.ts']) {
    const script = read(path);
    expect(script).toContain("process.env['STUDIO_CLOUD_BUILD'] === '1'");
    expect(script).toContain("officialBuild ? 'electron-builder.official.yml' : 'electron-builder.yml'");
    expect(script).toContain("STUDIO_CLOUD_BUILD: officialBuild ? '1' : '0'");
  }
  expect(read('.github/workflows/source-build.yml')).toContain("STUDIO_CLOUD_BUILD: '0'");
});

test('local Mac cuts sign without a key and never require or rewrite an official feed', () => {
  const script = read('scripts/cut-dmg.ts');
  expect(script).toContain("if (!officialBuild && !identity) builderArgs.push('-c.mac.identity=-')");
  expect(script).toContain('(!dmg || !zip || (officialBuild && !feed))');
  expect(script).toContain('officialBuild ? patchFeedsForDmg(');
  expect(script).toContain('if (!ok && (!dirOnly || !officialBuild))');
});

test('local Mac cuts explain expected unsigned output without release credential instructions', () => {
  const script = read('scripts/cut-dmg.ts');
  const output = macPreflight().join('\n');
  expect(output).toContain('not needed for a local build');
  expect(output).not.toContain('ONLOOK_APPLE_');
  expect(output).not.toContain('~/.config/apple-notary.env');
  expect(output).not.toContain('There is no bypass');
  expect(output).not.toContain('Do not send this');
  expect(script).toContain('stampedVersion ?? appManifest.version');
  expect(script).toContain('signingGuidance(observedTier, officialBuild)');
});

test('local ad-hoc builds skip inapplicable Gatekeeper checks and list their app bundles', () => {
  const script = read('scripts/cut-dmg.ts');
  expect(script).toContain('if (assessesGatekeeper(intendedTier, officialBuild))');
  expect(script).toContain('not applicable (ad-hoc signed local build)');
  expect(script).toContain("if (!ok && (!dirOnly || !officialBuild)) throw new Error");
});

test('official Mac output retains the unsigned Developer ID banner', () => {
  expect(macPreflight({ officialBuild: true }).slice(-5)).toEqual([
    'No Developer ID identity found.',
    '',
    'This cut will be ad-hoc signed. On macOS Sequoia and later that',
    'reads to the recipient as "damaged, move to Trash" with no bypass.',
    'Usable for local testing. NOT shippable to a friendly.',
  ]);
});

test('official Mac output retains the missing-notary credential and env-file hint', () => {
  expect(macPreflight({ officialBuild: true }).filter((line) => line.startsWith('    '))).toEqual([
    '    Fill either ONLOOK_APPLE_API_KEY_CONTENT / _API_KEY_ID / _API_ISSUER (ASC key)',
    '    or ONLOOK_APPLE_ID / ONLOOK_APPLE_NOTARY_PASSWORD / ONLOOK_APPLE_TEAM_ID',
    '    in ~/.config/apple-notary.env and open a new shell.',
  ]);
});

test('official Mac output retains stamped and unstamped version lines', () => {
  const versionLine = (values: Record<string, unknown>) => macPreflight(values).find((line) => line.startsWith('  Version'));
  expect(versionLine({ officialBuild: true })).toBe('  Version ................. (from package.json) (local cut — the base, unstamped)');
  expect(versionLine({ officialBuild: true, stampedVersion: '1.2.3-beta.4' })).toBe('  Version ................. 1.2.3-beta.4 (stamped; the tree is untouched)');
  expect(versionLine({ officialBuild: false })).toBe('  Version ................. 1.2.3 (from apps/studio/package.json)');
});

test.each([
  { officialBuild: true, ticketPresent: false, expected: [
    'Stapler validate attempt 1/5',
    'Stapler validate failed at attempt 1/5: non-transient error (exit 65)',
    '  stapled ticket .......... none',
  ] },
  { officialBuild: true, ticketPresent: true, expected: [
    'Stapler validate attempt 1/5',
    'Stapler validate succeeded',
    '  stapled ticket .......... present (validates offline)',
  ] },
  { officialBuild: false, ticketPresent: false, expected: [
    '  stapled ticket .......... not applicable (ad-hoc signed)',
  ] },
])('official Mac output retains unsigned stapler validation: %j', async ({ officialBuild, ticketPresent, expected }) => {
  const script = read('scripts/cut-dmg.ts');
  const from = script.indexOf('const stapled =');
  const to = script.indexOf('\nif (dmg)', from);
  expect(from).toBeGreaterThanOrEqual(0);
  expect(to).toBeGreaterThan(from);
  const output: string[] = [];
  const validatedApps: string[] = [];
  const packagedApp = '/fixture/release/mac/Onlook.app';
  const log = (message: string) => output.push(stripAnsi(message));
  const statements = new Bun.Transpiler({ loader: 'ts' }).transformSync(script.slice(from, to));
  await runInNewContext(`(async () => { ${statements} })()`, {
    officialBuild, observedTier: 'unsigned', packagedApp, green, dim, yellow,
    console: { log },
    validateStapledTicket: async (path: string) => {
      validatedApps.push(path);
      log('Stapler validate attempt 1/5');
      if (ticketPresent) {
        log('Stapler validate succeeded');
        return;
      }
      const failure = 'Stapler validate failed at attempt 1/5: non-transient error (exit 65)';
      log(failure);
      throw new Error(failure);
    },
  }, { timeout: 1000 });
  expect(validatedApps).toEqual(officialBuild ? [packagedApp] : []);
  expect(output).toEqual([...expected]);
});

test('official Mac output retains the empty Artifacts list for --dir', () => {
  const artifacts = (officialBuild: boolean) => {
    const verdict: string[] = [];
    macOutput("verdict.push('', bold('Artifacts'));", '\nif (!shippable)', {
      officialBuild, verdict, dirOnly: true, dmg: undefined, zip: undefined, feed: undefined,
      packagedApp: '/fixture/release/mac/Onlook.app', repoRoot: '/fixture',
    });
    return verdict.map(stripAnsi);
  };
  expect(artifacts(true)).toEqual(['', 'Artifacts']);
  expect(artifacts(false)).toEqual(['', 'Artifacts', '  release/mac/Onlook.app']);
});

test('the source install guide explains that live progress needs verbose output', () => {
  const guide = read('SOURCE_BUILD.md');
  expect(guide).toContain("bun install --frozen-lockfile --cpu='*'\nbun run build");
  expect(guide).toContain('Add `--verbose` to see their progress or to troubleshoot.');
  expect(guide).not.toContain('The install reports progress for those steps.');
});
