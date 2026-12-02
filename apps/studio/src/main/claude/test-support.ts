import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const HOME_CLAUDE_CONFIG = '{"personal":"unchanged"}\n';
export const HOME_CLAUDE_SETTINGS = '{"permissions":{"deny":[]}}\n';

/** What a person who already uses Claude has where the CLI looks by default. */
export function writeHomeClaudeSetup(home: string): void {
  mkdirSync(join(home, '.claude'));
  writeFileSync(join(home, '.claude.json'), HOME_CLAUDE_CONFIG);
  writeFileSync(join(home, '.claude', 'settings.json'), HOME_CLAUDE_SETTINGS);
}
