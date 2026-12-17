import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, sep } from 'node:path';
import { pathExecutable } from '../env/executable.js';
import type { Env } from '../env/shell-env.js';
import { writeAtomicFile } from '../fs-atomic.js';
import { log } from '../log/index.js';
import { writeConnectionFile, type McpConnectionFile } from './server.js';

const logger = log('mcp');

export const BRIDGE_FILE = 'mcp-bridge.mjs';
const REAL_BINARY_TIMEOUT_MS = 5_000;

function changesWithLaunchOrFolder(node: string): boolean {
  const parts = node.split(sep);
  return parts.includes('fnm_multishells') || parts.includes('shims');
}

export function realNodeBinary(env: Env): (node: string) => Promise<string | undefined> {
  return (node) => new Promise((resolve) => {
    execFile(node, ['-p', 'process.execPath'], { cwd: homedir(), env, timeout: REAL_BINARY_TIMEOUT_MS }, (error, stdout) => {
      resolve(error === null ? stdout.trim() : undefined);
    });
  });
}

async function lastingNodePath(node: string, realBinary: (node: string) => Promise<string | undefined>): Promise<string | undefined> {
  if (!changesWithLaunchOrFolder(node)) return node;
  const real = await realBinary(node);
  return real !== undefined && isAbsolute(real) && !changesWithLaunchOrFolder(real) ? real : undefined;
}

export async function publishStdioBridge(options: {
  connectionFile: string;
  connection: McpConnectionFile;
  bridgeSource: string;
  env: () => Promise<Env>;
  recoveredEnv?: () => Promise<Env>;
  realBinary?: (node: string) => Promise<string | undefined>;
}): Promise<void> {
  const bridge = join(dirname(options.connectionFile), BRIDGE_FILE);
  try {
    writeAtomicFile(bridge, options.bridgeSource, { mode: 0o600 });
  } catch (error) {
    logger.warn('mcp bridge not written', { error: error instanceof Error ? error.message : 'unknown' });
    return;
  }
  const publish = async (env: Env): Promise<void> => {
    const found = pathExecutable('node', env);
    const node = found === undefined ? undefined : await lastingNodePath(found, options.realBinary ?? realNodeBinary(env));
    if (node === undefined) {
      logger.info('mcp bridge has no lasting node to name', { found: found !== undefined });
      return;
    }
    writeConnectionFile(options.connectionFile, { ...options.connection, stdio: { command: node, args: [bridge] } });
  };
  const env = await options.env();
  await publish(env);
  if (options.recoveredEnv) {
    const recovered = await options.recoveredEnv();
    if (recovered !== env) await publish(recovered);
  }
}
