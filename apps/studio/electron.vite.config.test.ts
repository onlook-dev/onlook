import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createRequire } from 'node:module';
import { build, type InlineConfig, type Rollup } from 'vite';
import { parse } from 'yaml';
import studioConfig, { createStudioConfig, type StudioConfigOptions } from './electron.vite.config.js';

const root = join(import.meta.dirname, '../..');

function buildConfig(values: Record<string, string>, config = studioConfig) {
  const inputs = { STUDIO_CLOUD_BUILD: '', STUDIO_WORKOS_CLIENT_ID: '', STUDIO_CLOUD_URL: '', STUDIO_CONVEX_URL: '', STUDIO_FLAG_DEFAULTS: '', ...values };
  const saved = Object.keys(inputs).map((key) => [key, process.env[key]] as const);
  try {
    Object.assign(process.env, inputs);
    return config({ command: 'build', mode: 'production' });
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test('source builds select the local slot and discard cloud configuration', () => {
  const config = buildConfig({ STUDIO_CLOUD_URL: 'https://ignored.test' });
  expect(config.main?.resolve?.alias).toEqual({ '@onlook/cloud-provider': join(root, 'apps/studio/src/main/cloud/local.ts') });
  expect(JSON.stringify(config.main?.define)).not.toContain('ignored');
  expect(config.main?.define?.['import.meta.env.MAIN_VITE_ONLOOK_CLOUD']).toBe('"false"');
  expect(config.main?.define?.['__OFFICIAL_BUILD__']).toBe('false');
});

const CLOUD_INPUTS = { STUDIO_CLOUD_BUILD: '1', STUDIO_WORKOS_CLIENT_ID: 'client_ambient', STUDIO_CLOUD_URL: 'https://ambient.test' };

function created(options?: StudioConfigOptions, values: Record<string, string> = {}) {
  return buildConfig(values, createStudioConfig(options));
}

test('a created config takes the local provider and the source edition, whatever the environment says', () => {
  for (const values of [{}, CLOUD_INPUTS]) {
    const config = created(undefined, values);
    expect(config.main?.resolve?.alias).toEqual({ '@onlook/cloud-provider': join(root, 'apps/studio/src/main/cloud/local.ts') });
    expect(config.main?.define?.['import.meta.env.MAIN_VITE_ONLOOK_CLOUD']).toBe('"false"');
    expect(config.renderer?.define?.['import.meta.env.RENDERER_VITE_ONLOOK_CLOUD']).toBe('"false"');
    expect(config.main?.define?.['__OFFICIAL_BUILD__']).toBe('false');
    expect(config.main?.define?.['import.meta.env.MAIN_VITE_CLOUD_BUILD']).toBe('0');
    expect(Object.keys(config.main?.define ?? {}).filter((key) => /WORKOS|CLOUD_URL/.test(key))).toEqual([]);
    expect(JSON.stringify(config.main?.define)).not.toContain('ambient');
  }
});

test('a created config validates build flag defaults as the environment-driven one does', () => {
  expect(created(undefined, { STUDIO_FLAG_DEFAULTS: 'teams' }).main?.define?.['import.meta.env.MAIN_VITE_FLAG_DEFAULTS']).toBe('"teams"');
  expect(() => created(undefined, { STUDIO_FLAG_DEFAULTS: 'bogus' })).toThrow('bogus');
});

test('the default config is the created one with no options, whatever the environment says', () => {
  for (const values of [{}, CLOUD_INPUTS]) {
    const standing = buildConfig(values);
    const handed = created(undefined, values);
    expect(JSON.stringify(standing.main?.define)).toBe(JSON.stringify(handed.main?.define));
    expect(JSON.stringify(standing.renderer?.define)).toBe(JSON.stringify(handed.renderer?.define));
    expect(standing.main?.resolve?.alias).toEqual(handed.main?.resolve?.alias);
  }
});

test('build flag defaults are validated and baked into the main process only', () => {
  expect(buildConfig({}).main?.define?.['import.meta.env.MAIN_VITE_FLAG_DEFAULTS']).toBe('""');
  const config = buildConfig({ STUDIO_FLAG_DEFAULTS: ' teams, , ' });
  expect(config.main?.define?.['import.meta.env.MAIN_VITE_FLAG_DEFAULTS']).toBe('"teams"');
  expect(config.renderer?.define?.['import.meta.env.MAIN_VITE_FLAG_DEFAULTS']).toBeUndefined();
  expect(config.preload?.define?.['import.meta.env.MAIN_VITE_FLAG_DEFAULTS']).toBeUndefined();
});

// The cloud edition's catalogs are in `electron.vite.config.cloud-edition.test.ts`, built around a handed provider.
test('main and renderer catalogs of the default config name the source edition and carry no account text', async () => {
  const config = buildConfig({ STUDIO_CLOUD_BUILD: '1', STUDIO_WORKOS_CLIENT_ID: 'client_test', STUDIO_CLOUD_URL: 'https://cloud.test' });
  for (const surface of ['main', 'renderer'] as const) {
    const plugins = (config[surface]?.plugins ?? []).flat().filter((plugin) => (plugin as { name?: string } | null)?.name === 'edition-strings');
    expect(plugins).toHaveLength(1);
    const output = await build({
      configFile: false, logLevel: 'silent', define: config[surface]?.define, plugins,
      build: { ssr: true, write: false, minify: false, rollupOptions: { input: join(root, 'packages/i18n/src/index.ts'), preserveEntrySignatures: 'strict', output: { format: 'es' } } },
    }) as Rollup.RollupOutput;
    const code = output.output.find((chunk) => chunk.type === 'chunk');
    if (!code || code.type !== 'chunk') throw new Error('Catalog bundle missing');
    const catalog = await import(`data:text/javascript;base64,${Buffer.from(code.code).toString('base64')}`) as { t: (key: string) => string };
    const name = 'Onlook Source';
    expect(catalog.t('app.name')).toBe(name);
    expect(catalog.t('menu.about')).toBe(`About ${name}`);
    expect(catalog.t('menu.hide')).toBe(`Hide ${name}`);
    expect(catalog.t('menu.quit')).toBe(`Quit ${name}`);
    expect(code.code).not.toContain('Sign in to Onlook');
  }
});

test('build flag defaults reject unknown names including inherited object keys', () => {
  for (const unknown of ['bogus', 'toString', '__proto__']) {
    expect(() => buildConfig({ STUDIO_FLAG_DEFAULTS: `teams,${unknown}` })).toThrow(unknown);
  }
});

test('the source module graph is the local provider alone, with no hosted provider or backend SDK', async () => {
  const config = buildConfig({ STUDIO_CLOUD_BUILD: '1', STUDIO_WORKOS_CLIENT_ID: 'client_test', STUDIO_CLOUD_URL: 'https://cloud.test' });
  const modules: string[] = [];
  const bundle: InlineConfig = {
    configFile: false, logLevel: 'silent', resolve: config.main?.resolve,
    ssr: { noExternal: ['convex', '@workos-inc/node'] },
    plugins: [{
      name: 'cloud-slot-boundary',
      resolveId(id) { if (id === 'cloud-slot-entry') return '\0cloud-slot-entry'; },
      load(id) { if (id === '\0cloud-slot-entry') return 'export { createOnlookClient, identity } from "@onlook/cloud-provider";'; },
      generateBundle(_options, output) {
        for (const chunk of Object.values(output)) {
          if (chunk.type === 'chunk') modules.push(...Object.keys(chunk.modules));
        }
      },
    }],
    build: { ssr: true, write: false, minify: false, rollupOptions: { input: 'cloud-slot-entry', preserveEntrySignatures: 'strict', output: { format: 'es' } } },
  };
  const output = await build(bundle) as Rollup.RollupOutput;
  expect(modules.some((id) => id.includes('/cloud/providers/'))).toBe(false);
  expect(modules.some((id) => id.includes('/convex/'))).toBe(false);
  expect(modules.some((id) => id.includes('/node_modules/'))).toBe(false);
  expect(modules.some((id) => id.endsWith('/cloud/local.ts'))).toBe(true);
  const sourceOutput = JSON.stringify(output.output).toLowerCase();
  for (const forbidden of ['convex', 'workos', 'safestorage', 'refreshtoken']) expect(sourceOutput).not.toContain(forbidden);
});

test('cloud build configuration separates the cached source and official variants', () => {
  const turbo = JSON.parse(readFileSync(join(root, 'turbo.json'), 'utf8').replace(/^\s*\/\/.*$/gm, '')) as {
    globalDependencies: string[]; tasks: { build: { env: string[] } };
  };
  expect(turbo.tasks.build.env).toEqual(['STUDIO_CLOUD_BUILD', 'STUDIO_FLAG_DEFAULTS', 'STUDIO_TELEMETRY']);
  expect(turbo.globalDependencies).toContain('.env.*');
});

test('Studio source workflow selects the local provider even with ambient cloud inputs', () => {
  const release = parse(readFileSync(join(root, '.github/workflows/source-build.yml'), 'utf8')) as {
    jobs: Record<string, { env: Record<string, string> }>;
  };
  const config = buildConfig({
    STUDIO_WORKOS_CLIENT_ID: 'client_ignored',
    STUDIO_CLOUD_URL: 'https://ignored.test',
    STUDIO_CONVEX_URL: 'https://legacy-ignored.test',
    ...release.jobs['source-build']!.env,
  });
  expect(config.main?.resolve?.alias).toEqual({ '@onlook/cloud-provider': join(root, 'apps/studio/src/main/cloud/local.ts') });
  expect(config.main?.define?.['import.meta.env.MAIN_VITE_ONLOOK_CLOUD']).toBe('"false"');
  expect(Object.keys(config.main?.define ?? {}).filter((key) => /WORKOS|CLOUD_URL/.test(key))).toEqual([]);
  expect(JSON.stringify(config.main?.define)).not.toContain('ignored');
});

test('the account initializer bundles providers with only required exports without mixing static and dynamic imports', async () => {
  for (const provider of ['local', 'provider-fake', 'required-exports-only']) {
    const providerEntry = join(root, `apps/studio/src/main/cloud/${provider}.ts`);
    const config = created({ providerEntry });
    for (const mixedImports of [true, false]) {
      const warnings: Rollup.RollupLog[] = [];
      await build({
        configFile: false, envFile: false, logLevel: 'silent', resolve: config.main?.resolve, define: config.main?.define,
        plugins: [{
          name: 'mixed-provider-import-control',
          resolveId(id) {
            if (id === 'mixed-provider-import-control') return '\0mixed-provider-import-control';
            if (provider === 'required-exports-only' && id === providerEntry) return providerEntry;
          },
          load(id) {
            if (id === '\0mixed-provider-import-control') return 'export { identity } from "@onlook/cloud-provider"; export async function create(options) { return (await import("@onlook/cloud-provider")).createOnlookClient(options); }';
            if (provider === 'required-exports-only' && id === providerEntry) return 'export const identity = { prepareSession() { return null; } }; export function createOnlookClient() { return {}; }';
          },
        }],
        build: { ssr: true, write: false, minify: false, rollupOptions: {
          input: mixedImports ? 'mixed-provider-import-control' : join(root, 'apps/studio/src/main/cloud/index.ts'),
          external: (id, importer) => importer !== undefined && id !== '@onlook/cloud-provider' && id !== providerEntry,
          onwarn(warning) { warnings.push(warning); },
          output: { format: 'es' },
        } },
      });
      expect(warnings.some((warning) => warning.message.includes('dynamically imported') && warning.message.includes('statically imported'))).toBe(mixedImports);
    }
  }
});

const PROBE_COMPONENT = `
import { useState } from 'react';
export function Probe({ items }) {
  const [open, setOpen] = useState(false);
  return <ul onClick={() => setOpen(!open)}>{items.map((item) => <li key={item}>{open ? item : ''}</li>)}</ul>;
}
`;

/** The component bundled under `id`, so the React plugin's own include and exclude decide whether the compiler saw it. */
async function probeBundle(plugins: readonly unknown[], id: string): Promise<string> {
  const output = await build({
    configFile: false, envFile: false, logLevel: 'silent',
    plugins: [{
      name: 'react-compiler-probe',
      resolveId: (source: string) => (source === 'react-compiler-probe' ? id : null),
      load: (loaded: string) => (loaded === id ? PROBE_COMPONENT : null),
    }, ...plugins as InlineConfig['plugins']],
    build: { write: false, minify: false, rollupOptions: {
      input: 'react-compiler-probe', external: ['react', /^react\//], output: { format: 'es' },
    } },
  }) as Rollup.RollupOutput;
  const chunk = output.output.find((entry) => entry.type === 'chunk');
  if (chunk?.type !== 'chunk') throw new Error('React compiler probe bundle missing');
  return chunk.code;
}

function pluginsNamed(plugins: unknown, matches: (name: string) => boolean): { name?: string; config?: unknown }[] {
  return ((plugins ?? []) as unknown[]).flat()
    .filter((plugin): plugin is { name: string } => matches((plugin as { name?: string } | null)?.name ?? ''));
}

test('the React Compiler memoizes first-party sources, and nothing in a dependency or the other targets', async () => {
  const config = created();
  const reactPlugins = pluginsNamed(config.renderer?.plugins, (name) => name.startsWith('vite:react'));
  expect(reactPlugins.length).toBeGreaterThan(0);
  expect(await probeBundle(reactPlugins, join(root, 'apps/studio/src/renderer/src/probe.tsx'))).toContain('react/compiler-runtime');
  expect(await probeBundle(reactPlugins, join(root, 'packages/chat-ui/src/probe.tsx'))).toContain('react/compiler-runtime');
  expect(await probeBundle(reactPlugins, join(root, 'node_modules/probe-package/probe.tsx'))).not.toContain('react/compiler-runtime');
  for (const surface of ['main', 'preload'] as const) {
    expect(pluginsNamed(config[surface]?.plugins, (name) => name.startsWith('vite:react'))).toEqual([]);
  }
});

// The dev server pre-bundles what the page will import; the compiler's runtime only appears after Babel,
// so the dependency scan never sees it and a late discovery reloads every view mid-session (ONL-2960).
test('the renderer pre-bundles the compiler runtime instead of discovering it on the first transform', () => {
  const config = created();
  const contributed = pluginsNamed(config.renderer?.plugins, (name) => name === 'studio-react-compiler-runtime')
    .map((plugin) => (plugin.config as () => { optimizeDeps: { include: string[] } })());
  expect(contributed.flatMap((entry) => entry.optimizeDeps.include)).toContain('react/compiler-runtime');
});

test('all build targets correct only the misleading annotations in zod prose', async () => {
  const config = created();
  const require = createRequire(import.meta.url);
  const core = join(dirname(require.resolve('zod/package.json')), 'v4/core');
  for (const module of ['util', 'regexes']) {
    const input = join(core, `${module}.js`);
    expect(readFileSync(input, 'utf8')).toContain('`@__PURE__`');
    const warnings: Rollup.RollupLog[] = [];
    await build({
      configFile: false, envFile: false, logLevel: 'silent',
      build: { ssr: true, write: false, minify: false, rollupOptions: {
        input,
        onwarn(warning) { warnings.push(warning); },
        output: { format: 'es' },
      } },
    });
    expect(warnings.some((warning) => warning.code === 'INVALID_ANNOTATION')).toBe(true);
  }
  for (const surface of ['main', 'preload', 'renderer'] as const) {
    const plugins = (config[surface]?.plugins ?? []).flat().filter((plugin) => (plugin as { name?: string } | null)?.name === 'zod-prose-annotation');
    expect(plugins).toHaveLength(1);
    const warnings: Rollup.RollupLog[] = [];
    await build({
      configFile: false, envFile: false, logLevel: 'silent', plugins,
      build: { ssr: true, write: false, minify: false, rollupOptions: {
        input: [join(core, 'util.js'), join(core, 'regexes.js')],
        onwarn(warning) { warnings.push(warning); },
        output: { format: 'es' },
      } },
    });
    expect(warnings.filter((warning) => warning.code === 'INVALID_ANNOTATION')).toEqual([]);
    const plugin = plugins[0] as { transform: (code: string, id: string) => { code: string } | null };
    const prose = '// Wrapped in a `@__PURE__` IIFE: explanation\nexport const value = /* @__PURE__ */ makeValue();';
    for (const extension of ['js', 'cjs']) {
      const transformed = plugin.transform(prose, `/fixture/node_modules/zod/v4/core/util.${extension}`);
      expect(transformed?.code).toContain('/* @__PURE__ */ makeValue()');
      expect(transformed?.code).not.toContain('`@__PURE__`');
      const regexProse = '/** esbuild will not drop a `@__PURE__` call whose own argument interpolates a variable */\nexport const value = /* @__PURE__ */ makeValue();';
      const regexTransformed = plugin.transform(regexProse, `/fixture/node_modules/zod/v4/core/regexes.${extension}`);
      expect(regexTransformed?.code).toContain('/* @__PURE__ */ makeValue()');
      expect(regexTransformed?.code).not.toContain('`@__PURE__`');
    }
    expect(plugin.transform(prose, '/fixture/src/util.js')).toBeNull();
    expect(plugin.transform(prose, '/fixture/node_modules/other/util.js')).toBeNull();
    expect(plugin.transform(prose, '/fixture/node_modules/zod/v4/core/schemas.js')).toBeNull();
    expect(plugin.transform('export const value = /* @__PURE__ */ makeValue();', '/fixture/node_modules/zod/v4/core/util.js')).toBeNull();
  }
});
