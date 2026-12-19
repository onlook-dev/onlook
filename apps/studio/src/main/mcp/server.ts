import { readFileSync } from 'node:fs';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { DevSwitch } from '../env/dev-switches.js';
import { writeAtomicFile } from '../fs-atomic.js';
import { log } from '../log/index.js';
import { isOnlookSetup } from './clients.js';
import { AUTH_PATHS, type LocalAuth } from './local-auth.js';
import { SETUP_GUIDE_PATH, type LocalAgentServerFailure } from '@studio/events';

export const DEFAULT_MCP_PORT = 47820;
export const MAX_REQUEST_BYTES = 1024 * 1024;
const REFUSAL_LOG_EVERY_MS = 10_000;

const logger = log('mcp');
const TOKEN_SHAPE = /^[A-Za-z0-9_-]{32}$/;
const SESSION_NOT_FOUND = { jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Session not found' } };

interface StdioEntry {
  command: string;
  args: string[];
}

export interface McpConnectionFile {
  url: string;
  tokenUrl: string;
  token: string;
  port: number;
  pid: number;
  stdio?: StdioEntry;
}

interface ClientInfo {
  name: string;
  version: string | null;
}

export interface McpServerOptions {
  port: number;
  connectionFile: string;
  build: (sessionId: string | undefined) => McpServer;
  /** Not called for a connection Onlook's own setup makes. `authorization` is the request's own header, so a signed-in app can be told apart by its sign-in. */
  onConnect?: (client: ClientInfo, sessionId: string, authorization: string | undefined) => void;
  /** `reinitializes`: the client said, with the `onlook-reinitializes` header, that it initializes again on a 404, as the bridge does. */
  sessionIdFor?: (client: ClientInfo, request: { reinitializes: boolean }) => string | Promise<string>;
  /** False when what the session's client was shown has changed since: a 404 sends it back to initialize. */
  isCurrentSession?: (sessionId: string) => boolean | Promise<boolean>;
  onSessionEnd?: (sessionId: string) => void;
  /** Signs in an app that came without the token: `/mcp` alone answers 401 and points it here; undefined leaves only the token address. */
  localAuth?: LocalAuth;
  /** The setup guide, in Markdown, served without the token at `SETUP_GUIDE_PATH`; undefined serves none. */
  guide?: (connection: McpConnectionFile) => string | undefined;
  onGuideRead?: (userAgent: string | undefined) => void;
}

export interface RunningMcpServer {
  port: number;
  token: string;
  connection: McpConnectionFile;
  close: () => Promise<void>;
}

type PortSwitches = { readonly [Name in Extract<DevSwitch, 'mcpPort' | 'stateRoot' | 'agentHeadless'>]: string | undefined };

export function mcpPortFor(options: { enabled: boolean; packaged: boolean; switches: PortSwitches }): number | undefined {
  if (!options.enabled) return undefined;
  const requested = options.switches.mcpPort;
  if (requested !== undefined && requested !== '') {
    const port = Number(requested);
    return Number.isInteger(port) && port >= 0 && port <= 65_535 ? port : undefined;
  }
  const bypassesInstanceLock = options.switches.stateRoot !== undefined || options.switches.agentHeadless !== undefined;
  return options.packaged && !bypassesInstanceLock ? DEFAULT_MCP_PORT : undefined;
}

export function writeConnectionFile(file: string, connection: McpConnectionFile): void {
  try {
    writeAtomicFile(file, `${JSON.stringify(connection, null, 2)}\n`, { mode: 0o600 });
  } catch (error) {
    logger.warn('mcp connection file not written', { error: error instanceof Error ? error.message : 'unknown' });
  }
}

function storedToken(file: string): string | undefined {
  try {
    const token = (JSON.parse(readFileSync(file, 'utf8')) as { token?: unknown }).token;
    return typeof token === 'string' && TOKEN_SHAPE.test(token) ? token : undefined;
  } catch {
    return undefined;
  }
}

const digest = (value: string): Buffer => createHash('sha256').update(value).digest();

function sameToken(given: string, token: string): boolean {
  return timingSafeEqual(digest(given), digest(token));
}

function presentedToken(req: IncomingMessage): string | undefined {
  const path = new URL(req.url ?? '/', 'http://localhost').pathname;
  if (path.startsWith('/mcp/')) return path.slice('/mcp/'.length);
  if (path !== '/mcp') return undefined;
  const header = req.headers.authorization;
  return header?.startsWith('Bearer ') === true ? header.slice('Bearer '.length) : undefined;
}

type Refusal = { status: 403 | 404; reason: 'origin' | 'no-token' | 'wrong-token' | 'host' };

function isOurHost(req: IncomingMessage, port: number): boolean {
  return req.headers.host === `127.0.0.1:${String(port)}` || req.headers.host === `localhost:${String(port)}`;
}

function refusal(req: IncomingMessage, token: string, port: number): Refusal | undefined {
  if (req.headers.origin !== undefined) return { status: 403, reason: 'origin' };
  const given = presentedToken(req);
  if (given === undefined) return { status: 404, reason: 'no-token' };
  if (!sameToken(given, token)) return { status: 404, reason: 'wrong-token' };
  if (!isOurHost(req, port)) return { status: 404, reason: 'host' };
  return undefined;
}

/** Undefined once the request may go on to the tools; otherwise it has been answered. */
async function signInGate(req: IncomingMessage, res: ServerResponse, token: string, port: number, auth: LocalAuth | undefined, noteRefused: Refused): Promise<'served' | undefined> {
  const path = new URL(req.url ?? '/', 'http://localhost').pathname;
  if (auth !== undefined && AUTH_PATHS.has(path)) {
    if (!isOurHost(req, port)) {
      noteRefused('host', 404);
      res.writeHead(404).end();
      return 'served';
    }
    if (req.headers.origin !== undefined && req.method !== 'GET') {
      noteRefused('origin', 403);
      res.writeHead(403).end();
      return 'served';
    }
    if (await auth.handle(req, res)) return 'served';
  }
  const refused = refusal(req, token, port);
  if (refused === undefined) return undefined;
  const isSignInPath = auth !== undefined && path === '/mcp' && (refused.reason === 'no-token' || refused.reason === 'wrong-token') && isOurHost(req, port);
  if (isSignInPath && auth.approvalFor(req.headers.authorization) !== undefined) return undefined;
  noteRefused(refused.reason, isSignInPath ? 401 : refused.status);
  if (isSignInPath) auth.challenge(req, res, refused.reason === 'wrong-token');
  else res.writeHead(refused.status).end();
  return 'served';
}

type Body = { ok: true; value: unknown } | { ok: false; status: 400 | 413; reason: 'too-large' | 'not-json' };

async function readBody(req: IncomingMessage): Promise<Body> {
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > MAX_REQUEST_BYTES) return { ok: false, status: 413, reason: 'too-large' };
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_REQUEST_BYTES) return { ok: false, status: 413, reason: 'too-large' };
    chunks.push(chunk as Buffer);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  if (raw === '') return { ok: true, value: undefined };
  try {
    return { ok: true, value: JSON.parse(raw) as unknown };
  } catch {
    return { ok: false, status: 400, reason: 'not-json' };
  }
}

