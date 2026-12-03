export const OUTSIDE_AGENT_NAMES = ['claude', 'claude-code', 'codex', 'antigravity', 'gemini-cli', 'gemini', 'other'] as const;
export type OutsideAgentName = (typeof OUTSIDE_AGENT_NAMES)[number];

const SHOWN: Record<Exclude<OutsideAgentName, 'other'>, string> = {
  claude: 'Claude',
  'claude-code': 'Claude Code',
  codex: 'Codex',
  antigravity: 'Antigravity',
  'gemini-cli': 'Gemini CLI',
  gemini: 'Gemini',
};

export function isOutsideAgentName(value: unknown): value is OutsideAgentName {
  return typeof value === 'string' && (OUTSIDE_AGENT_NAMES as readonly string[]).includes(value);
}

/** From the name an MCP client sends in `initialize`; `other` is a client Onlook has no name for. */
export function outsideAgentNameOf(clientName: string | undefined): OutsideAgentName {
  const key = clientName?.toLowerCase() ?? '';
  if (key === 'claude-code') return 'claude-code';
  if (key.includes('codex')) return 'codex';
  if (key === 'claude-ai' || key.startsWith('local-agent-mode-')) return 'claude';
  if (key.startsWith('antigravity')) return 'antigravity';
  if (key === 'gemini-cli') return 'gemini-cli';
  if (key.includes('gemini')) return 'gemini';
  return 'other';
}

/** The product name to show for an agent; null for `other`, which the interface words as "your agent" in the person's language. */
export function outsideAgentDisplayName(name: OutsideAgentName): string | null {
  return name === 'other' ? null : SHOWN[name];
}
