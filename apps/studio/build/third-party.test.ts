import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build, type Plugin, type Rollup } from 'vite';
import { packageRecord, renderNotice, thirdPartyPlugin, vendoredRecords } from './third-party.mjs';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'studio-build-notices-'));
  roots.push(root);
  mkdirSync(join(root, 'apps/studio'), { recursive: true });
  mkdirSync(join(root, 'compliance'));
  writeFileSync(join(root, 'apps/studio/package.json'), '{"name":"@studio/app","version":"1.0.0"}');
  const entries = ['first', 'second', 'starter'].map((name) => {
    const directory = join(root, 'node_modules', name);
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, 'package.json'), JSON.stringify({ name, version: '1.0.0', license: 'MIT', main: 'index.js' }));
    writeFileSync(join(directory, 'LICENSE'), `Permission for ${name}\n`);
    writeFileSync(join(directory, 'index.js'), `export const value = ${JSON.stringify(name)};`);
    writeFileSync(join(root, `${name}.js`), `export { value } from './node_modules/${name}/index.js';`);
    return packageRecord(join(directory, 'package.json'));
  });
  writeFileSync(join(root, 'compliance/dependencies.json'), JSON.stringify(entries));
  writeFileSync(join(root, 'NOTICE'), renderNotice(entries));
  return { root, entries };
}

async function bundle(root: string, notices: Plugin, names: string[], nested = true) {
  const warnings: Rollup.RollupLog[] = [];
  const onwarn = (warning: Rollup.RollupLog) => { warnings.push(warning); };
  const output = await build({
    root, configFile: false, envFile: false, logLevel: 'silent', plugins: [notices, ...(nested ? [{
      name: 'isolated-entry-fixture',
      resolveId(id: string) { if (id === 'isolated-entry-fixture') return '\0isolated-entry-fixture'; },
      async load(id: string) {
        if (id !== '\0isolated-entry-fixture') return;
        const emitted = new Set<string>();
        for (const name of names) {
          const child = await build({
            root, configFile: false, envFile: false, logLevel: 'silent', plugins: [notices],
            build: { ssr: true, write: false, minify: false, rollupOptions: { input: join(root, `${name}.js`), onwarn } },
          }) as Rollup.RollupOutput;
          for (const asset of child.output) {
            if (emitted.has(asset.fileName)) continue;
            this.emitFile({ type: 'asset', fileName: asset.fileName, source: asset.type === 'chunk' ? asset.code : asset.source });
            emitted.add(asset.fileName);
          }
        }
        return 'export {};';
      },
    } satisfies Plugin] : [])],
    build: { ssr: true, write: false, minify: false, rollupOptions: { input: nested ? 'isolated-entry-fixture' : join(root, `${names[0]}.js`), onwarn } },
  }) as Rollup.RollupOutput;
  return { output: output.output, warnings };
}

test('isolated entries emit one complete inventory and preserve the reviewed NOTICE without overwrite warnings', async () => {
  const { root, entries } = fixture();
  const { output, warnings } = await bundle(root, thirdPartyPlugin(root, { starter: '1.0.0' }), ['first', 'second']);
  expect(warnings.filter((warning) => warning.code === 'FILE_NAME_CONFLICT')).toEqual([]);
  const inventories = output.filter((asset) => asset.fileName === 'third-party.json');
  expect(inventories).toHaveLength(1);
  const inventory = inventories[0];
  if (inventory?.type !== 'asset') throw new Error('Inventory missing');
  expect(JSON.parse(String(inventory.source)).map((entry: { name: string }) => entry.name).sort()).toEqual(['first', 'second']);
  const notices = output.filter((asset) => asset.fileName === 'NOTICE');
  expect(notices).toHaveLength(1);
  expect(notices[0]?.type === 'asset' && notices[0].source).toBe(renderNotice(entries));
});

