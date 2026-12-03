import { readFileSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';

export interface McpConnection {
  url: string;
  tokenUrl: string;
  token: string;
  port: number;
}

/** `undefined` until the app's server has listened once on this state root. */
export function mcpConnection(app: { stateRoot: string }): McpConnection | undefined {
  try {
    return JSON.parse(readFileSync(join(app.stateRoot, 'mcp.json'), 'utf8')) as McpConnection;
  } catch {
    return undefined;
  }
}

export interface McpReply {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: unknown;
}

export interface McpPost {
  path?: string;
  method?: string;
  headers?: Record<string, string | undefined>;
  body?: unknown;
  raw?: string;
}

export interface McpToolResult {
  isError: boolean;
  text: string;
  content: unknown[];
  error?: { code: number; message: string };
}

export interface McpClient {
  readonly sessionId: string | undefined;
  post(post: McpPost): Promise<McpReply>;
  initialize(clientName?: string): Promise<McpReply>;
  listTools(): Promise<{ name: string; description?: string; inputSchema?: unknown; annotations?: Record<string, unknown> }[]>;
  callTool(name: string, args?: Record<string, unknown>): Promise<McpToolResult>;
}

/** Speaks the protocol by hand over `node:http`, so a call can carry any Host, Origin or path. */
export function mcpClient(options: { port: number; token: string }): McpClient {
  let sessionId: string | undefined;
  let nextId = 1;

  const post = ({ path = '/mcp', method = 'POST', headers = {}, body, raw }: McpPost): Promise<McpReply> =>
    new Promise((resolve, reject) => {
      const payload = raw ?? (body === undefined ? '' : JSON.stringify(body));
      const sent: Record<string, string> = {
        host: `127.0.0.1:${String(options.port)}`,
        authorization: `Bearer ${options.token}`,
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
        'content-length': String(Buffer.byteLength(payload)),
        ...(sessionId === undefined ? {} : { 'mcp-session-id': sessionId }),
      };
      for (const [name, value] of Object.entries(headers)) {
        if (value === undefined) delete sent[name];
        else sent[name] = value;
      }
      const req = request({ host: '127.0.0.1', port: options.port, path, method, headers: sent }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let parsed: unknown = text;
          try {
            parsed = text === '' ? undefined : JSON.parse(text);
          } catch {
            parsed = text;
          }
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: parsed });
        });
      });
      req.on('error', reject);
      req.end(payload);
    });

  const rpc = (method: string, params?: unknown): Promise<McpReply> =>
    post({ body: { jsonrpc: '2.0', id: nextId++, method, ...(params === undefined ? {} : { params }) } });

  return {
    get sessionId() {
      return sessionId;
    },
    post,
    async initialize(clientName = 'studio-fixtures') {
      sessionId = undefined;
      const reply = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: clientName, version: '0' } });
      const issued = reply.headers['mcp-session-id'];
      sessionId = typeof issued === 'string' ? issued : undefined;
      await post({ body: { jsonrpc: '2.0', method: 'notifications/initialized' } });
      return reply;
    },
    async listTools() {
      const reply = await rpc('tools/list');
      return ((reply.body as { result?: { tools?: unknown[] } }).result?.tools ?? []) as Awaited<ReturnType<McpClient['listTools']>>;
    },
    async callTool(name, args = {}) {
      const reply = await rpc('tools/call', { name, arguments: args });
      const body = reply.body as { result?: { content?: unknown[]; isError?: boolean }; error?: { code: number; message: string } };
      const content = body.result?.content ?? [];
      const text = content
        .map((part) => ((part as { type?: string; text?: string }).type === 'text' ? (part as { text: string }).text : ''))
        .filter((line) => line !== '')
        .join('\n');
      return { isError: body.result?.isError === true || body.error !== undefined, text, content, ...(body.error === undefined ? {} : { error: body.error }) };
    },
  };
}
