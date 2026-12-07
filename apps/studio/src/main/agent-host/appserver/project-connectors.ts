import type { McpServerConfig } from '@anthropic-ai/claude-agent-sdk';

export function codexProjectConfig(servers: Record<string, McpServerConfig>): Record<string, unknown> {
  const config: Record<string, unknown> = {};
  for (const [id, server] of Object.entries(servers)) {
    if (server.type === 'http') config[`mcp_servers.${id}`] = { url: server.url, ...(server.headers === undefined ? {} : { http_headers: server.headers }) };
    else if ('command' in server) config[`mcp_servers.${id}`] = { command: server.command, ...(server.args === undefined ? {} : { args: server.args }), ...(server.env === undefined ? {} : { env: server.env }) };
  }
  return config;
}
