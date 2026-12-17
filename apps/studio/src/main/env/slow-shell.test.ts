import { afterEach, expect, it } from 'bun:test';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { manualClock, until } from '@studio/fixtures';
import { captureShellEnv, isShellEnvFallback, resetUserEnvForTests, resolvedUserEnv, userEnv, userEnvSync } from './shell-env.js';
import { runCli } from './cli.js';
import { publishStdioBridge } from '../mcp/stdio.js';
import type { McpConnectionFile } from '../mcp/server.js';

const roots: string[] = [];
const originalShell = process.env['SHELL'];

afterEach(() => {
  resetUserEnvForTests();
  if (originalShell === undefined) delete process.env['SHELL'];
  else process.env['SHELL'] = originalShell;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

it('recovers a login-only capture for later tool spawns and the Claude Desktop entry', async () => {
  const root = mkdtempSync(join(tmpdir(), 'studio-slow-shell-'));
  const project = mkdtempSync(join(tmpdir(), 'studio-slow-shell-project-'));
  roots.push(root, project);
  const ready = join(root, 'ready');
  const release = join(root, 'release');
  const shell = join(root, 'shell');
  const node = join(root, 'node');
  writeFileSync(node, '#!/bin/sh\nprintf recovered');
  chmodSync(node, 0o755);
  writeFileSync(shell, `#!/bin/sh
case "$1" in
  -i) echo ready >> '${ready}'
      while [ ! -f '${release}' ]; do /bin/sleep 0.01; done
      export PATH='${root}:/usr/bin:/bin';;
  *) export PATH=/usr/bin:/bin;;
esac
shift $(($# - 1)); eval "$1"
`);
  chmodSync(shell, 0o755);
  process.env['SHELL'] = shell;
  const clock = manualClock();
  resetUserEnvForTests(
    options => captureShellEnv({ ...options, clock }), clock,
    () => ({ PATH: '/usr/bin:/bin', SHELL: shell, HOME: root }),
  );
  const initial = userEnv();
  await until(async () => existsSync(ready), Boolean, { what: 'interactive fixture readiness', limitMs: 30_000, everyMs: 10 });
  clock.advanceBy(5_000);
  const partial = await initial;
  expect(partial['PATH']).toBe('/usr/bin:/bin');
  expect(isShellEnvFallback(partial)).toBe(true);
  const connection: McpConnectionFile = { url: 'http://127.0.0.1:1/mcp', tokenUrl: 'http://127.0.0.1:1/mcp/test', token: 'test', port: 1, pid: 1 };
  const connectionFile = join(root, 'mcp.json');
  const publication = publishStdioBridge({ connectionFile, connection, bridgeSource: 'bridge', env: userEnv, recoveredEnv: resolvedUserEnv });
  clock.advanceBy(0);
  await until(async () => readFileSync(ready, 'utf8').trim().split('\n').length, count => count === 2, {
    what: 'background interactive fixture readiness', limitMs: 30_000, everyMs: 10,
  });
  clock.advanceBy(5_001);
  expect(await userEnv()).toBe(partial);
  writeFileSync(release, 'ready');
  await until(async () => userEnvSync()?.['PATH'], path => path === `${root}:/usr/bin:/bin`, {
    what: 'shared shell environment recovery', limitMs: 30_000, everyMs: 10,
  });
  const recovered = await userEnv();
  expect(isShellEnvFallback(recovered)).toBe(false);
  expect(await runCli('node', project, [], { timeoutMs: 1_000 })).toMatchObject({ ok: true, out: 'recovered' });
  await publication;
  expect((JSON.parse(readFileSync(connectionFile, 'utf8')) as McpConnectionFile).stdio?.command).toBe(node);
}, 45_000);