function clientOf(params: unknown): ClientInfo {
  const info = ((params as { clientInfo?: unknown } | undefined)?.clientInfo ?? {}) as { name?: unknown; version?: unknown };
  return {
    name: typeof info.name === 'string' && info.name !== '' ? info.name.slice(0, 60) : 'unknown',
    version: typeof info.version === 'string' ? info.version.slice(0, 40) : null,
  };
}

type Refused = (reason: Refusal['reason'] | 'too-large' | 'not-json' | 'stale-session', status: number) => void;

function refusalLog(): Refused {
  const byReason = new Map<string, { lastLoggedAt: number; unlogged: number }>();
  return (reason, status) => {
    const now = Date.now();
    const seen = byReason.get(reason) ?? { lastLoggedAt: -Infinity, unlogged: 0 };
    byReason.set(reason, seen);
    if (now - seen.lastLoggedAt < REFUSAL_LOG_EVERY_MS) {
      seen.unlogged += 1;
      return;
    }
    logger.warn('mcp request refused', { reason, status, ...(seen.unlogged > 0 ? { unlogged: seen.unlogged } : {}) });
    seen.lastLoggedAt = now;
    seen.unlogged = 0;
  };
}

function serveGuide(req: IncomingMessage, res: ServerResponse, port: number, guide: string, noteRefused: Refused, onRead: McpServerOptions['onGuideRead']): void {
  if (!isOurHost(req, port)) {
    noteRefused('host', 404);
    res.writeHead(404).end();
    return;
  }
  if (req.headers.origin !== undefined) {
    noteRefused('origin', 403);
    res.writeHead(403).end();
    return;
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { Allow: 'GET' }).end();
    return;
  }
  res.writeHead(200, { 'content-type': 'text/markdown; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }).end(req.method === 'HEAD' ? undefined : guide);
  if (req.method === 'GET') onRead?.(req.headers['user-agent']);
}

async function handle(req: IncomingMessage, res: ServerResponse, token: string, port: number, options: McpServerOptions, noteRefused: Refused, connection: () => McpConnectionFile | undefined): Promise<void> {
  const current = connection();
  const guide = current !== undefined && new URL(req.url ?? '/', 'http://localhost').pathname === SETUP_GUIDE_PATH ? options.guide?.(current) : undefined;
  if (guide !== undefined) {
    serveGuide(req, res, port, guide, noteRefused, options.onGuideRead);
    return;
  }
  if ((await signInGate(req, res, token, port, options.localAuth, noteRefused)) === 'served') return;
  if (req.method === 'DELETE') {
    const sessionId = req.headers['mcp-session-id'];
    if (typeof sessionId !== 'string' || sessionId === '') {
      res.writeHead(400).end();
      return;
    }
    options.onSessionEnd?.(sessionId);
    res.writeHead(200).end();
    return;
  }
  if (req.method !== 'POST') {
    res.writeHead(405, { Allow: 'POST, DELETE' }).end();
    return;
  }
  const body = await readBody(req);
  if (!body.ok) {
    noteRefused(body.reason, body.status);
    res.writeHead(body.status, { connection: 'close' }).end();
    return;
  }
  const message = typeof body.value === 'object' && body.value !== null ? (body.value as { method?: unknown; params?: unknown }) : undefined;
  let sessionId: string | undefined;
  if (message?.method === 'initialize') {
    const client = clientOf(message.params);
    sessionId = (await options.sessionIdFor?.(client, { reinitializes: req.headers['onlook-reinitializes'] === '1' })) ?? randomUUID();
    res.setHeader('mcp-session-id', sessionId);
    if (!isOnlookSetup(req.headers['user-agent'])) options.onConnect?.(client, sessionId, req.headers.authorization);
  } else {
    const presented = req.headers['mcp-session-id'];
    sessionId = typeof presented === 'string' ? presented : undefined;
    if (sessionId !== undefined && options.isCurrentSession !== undefined && !(await options.isCurrentSession(sessionId))) {
      options.onSessionEnd?.(sessionId);
      noteRefused('stale-session', 404);
      res.writeHead(404, { 'content-type': 'application/json' }).end(JSON.stringify(SESSION_NOT_FOUND));
      return;
    }
  }
  const server = options.build(sessionId);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on('close', () => {
    void transport.close();
    void server.close();
  });
  await server.connect(transport);
  await transport.handleRequest(req, res, body.value);
}

type McpStartup = (RunningMcpServer & { phase: 'listening' }) | { phase: 'failed'; failure: LocalAgentServerFailure };

export function startMcpServer(options: McpServerOptions): Promise<McpStartup> {
  const token = storedToken(options.connectionFile) ?? randomBytes(24).toString('base64url');
  let port = options.port;
  let listening: McpConnectionFile | undefined;
  const noteRefused = refusalLog();
  const http: Server = createServer((req, res) => {
    handle(req, res, token, port, options, noteRefused, () => listening).catch((error: unknown) => {
      logger.error('mcp request failed', { error: error instanceof Error ? error.message : 'unknown' });
      if (!res.headersSent) res.writeHead(500).end();
    });
  });
  return new Promise((resolve) => {
    const onListenError = (error: NodeJS.ErrnoException): void => {
      logger.warn('mcp server failed', { port: options.port, code: error.code ?? 'unknown' });
      const reason = error.code === 'EADDRINUSE' ? 'port-in-use' : error.code === 'EACCES' || error.code === 'EPERM' ? 'port-blocked' : 'other';
      resolve({ phase: 'failed', failure: { port: options.port, reason } });
    };
    http.once('error', onListenError);
    http.listen(options.port, '127.0.0.1', () => {
      http.off('error', onListenError);
      http.on('error', (error: NodeJS.ErrnoException) => logger.warn('mcp server error', { port, code: error.code ?? 'unknown' }));
      port = (http.address() as AddressInfo).port;
      const connection: McpConnectionFile = {
        url: `http://127.0.0.1:${String(port)}/mcp`,
        tokenUrl: `http://127.0.0.1:${String(port)}/mcp/${token}`,
        token,
        port,
        pid: process.pid,
      };
      listening = connection;
      writeConnectionFile(options.connectionFile, connection);
      logger.info('mcp server listening', { port });
      resolve({
        phase: 'listening',
        port,
        token,
        connection,
        close: () => new Promise<void>((done) => {
          http.closeAllConnections();
          http.close(() => done());
        }),
      });
    });
  });
}
