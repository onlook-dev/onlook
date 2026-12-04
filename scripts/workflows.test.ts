import { expect, test } from 'bun:test';
import { createRequire } from 'node:module';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

interface Step {
  id?: string;
  name?: string;
  uses?: string;
  if?: string;
  run?: string;
  env?: Record<string, string>;
  with?: Record<string, unknown>;
  'continue-on-error'?: boolean;
}
interface Job {
  permissions?: Record<string, string>;
  if?: string;
  needs?: string | string[];
  outputs?: Record<string, string>;
  'runs-on'?: unknown;
  env?: Record<string, string>;
  steps?: Step[];
}
interface Workflow {
  permissions?: Record<string, string>;
  concurrency?: { group: string; 'cancel-in-progress': boolean };
  on: {
    pull_request?: unknown;
    push?: { branches: string[] };
    workflow_dispatch?: { inputs: Record<string, { type: string; default: unknown }> };
  };
  env?: Record<string, string>;
  jobs: Record<string, Job>;
}

const appRequire = createRequire(join(import.meta.dirname, '../apps/studio/package.json'));
const { load } = createRequire(appRequire.resolve('electron-builder'))('js-yaml') as { load(source: string): unknown };

function workflow(name: string): { source: string; parsed: Workflow } {
  const source = readFileSync(join(import.meta.dirname, '../.github/workflows', name), 'utf8');
  return { source, parsed: load(source) as Workflow };
}

test('CI checks main pull requests with stock Changesets and full history', () => {
  const steps = workflow('ci.yml').parsed.jobs['verify']?.steps ?? [];
  const checkout = steps.find((step) => step.uses?.startsWith('actions/checkout@'));
  expect(checkout?.with).toMatchObject({ 'fetch-depth': 0, 'persist-credentials': false });
  const check = steps.find((step) => step.name === 'Changeset check');
  expect(check?.if).toBe("github.event_name == 'pull_request' && github.base_ref == 'main'");
  expect(check?.run).toBe('bunx changeset status --since=origin/main');
});

test('editor Changesets tooling only collects entries with a pinned CLI', () => {
  const root = join(import.meta.dirname, '..');
  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
    scripts: Record<string, string>;
    devDependencies: Record<string, string>;
  };
  expect(manifest.scripts['changeset']).toBe('changeset');
  expect(manifest.devDependencies['@changesets/cli']).toBe('2.31.0');
  expect(manifest.scripts['check:changesets']).toBeUndefined();
  expect(manifest.scripts['editor:version']).toBeUndefined();
  expect(manifest.scripts['verify']).not.toContain('check:changesets');
  expect(existsSync(join(root, 'scripts/editor-changesets.ts'))).toBe(false);
  expect(existsSync(join(root, 'scripts/editor-changesets.test.ts'))).toBe(false);
});

test('repository dependency installs use the committed lockfile and an exact Bun version', () => {
  const files = readdirSync(join(import.meta.dirname, '../.github/workflows')).filter((file) => /\.ya?ml$/.test(file));
  for (const file of files) {
    for (const job of Object.values(workflow(file).parsed.jobs)) {
      const steps = job.steps ?? [];
      const setup = steps.filter((step) => step.uses?.startsWith('oven-sh/setup-bun@'));
      expect(setup).toHaveLength(1);
      expect(setup[0]?.with?.['bun-version']).toMatch(/^\d+\.\d+\.\d+$/);
      for (const install of steps.filter((step) => step.run?.includes('bun install'))) {
        expect(install.run).toBe('bun install --frozen-lockfile');
      }
    }
  }
});

test('signing tools are exact local pins and packaging never downloads a missing builder', () => {
  const root = join(import.meta.dirname, '..');
  const app = JSON.parse(readFileSync(join(root, 'apps/studio/package.json'), 'utf8')) as {
    devDependencies: Record<string, string>;
  };
  for (const dependency of ['electron', 'electron-builder']) {
    expect(app.devDependencies[dependency]).toMatch(/^\d+\.\d+\.\d+$/);
  }
  const mac = readFileSync(join(root, 'scripts/cut-dmg.ts'), 'utf8');
  const windows = readFileSync(join(root, 'scripts/cut-windows.ts'), 'utf8');
  expect(mac).toContain("const builderBin = join(appDir, 'node_modules/.bin/electron-builder')");
  expect(mac).toContain('tryRun(builderBin, builderArgs, appDir, env)');
  expect(mac).not.toMatch(/\bbunx\b|\bnpx\b/);
  expect(windows).toContain("run(['x', '--no-install', 'electron-builder',");
});

test('the source build runs only on main pushes and manual runs', () => {
  const { source, parsed } = workflow('source-build.yml');
  expect(parsed.on.push?.branches).toEqual(['main']);
  expect(Object.hasOwn(parsed.on, 'workflow_dispatch')).toBe(true);
  expect(Object.hasOwn(parsed.on, 'pull_request')).toBe(false);
  expect(Object.keys(parsed.jobs)).toEqual(['source-build']);
  const sourceBuild = parsed.jobs['source-build'];
  expect(sourceBuild?.if).toBeUndefined();
  expect(sourceBuild?.env).toEqual({ STUDIO_CLOUD_BUILD: '0' });
  expect(sourceBuild?.steps).toEqual([
    { uses: 'actions/checkout@11d5960a326750d5838078e36cf38b85af677262', with: { 'fetch-depth': 0, 'persist-credentials': false } },
    { uses: 'oven-sh/setup-bun@0c5077e51419868618aeaa5fe8019c62421857d6', with: { 'bun-version': '1.4.2' } },
    { name: 'Install dependencies', run: 'bun install --frozen-lockfile' },
    { name: 'Build source app', run: 'bun run build' },
  ]);
  expect(source).not.toContain('STUDIO_WORKOS_CLIENT_ID');
  expect(source).not.toContain('STUDIO_CLOUD_URL');
});

