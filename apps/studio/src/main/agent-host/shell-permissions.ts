import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Env } from '../env/shell-env.js';
import { hostPlatform } from '../env/platform.js';
import { windowsShellRules } from './shell-approval.js';

export function windowsShellPermissions(env: Env, platform: NodeJS.Platform = hostPlatform()): { ask: string[]; deny: string[] } {
  if (platform !== 'win32') return { ask: [], deny: [] };
  try {
    const settings = JSON.parse(readFileSync(join(env['CLAUDE_CONFIG_DIR'] ?? join(homedir(), '.claude'), 'settings.json'), 'utf8')) as { permissions?: { ask?: unknown; deny?: unknown } };
    const permissions = settings.permissions;
    const shellRules = (value: unknown): string[] => {
      if (value === undefined) return [];
      if (!Array.isArray(value) || value.some((rule) => typeof rule !== 'string')) throw new Error('Invalid permission rules');
      return windowsShellRules(value.filter((rule: string) => rule === 'Bash' || rule.startsWith('Bash(')), platform);
    };
    return { ask: shellRules(permissions?.ask), deny: shellRules(permissions?.deny) };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { ask: [], deny: [] };
    return { ask: ['Bash', 'PowerShell'], deny: [] };
  }
}
