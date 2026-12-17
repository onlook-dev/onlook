import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Env } from '../env/shell-env.js';
import { hostPlatform } from '../env/platform.js';
import { windowsShellRules } from './shell-approval.js';

export function windowsShellPermissions(env: Env, platform: NodeJS.Platform = hostPlatform()): { phase: 'readable' | 'unreadable'; ask: string[]; deny: string[] } {
  if (platform !== 'win32') return { phase: 'readable', ask: [], deny: [] };
  try {
    const settings = JSON.parse(readFileSync(join(env['CLAUDE_CONFIG_DIR'] ?? join(homedir(), '.claude'), 'settings.json'), 'utf8')) as { permissions?: { ask?: unknown; deny?: unknown } };
    if (typeof settings !== 'object' || settings === null || Array.isArray(settings)) throw new Error('Invalid settings');
    const permissions = settings.permissions;
    if (permissions !== undefined && (typeof permissions !== 'object' || permissions === null || Array.isArray(permissions))) throw new Error('Invalid permissions');
    const shellRules = (value: unknown): string[] => {
      if (value === undefined) return [];
      if (!Array.isArray(value) || value.some((rule) => typeof rule !== 'string')) throw new Error('Invalid permission rules');
      return windowsShellRules(value.filter((rule: string) => rule === 'Bash' || rule.startsWith('Bash(')), platform);
    };
    return { phase: 'readable', ask: shellRules(permissions?.ask), deny: shellRules(permissions?.deny) };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { phase: 'readable', ask: [], deny: [] };
    return { phase: 'unreadable', ask: ['Bash', 'PowerShell'], deny: [] };
  }
}
