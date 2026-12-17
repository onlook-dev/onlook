import { homedir } from 'node:os';
import type { Env } from '../env/shell-env.js';
import { agentAppPaths, claudeCodeBridgeCommand, HOSTED_ORIGIN } from './agent-apps.js';
import { DEFAULT_MCP_PORT } from './server.js';

const DEFAULT_ADDRESSES = [`${HOSTED_ORIGIN}/mcp`, `http://127.0.0.1:${String(DEFAULT_MCP_PORT)}/mcp`];
const LOOPBACK = new Set(['127.0.0.1', 'localhost']);

let current: () => readonly (string | undefined)[] = () => [];

export function provideOnlookAddresses(read: () => readonly (string | undefined)[]): void {
  current = read;
}

export function onlookMcpAddresses(): string[] {
  return [...new Set([...DEFAULT_ADDRESSES, ...current().filter((address): address is string => address !== undefined)])];
}

function parse(address: unknown): URL | undefined {
  if (typeof address !== 'string') return undefined;
  try {
    return new URL(address);
  } catch {
    return undefined;
  }
}

/** Onlook's old stdio bridge in the Claude config `env` names; a `serverName` deny would also block someone else's `onlook`. */
export function onlookBridgeCommands(env: Env): [string, ...string[]][] {
  const claudeConfigDir = env['CLAUDE_CONFIG_DIR'];
  const command = claudeCodeBridgeCommand(agentAppPaths({ home: homedir(), ...(claudeConfigDir === undefined || claudeConfigDir === '' ? {} : { claudeConfigDir }) }).claudeJson);
  return command === undefined ? [] : [command];
}

export type McpDenial = { serverUrl: string } | { serverCommand: [string, ...string[]] };

/** Claude Code's `serverUrl` patterns, which also match an account connector by the address it proxies, and exact `serverCommand` lines (ONL-3703). */
export function onlookMcpDenials(addresses: readonly string[], commands: readonly (readonly [string, ...string[]])[] = []): McpDenial[] {
  const patterns = new Set<string>();
  for (const address of addresses) {
    const url = parse(address);
    if (url === undefined) continue;
    if (!LOOPBACK.has(url.hostname)) {
      patterns.add(`${url.origin}/*`);
      continue;
    }
    for (const host of LOOPBACK) {
      const origin = `${url.protocol}//${host}:${url.port}`;
      patterns.add(`${origin}/mcp`);
      patterns.add(`${origin}/mcp/*`);
    }
  }
  const denials: McpDenial[] = [...patterns].map((serverUrl) => ({ serverUrl }));
  for (const [command, ...args] of commands) denials.push({ serverCommand: [command, ...args] });
  return denials;
}

export function isOnlookMcpAddress(address: unknown, addresses: readonly string[]): boolean {
  const url = parse(address);
  if (url === undefined) return false;
  return addresses.some((own) => {
    const ownUrl = parse(own);
    if (ownUrl === undefined) return false;
    if (!LOOPBACK.has(ownUrl.hostname)) return url.origin === ownUrl.origin;
    return LOOPBACK.has(url.hostname) && url.protocol === ownUrl.protocol && url.port === ownUrl.port && (url.pathname === '/mcp' || url.pathname.startsWith('/mcp/'));
  });
}
