import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { codexOnlookTransport } from '../../mcp/agent-apps.js';

/** Codex merges an override key by key: a url on a stdio entry, or `enabled` with no entry, stops it starting (ONL-3701). */
export const ONLOOK_ENTRY_OFF = '{url="http://127.0.0.1:9/",enabled=false}';

export function onlookEntryOverride(configText: string | undefined, inWsl = false): Record<string, string> {
  if (inWsl) return {};
  const transport = configText === undefined ? 'none' : codexOnlookTransport(configText);
  if (transport === 'none' || transport === 'http') return { 'mcp_servers.onlook': ONLOOK_ENTRY_OFF };
  return transport === 'stdio' ? { 'mcp_servers.onlook.enabled': 'false' } : {};
}

export function readCodexConfig(env: Readonly<Record<string, string | undefined>>): string | undefined {
  try {
    return readFileSync(join(env['CODEX_HOME'] || join(homedir(), '.codex'), 'config.toml'), 'utf8');
  } catch {
    return undefined;
  }
}
