import type { AgentConnection, CodexSetupState } from '@studio/events';

export function connectionForChat(connection: AgentConnection, codex: CodexSetupState): AgentConnection {
  if (connection.harness !== 'codex' || connection.status !== 'cli_missing') return connection;

  let detail: string | undefined;
  switch (codex.status) {
    case 'failed':
    case 'broken':
    case 'outdated':
    case 'unsupported':
      detail = codex.message || undefined;
      break;
    default:
      break;
  }
  if (connection.detail === detail) return connection;
  return { status: 'cli_missing', harness: 'codex', ...(detail === undefined ? {} : { detail }) };
}
