// No tokens: the pinned codex reads a config and lists its servers, so a codex bump that changes how overrides merge fails here (ONL-3701).

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

import { onlookEntryOverride } from '../../apps/studio/src/main/agent-host/appserver/onlook-entry.js';
import { resolveCodex } from '../../apps/studio/src/main/agent-host/appserver/resolve.js';
import { acquireCodex } from '../../apps/studio/src/main/codex/acquire.js';
import { CODEX_VERSION, codexInstallRoot, machineCodexCacheRoot } from '../../apps/studio/src/main/codex/paths.js';

const made: string[] = [];
const scratch = (tag: string): string => {
  const dir = mkdtempSync(join(tmpdir(), `studio-codex-config-${tag}-`));
  made.push(dir);
  return dir;
};
after(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const ENTRIES = {
  'no entry': 'model = "gpt-5"\n',
  'the entry Connect writes': '[mcp_servers.onlook]\nurl = "http://127.0.0.1:52000/mcp"\ndefault_tools_approval_mode = "approve"\n',
  'a stdio entry': '[mcp_servers.onlook]\ncommand = "node"\nargs = ["mcp-bridge.mjs"]\n',
};

describe('the in-app Codex’s override of Onlook’s own entry, on the pinned codex', () => {
  let bin: string | undefined;
  before(async () => {
    const installed = codexInstallRoot(CODEX_VERSION, machineCodexCacheRoot());
    let root = existsSync(installed) ? installed : undefined;
    if (root === undefined) {
      const acquired = await acquireCodex({ cacheRoot: scratch('cache') });
      assert.equal(acquired.outcome, 'ok', `codex ${CODEX_VERSION} could not be acquired (${JSON.stringify(acquired)})`);
      if (acquired.outcome === 'ok') root = acquired.root;
    }
    bin = root === undefined ? undefined : resolveCodex(root)?.bin;
    assert.ok(bin !== undefined, `no codex binary under ${String(root)}`);
  });

  for (const [name, config] of Object.entries(ENTRIES)) {
    it(`starts, with Onlook’s own entry off, over ${name}`, () => {
      const home = scratch('home');
      writeFileSync(join(home, 'config.toml'), config);
      const overrides = Object.entries(onlookEntryOverride(config)).flatMap(([key, value]) => ['--config', `${key}=${value}`]);
      const run = spawnSync(bin!, [...overrides, 'mcp', 'list', '--json'], { env: { ...process.env, CODEX_HOME: home }, encoding: 'utf8', timeout: 30_000 });
      assert.equal(run.status, 0, `codex refused the override: ${run.stderr}`);
      const onlook = (JSON.parse(run.stdout) as { name: string; enabled: boolean }[]).find((server) => server.name === 'onlook');
      assert.equal(onlook?.enabled, false, `onlook read ${JSON.stringify(onlook)}`);
    });
  }
});
