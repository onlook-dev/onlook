import { homedir, tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import type { McpServerConfig } from '@anthropic-ai/claude-agent-sdk';
import { t } from '@studio/i18n';
import { wslProject } from '../env/wsl.js';
import { hostExecutable } from '../env/executable.js';
import { hostPlatform } from '../env/platform.js';
import { mergeEnv, userEnvSync } from '../env/shell-env.js';
import { executableCommand } from '../env/windows.js';

const LAUNCH_ERROR_KEYS = {
  nodeRequired: 'chat.connectors.project.nodeRequired',
  commandNotFound: 'chat.connectors.project.commandNotFound',
  batchArguments: 'chat.connectors.project.batchArguments',
} as const;

export class ProjectConnectorLaunchError extends Error {
  readonly kind: keyof typeof LAUNCH_ERROR_KEYS;
  constructor(kind: keyof typeof LAUNCH_ERROR_KEYS) { super(kind); this.kind = kind; }
}

export function projectConnectorErrorMessage(error: unknown): string {
  return t(error instanceof ProjectConnectorLaunchError ? LAUNCH_ERROR_KEYS[error.kind] : 'chat.connectors.project.applyFailed');
}

const LAUNCHER = `
const { spawn } = require('node:child_process');
const config = JSON.parse(process.argv[1]);
const child = spawn(config.command, config.args, { env: config.env, stdio: ['pipe', 'inherit', 'inherit'], windowsHide: true, windowsVerbatimArguments: config.windowsVerbatimArguments });
process.stdin.pipe(child.stdin);
child.stdin.on('error', () => {});
const stop = () => { child.kill('SIGKILL'); };
process.stdin.on('end', stop);
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
child.on('error', () => { process.exit(1); });
child.on('exit', (code) => { process.exit(code ?? 1); });
`;

export function isolateProjectStdio(server: McpServerConfig, cwd?: string): McpServerConfig {
  if (!('command' in server)) return server;
  if (server.command.includes('=')) throw new Error(t('chat.connectors.project.unsupported'));
  const wsl = cwd !== undefined && wslProject(cwd) !== undefined;
  const windows = hostPlatform() === 'win32' && !wsl;
  const systemRoot = process.env['SystemRoot'] ?? 'C:\\Windows';
  const env = {
    ...(!wsl ? { HOME: homedir(), TMPDIR: tmpdir() } : { TMPDIR: '/tmp' }),
    PATH: windows ? [join(systemRoot, 'System32'), systemRoot].join(delimiter) : '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin',
    ...(windows ? { SystemRoot: systemRoot, USERPROFILE: homedir(), TEMP: tmpdir(), TMP: tmpdir() } : {}),
    ...server.env,
  };
  if (!windows) return { type: 'stdio', command: '/usr/bin/env', args: ['-i', '--', ...Object.entries(env).map(([name, value]) => `${name}=${value}`), server.command, ...(server.args ?? [])] };
  const location = cwd ?? process.cwd();
  const hostEnv = userEnvSync() ?? mergeEnv(process.env);
  const resolved = /[/\\:]/.test(server.command) ? server.command : hostExecutable(server.command, location, hostEnv);
  if (resolved === undefined) throw new ProjectConnectorLaunchError('commandNotFound');
  let command: ReturnType<typeof executableCommand>;
  try { command = executableCommand(resolved, server.args ?? [], 'win32'); }
  catch { throw new ProjectConnectorLaunchError('batchArguments'); }
  const executable = hostExecutable('node.exe', location, hostEnv);
  if (executable === undefined) throw new ProjectConnectorLaunchError('nodeRequired');
  return { type: 'stdio', command: executable, args: ['-e', LAUNCHER, JSON.stringify({ command: command.bin, args: command.args, env, windowsVerbatimArguments: command.windowsVerbatimArguments })] };
}