test('every Linux job that installs dependencies runs on the runner Verify pins', () => {
  const pinned = workflow('ci.yml').parsed.jobs['verify']?.['runs-on'];
  expect(pinned).toMatch(/^ubuntu-\d/);
  const installers = readdirSync(join(import.meta.dirname, '../.github/workflows'))
    .filter((file) => /\.ya?ml$/.test(file))
    .flatMap((file) =>
      Object.entries(workflow(file).parsed.jobs)
        .filter(([, job]) => (job.steps ?? []).some((step) => step.run?.includes('bun install --frozen-lockfile')))
        .map(([id, job]) => ({ job: `${file}#${id}`, runner: job['runs-on'] })),
    );
  expect(installers.filter(({ runner }) => typeof runner !== 'string' || runner.includes('${{'))).toEqual([]);
  const ubuntu = installers.filter(({ runner }) => String(runner).startsWith('ubuntu'));
  for (const job of ['ci.yml#verify', 'source-build.yml#source-build']) {
    expect(ubuntu.map((installer) => installer.job)).toContain(job);
  }
  expect(ubuntu.filter(({ runner }) => runner !== pinned)).toEqual([]);
});

test('Windows runtime checks run on every PR outside the light lane and every main push', () => {
  const { parsed } = workflow('ci.yml');
  expect(Object.hasOwn(parsed.on, 'pull_request')).toBe(true);
  expect(parsed.on.push?.branches).toEqual(['main']);
  const windows = parsed.jobs['windows'];
  expect(windows?.needs).toBe('lane');
  expect(windows?.if).toBe("${{ !cancelled() && needs.lane.outputs.lane != 'light' }}");
  const runtime = windows?.steps?.find((step) => step.run === 'bun run test:windows');
  expect(runtime).toBeDefined();
  expect(runtime?.if).toBeUndefined();
});

test('the lane is chosen where it is used, and only a light answer skips a check', () => {
  const { source, parsed } = workflow('ci.yml');
  for (const job of ['lane', 'verify']) {
    const choose = parsed.jobs[job]?.steps?.find((step) => step.id === 'lane');
    expect(choose).toMatchObject({ run: 'bun scripts/ci-lane.ts', 'continue-on-error': true });
    expect(choose?.if).toBeUndefined();
  }
  expect(parsed.jobs['lane']?.outputs).toEqual({ lane: '${{ steps.lane.outputs.lane }}' });
  expect(source).not.toContain("'full'");
  const lightOnly = (parsed.jobs['verify']?.steps ?? []).filter((step) => step.if?.includes("== 'light'"));
  expect(lightOnly.map((step) => step.name)).toEqual(['Touched tests']);
});

test('the light lane runs touched PTY files the way test:pty runs the suite', () => {
  const manifest = JSON.parse(readFileSync(join(import.meta.dirname, '../package.json'), 'utf8')) as { scripts: Record<string, string> };
  const runner = manifest.scripts['test:pty']!.replace('node scripts/check-node.mjs && ', '').replace(" 'apps/studio/src/main/**/*.pty.ts'", '');
  const touched = workflow('ci.yml').parsed.jobs['verify']?.steps?.find((step) => step.name === 'Touched tests');
  expect(touched?.run).toContain(`${runner} "\${pty[@]}"`);
});

test('unsigned Windows packaging and upload run on every main push and opted-in dispatch', () => {
  const { source, parsed } = workflow('ci.yml');
  expect(parsed.on.push).toEqual({ branches: ['main'] });
  expect(parsed.on.workflow_dispatch?.inputs['package']).toMatchObject({ type: 'boolean', default: false });
  const windows = parsed.jobs['windows'];
  const packaging = windows?.steps?.find((step) => step.run === 'bun run build:windows');
  const upload = windows?.steps?.find((step) => step.with?.name === 'windows-unsigned-review');
  expect(packaging).toBeDefined();
  expect(upload).toBeDefined();
  for (const step of [packaging, upload]) {
    expect(step?.if).toBe("${{ (github.event_name == 'push' && github.ref == 'refs/heads/main') || (github.event_name == 'workflow_dispatch' && inputs.package) }}");
    expect(step).not.toHaveProperty('continue-on-error');
  }
  expect(windows).not.toHaveProperty('continue-on-error');
  expect(upload?.with?.['if-no-files-found']).toBe('error');
  expect(packaging?.env?.['ONLOOK_WINDOWS_ALLOW_UNSIGNED']).toBe('1');
  expect(packaging?.env?.['STUDIO_CLOUD_BUILD']).toBe('0');
  expect(source.match(/ONLOOK_WINDOWS_ALLOW_UNSIGNED/g)).toHaveLength(1);
  expect(parsed.env?.['ONLOOK_WINDOWS_ALLOW_UNSIGNED']).toBeUndefined();
  expect(windows?.env?.['ONLOOK_WINDOWS_ALLOW_UNSIGNED']).toBeUndefined();
});

test('each main push has its own CI group while stale PR runs can be cancelled', () => {
  const { parsed } = workflow('ci.yml');
  expect(parsed.concurrency).toEqual({
    group: "ci-${{ github.event_name }}-${{ github.event_name == 'push' && github.run_id || github.event.pull_request.number || github.ref }}",
    'cancel-in-progress': true,
  });
});

test('Windows dependency downloads do not share a cross-run cache', () => {
  const steps = workflow('ci.yml').parsed.jobs['windows']?.steps ?? [];
  const cache = steps.find((step) => step.uses?.startsWith('actions/cache@'));
  expect(cache).toBeUndefined();
});