test('a reused plugin forgets dependencies from the preceding build', async () => {
  const { root } = fixture();
  const notices = thirdPartyPlugin(root);
  await bundle(root, notices, ['first', 'second']);
  const { output } = await bundle(root, notices, ['first'], false);
  const inventory = output.find((asset) => asset.fileName === 'third-party.json');
  if (inventory?.type !== 'asset') throw new Error('Inventory missing');
  expect(JSON.parse(String(inventory.source)).map((entry: { name: string }) => entry.name)).toEqual(['first']);
});

test('a reused plugin recovers after a failed nested build without retaining its dependencies', async () => {
  const { root } = fixture();
  const notices = thirdPartyPlugin(root);
  writeFileSync(join(root, 'second.js'), 'export const broken = ;');
  await expect(bundle(root, notices, ['first', 'second'])).rejects.toThrow(/expected|unexpected/i);
  const { output, warnings } = await bundle(root, notices, ['starter']);
  expect(warnings.filter((warning) => warning.code === 'FILE_NAME_CONFLICT')).toEqual([]);
  const inventory = output.find((asset) => asset.fileName === 'third-party.json');
  if (inventory?.type !== 'asset') throw new Error('Inventory missing');
  expect(JSON.parse(String(inventory.source)).map((entry: { name: string }) => entry.name)).toEqual(['starter']);
});

const SETTLE_DEADLINE = 5000;

async function watchedInventories(root: string, changeBeforeWatching = false) {
  const entryPath = join(root, 'first.js');
  let changes = 0;
  const change = () => {
    changes++;
    writeFileSync(join(root, 'staged.js'), "export { value } from './node_modules/second/index.js';");
    renameSync(join(root, 'staged.js'), entryPath);
  };
  const inventories: string[][] = [];
  const errors: unknown[] = [];
  const watcher = await build({
    root, configFile: false, envFile: false, logLevel: 'silent',
    plugins: [thirdPartyPlugin(root), {
      name: 'inventory-observer',
      buildEnd() { if (changeBeforeWatching && inventories.length === 0) change(); },
      generateBundle(_options, output) {
        const inventory = output['third-party.json'];
        if (inventory?.type !== 'asset') throw new Error('Inventory missing');
        inventories.push(JSON.parse(String(inventory.source)).map((entry: { name: string }) => entry.name));
      },
    }],
    build: { ssr: true, write: false, minify: false, watch: { chokidar: { usePolling: true, interval: 20 } }, rollupOptions: { input: entryPath } },
  }) as Rollup.RollupWatcher;
  watcher.on('event', (event) => { if (event.code === 'ERROR') errors.push(event.error); });
  // A change written before the watcher's baseline stat is already in that baseline, so no event ever fires for it; reapply until a rebuild runs (ONL-3592).
  const settle = async (count: number, reapply?: () => void) => {
    const deadline = Date.now() + SETTLE_DEADLINE;
    while (inventories.length < count && errors.length === 0 && Date.now() < deadline) {
      reapply?.();
      await Bun.sleep(20);
    }
    expect(errors).toEqual([]);
    expect(inventories.length).toBeGreaterThanOrEqual(count);
  };
  try {
    await settle(1);
    await settle(2, change);
  } finally {
    await watcher.close();
  }
  expect(errors).toEqual([]);
  // Rollup folds writes that land during a build into one rerun, so each change costs at most one rebuild (ONL-3592).
  expect(inventories.length).toBeLessThanOrEqual(1 + changes);
  return inventories;
}

test('watch rebuilds replace the dependency inventory instead of accumulating old entries', async () => {
  const inventories = await watchedInventories(fixture().root);
  expect(inventories[0]).toEqual(['first']);
  for (const inventory of inventories.slice(1)) expect(inventory).toEqual(['second']);
}, 3 * SETTLE_DEADLINE);

