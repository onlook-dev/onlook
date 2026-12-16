// No tokens: the pinned Claude CLI lists a scratch config's servers, so an SDK bump that stops honouring the denials fails here (ONL-3703).

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';

import { resolvePlatformBinary } from '../../apps/studio/src/main/agent-host/cli-path.js';
import { onlookBridgeCommands, onlookMcpAddresses, onlookMcpDenials } from '../../apps/studio/src/main/mcp/own-addresses.js';

const made: string[] = [];
after(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("the in-app Claude's denial of Onlook's own server, on the pinned CLI", () => {
  it("lists other servers and none of Onlook's addresses or its old bridge", () => {
    const bin = resolvePlatformBinary();
    assert.ok(bin !== undefined, 'no bundled Claude binary');
    const home = mkdtempSync(join(tmpdir(), 'studio-claude-config-'));
    made.push(home);
    const cwd = join(home, 'empty');
    mkdirSync(cwd);
    const servers = {
      onlook: { type: 'stdio', command: '/usr/bin/false', args: ['/any/install/state/mcp-bridge.mjs'] },
      'onlook-local': { type: 'http', url: 'http://127.0.0.1:47820/mcp' },
      'onlook-by-name': { type: 'http', url: 'http://localhost:47820/mcp/token' },
      'onlook-hosted': { type: 'http', url: 'https://mcp.onlook.com/mcp' },
      other: { type: 'http', url: 'http://127.0.0.1:9/mcp' },
      'other-stdio': { type: 'stdio', command: '/usr/bin/false', args: ['/their/server.mjs'] },
    };
    writeFileSync(join(home, '.claude.json'), JSON.stringify({ hasCompletedOnboarding: true, mcpServers: servers }));
    const settings = JSON.stringify({ deniedMcpServers: onlookMcpDenials(onlookMcpAddresses(), onlookBridgeCommands({ CLAUDE_CONFIG_DIR: home })) });
    const run = spawnSync(bin, ['--settings', settings, 'mcp', 'list'], {
      cwd,
      env: { ...process.env, CLAUDE_CODE_OAUTH_TOKEN: '', CLAUDE_CONFIG_DIR: home, CLAUDE_SECURESTORAGE_CONFIG_DIR: join(home, 'login') },
      encoding: 'utf8',
      timeout: 60_000,
    });
    const listed = run.stdout.split('\n').flatMap((line) => /^([\w.-]+): /.exec(line)?.[1] ?? []);
    assert.deepEqual(listed, ['other', 'other-stdio'], `listed ${JSON.stringify(listed)}: ${run.stderr}`);
  });
});
