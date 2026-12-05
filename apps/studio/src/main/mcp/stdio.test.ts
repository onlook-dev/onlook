import { afterEach, describe, expect, it } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { pathExecutable } from '../env/executable.js';
import type { McpConnectionFile } from './server.js';
import { BRIDGE_FILE, publishStdioBridge, realNodeBinary } from './stdio.js';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function stateRoot(): { root: string; connectionFile: string; connection: McpConnectionFile } {
  const root = mkdtempSync(join(tmpdir(), 'mcp-stdio-'));
  roots.push(root);
  const connection = { url: 'http://127.0.0.1:1/mcp', tokenUrl: 'http://127.0.0.1:1/mcp/secret', token: 'secret', port: 1, pid: 1 };
  const connectionFile = join(root, 'state', 'mcp.json');
  mkdirSync(dirname(connectionFile));
  writeFileSync(connectionFile, JSON.stringify(connection));
  return { root, connectionFile, connection };
}

function executable(path: string): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, '');
  chmodSync(path, 0o755);
  return path;
}

function link(path: string, target: string): string {
  mkdirSync(dirname(path), { recursive: true });
  symlinkSync(target, path);
  return path;
}

const read = (file: string) => JSON.parse(readFileSync(file, 'utf8')) as McpConnectionFile;

async function publish(state: ReturnType<typeof stateRoot>, pathDir: string, realBinary: (node: string) => Promise<string | undefined>) {
  const asked: string[] = [];
  await publishStdioBridge({
    connectionFile: state.connectionFile,
    connection: state.connection,
    bridgeSource: 'bridge',
    env: () => Promise.resolve({ PATH: `${join(state.root, 'nowhere')}:${pathDir}` }),
    realBinary: (node) => {
      asked.push(node);
      return realBinary(node);
    },
  });
  return { command: read(state.connectionFile).stdio?.command, asked };
}

describe('the stdio entry Onlook publishes', () => {
  it('publishes an available Node immediately and prefers the recovered shell Node later', async () => {
    const state = stateRoot();
    const initial = executable(join(state.root, 'initial/node'));
    const recovered = executable(join(state.root, 'recovered/node'));
    const recovery = Promise.withResolvers<Record<string, string>>();
    const initialPublished = Promise.withResolvers<void>();
    const publication = publishStdioBridge({
      connectionFile: state.connectionFile, connection: state.connection, bridgeSource: 'bridge',
      env: async () => ({ PATH: dirname(initial) }),
      recoveredEnv: () => { initialPublished.resolve(); return recovery.promise; },
    });
    await initialPublished.promise;
    expect(read(state.connectionFile).stdio?.command).toBe(initial);
    recovery.resolve({ PATH: dirname(recovered) });
    await publication;
    expect(read(state.connectionFile).stdio?.command).toBe(recovered);
  });

  it('keeps a usable initial entry when recovery cannot find Node', async () => {
    const state = stateRoot();
    const node = executable(join(state.root, 'initial/node'));
    await publishStdioBridge({
      connectionFile: state.connectionFile, connection: state.connection, bridgeSource: 'bridge',
      env: async () => ({ PATH: dirname(node) }), recoveredEnv: async () => ({ PATH: join(state.root, 'empty') }),
    });
    expect(read(state.connectionFile).stdio?.command).toBe(node);
  });

  it('runs the bridge beside mcp.json and keeps every other field of mcp.json', async () => {
    const state = stateRoot();
    const node = executable(join(state.root, '.nvm/versions/node/v22.1.0/bin/node'));
    await publishStdioBridge({ connectionFile: state.connectionFile, connection: state.connection, bridgeSource: 'bridge', env: () => Promise.resolve({ PATH: dirname(node) }) });
    const bridge = join(dirname(state.connectionFile), BRIDGE_FILE);
    expect(readFileSync(bridge, 'utf8')).toBe('bridge');
    expect(statSync(bridge).mode & 0o077).toBe(0);
    expect(read(state.connectionFile)).toEqual({ ...state.connection, stdio: { command: node, args: [bridge] } });
    expect(statSync(state.connectionFile).mode & 0o077).toBe(0);
  });

  it('leaves the entry out when no node is on the path', async () => {
    const state = stateRoot();
    await publishStdioBridge({ connectionFile: state.connectionFile, connection: state.connection, bridgeSource: 'bridge', env: () => Promise.resolve({ PATH: join(state.root, 'empty') }) });
    expect(existsSync(join(dirname(state.connectionFile), BRIDGE_FILE))).toBe(true);
    expect(read(state.connectionFile).stdio).toBeUndefined();
  });

  it('keeps a node path that stays put across launches and folders', async () => {
    const state = stateRoot();
    const cellar = executable(join(state.root, 'opt/homebrew/Cellar/node/22.1.0/bin/node'));
    const brew = link(join(state.root, 'opt/homebrew/bin/node'), cellar);
    expect(await publish(state, dirname(brew), () => Promise.resolve(cellar))).toEqual({ command: brew, asked: [] });
    const nvm = executable(join(state.root, '.nvm/versions/node/v22.1.0/bin/node'));
    expect(await publish(state, dirname(nvm), () => Promise.resolve(undefined))).toEqual({ command: nvm, asked: [] });
  });

  it('names the real binary behind a per-launch fnm link', async () => {
    const state = stateRoot();
    const installed = executable(join(state.root, '.local/share/fnm/node-versions/v22.1.0/installation/bin/node'));
    const shell = link(join(state.root, '.local/state/fnm_multishells/4242_1700000000000/bin/node'), installed);
    expect(await publish(state, dirname(shell), () => Promise.resolve(installed))).toEqual({ command: installed, asked: [shell] });
  });

  it('names the real binary behind a version manager shim that picks by folder', async () => {
    for (const shims of ['.asdf/shims', '.local/share/mise/shims', '.nodenv/shims']) {
      const state = stateRoot();
      const shim = executable(join(state.root, shims, 'node'));
      const installed = executable(join(state.root, 'installs/nodejs/22.1.0/bin/node'));
      expect(await publish(state, dirname(shim), () => Promise.resolve(installed))).toEqual({ command: installed, asked: [shim] });
    }
  });

  it('leaves the entry out when a temporary node cannot be traced to its binary', async () => {
    const state = stateRoot();
    const shim = executable(join(state.root, '.asdf/shims/node'));
    expect((await publish(state, dirname(shim), () => Promise.resolve(undefined))).command).toBeUndefined();
    expect((await publish(state, dirname(shim), () => Promise.resolve(shim))).command).toBeUndefined();
  });

  const nodeOnPath = pathExecutable('node', { PATH: process.env['PATH'] ?? '' });
  it.skipIf(nodeOnPath === undefined)('asks a real node for the binary it runs as', async () => {
    const real = await realNodeBinary({ PATH: process.env['PATH'] ?? '', HOME: process.env['HOME'] ?? '' })(nodeOnPath!);
    expect(real !== undefined && isAbsolute(real) && existsSync(real)).toBe(true);
  });
});
