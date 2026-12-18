import type { McpServerConfig } from '@anthropic-ai/claude-agent-sdk';
import { isolateProjectStdio, projectConnectorErrorMessage } from '../project-connector-process.js';

export function codexProjectConfig(servers: Record<string, McpServerConfig>, cwd?: string, errors: Record<string, string> = {}): Record<string, unknown> {
  const config: Record<string, unknown> = {};
  for (const [id, approved] of Object.entries(servers)) {
    let server: McpServerConfig;
    try { server = isolateProjectStdio(approved, cwd); }
    catch (error) {
      errors[id] = projectConnectorErrorMessage(error);
      continue;
    }
    if (server.type === 'http') config[`mcp_servers.${id}`] = { url: server.url, ...(server.headers === undefined ? {} : { http_headers: server.headers }) };
    else if ('command' in server) config[`mcp_servers.${id}`] = { command: server.command, ...(server.args === undefined ? {} : { args: server.args }), ...(server.env === undefined ? {} : { env: server.env }), env_vars: [] };
  }
  return config;
}
