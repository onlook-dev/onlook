import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import { isOutsideAgentName, type OutsideAgentName } from '@studio/events';
import type { AgentRelayCall, AgentRelayExecutor } from '../cloud/client.js';
import type { ClientKind } from './clients.js';
import { connectInMemory } from './shown.js';

const HOSTED_KINDS: readonly AgentRelayCall['kind'][] = ['claude-code', 'codex', 'claude-desktop', 'gemini', 'other'];
const CALL_TIMEOUT_MS = 50_000;

const hostedKind = (kind: string): ClientKind => HOSTED_KINDS.find((known) => known === kind) ?? 'other';

const stillRunning = (tool: string) => ({
  content: [{ type: 'text', text: `${tool} is still running in Onlook and didn't finish in time, so it may still happen. Check before trying it again.` }],
  isError: true,
});

export function hostedExecutor(
  serverFor: (kind: ClientKind, from: OutsideAgentName, seat: string, agentName: string) => McpServer,
  timeoutMs = CALL_TIMEOUT_MS,
): AgentRelayExecutor {
  return {
    call({ seat, kind, agentName, tool, args }) {
      const from = isOutsideAgentName(agentName) ? agentName : 'other';
      return connectInMemory(serverFor(hostedKind(kind), from, seat, agentName), async (client) => {
        try {
          return await client.callTool({ name: tool, arguments: args }, undefined, { timeout: timeoutMs });
        } catch (error) {
          if (error instanceof McpError && error.code === ErrorCode.RequestTimeout) return stillRunning(tool);
          throw error;
        }
      });
    },
  };
}