test('a watch rebuild still lands when the change precedes the watcher', async () => {
  const inventories = await watchedInventories(fixture().root, true);
  expect(inventories[0]).toEqual(['first']);
  for (const inventory of inventories.slice(1)) expect(inventory).toEqual(['second']);
}, 3 * SETTLE_DEADLINE);

test('an uncovered dependency in a later isolated entry still fails the build', async () => {
  const { root, entries } = fixture();
  writeFileSync(join(root, 'compliance/dependencies.json'), JSON.stringify(entries.filter((entry) => entry.name !== 'second')));
  await expect(bundle(root, thirdPartyPlugin(root), ['first', 'second'])).rejects.toThrow('Missing third-party notice: second@1.0.0');
});

test('isolated builds still check starter pins and stale NOTICE text', async () => {
  const { root } = fixture();
  await expect(bundle(root, thirdPartyPlugin(root, { starter: '2.0.0' }), ['first', 'second'])).rejects.toThrow('Missing third-party notice: starter@2.0.0');
  writeFileSync(join(root, 'NOTICE'), 'stale');
  await expect(bundle(root, thirdPartyPlugin(root), ['first', 'second'])).rejects.toThrow('NOTICE is stale');
});

test('files vendored into the source tree need their notice in the inventory once a build bundles them', async () => {
  const { root, entries } = fixture();
  const folder = join(root, 'apps/studio/src/renderer/src/canvas/emote/emoji');
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'one.json'), '{"v":1}');
  writeFileSync(join(folder, 'CREDITS.txt'), 'Credit where due\n');
  writeFileSync(join(root, 'vendored.js'), "export { default as value } from './apps/studio/src/renderer/src/canvas/emote/emoji/one.json';");
  await expect(bundle(root, thirdPartyPlugin(root), ['vendored'], false)).rejects.toThrow('Missing third-party notice: noto-emoji-animation@sha256-');
  const covered = [...entries, ...vendoredRecords(root, [realpathSync(join(folder, 'one.json'))])];
  writeFileSync(join(root, 'compliance/dependencies.json'), JSON.stringify(covered));
  writeFileSync(join(root, 'NOTICE'), renderNotice(covered));
  const { output } = await bundle(root, thirdPartyPlugin(root), ['vendored'], false);
  const inventory = output.find((asset) => asset.fileName === 'third-party.json');
  if (inventory?.type !== 'asset') throw new Error('Inventory missing');
  expect(JSON.parse(String(inventory.source)).map((entry: { name: string }) => entry.name)).toEqual(['noto-emoji-animation']);
  expect(renderNotice(covered)).toContain('Credit where due');
  writeFileSync(join(folder, 'one.json'), '{"v":2}');
  await expect(bundle(root, thirdPartyPlugin(root), ['vendored'], false)).rejects.toThrow('Missing third-party notice: noto-emoji-animation@sha256-');
});

test('collection mode emits the union without requiring a reviewed inventory', async () => {
  const { root } = fixture();
  writeFileSync(join(root, 'compliance/dependencies.json'), '[]');
  const saved = process.env.STUDIO_COLLECT_NOTICES;
  process.env.STUDIO_COLLECT_NOTICES = '1';
  try {
    const { output, warnings } = await bundle(root, thirdPartyPlugin(root), ['first', 'second']);
    expect(warnings.filter((warning) => warning.code === 'FILE_NAME_CONFLICT')).toEqual([]);
    expect(output.some((asset) => asset.fileName === 'NOTICE')).toBe(false);
    const inventory = output.find((asset) => asset.fileName === 'third-party.json');
    if (inventory?.type !== 'asset') throw new Error('Inventory missing');
    expect(JSON.parse(String(inventory.source)).map((entry: { name: string }) => entry.name).sort()).toEqual(['first', 'second']);
  } finally {
    if (saved === undefined) delete process.env.STUDIO_COLLECT_NOTICES;
    else process.env.STUDIO_COLLECT_NOTICES = saved;
  }
});
