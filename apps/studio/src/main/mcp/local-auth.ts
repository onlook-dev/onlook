import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http';
import { t, type StringKey } from '@studio/i18n';
import { writeAtomicFile } from '../fs-atomic.js';
import { log } from '../log/index.js';
import { ownListener, type Listener } from './listener.js';

const logger = log('mcp');

export const CLAUDE_CODE_CLIENT = 'https://claude.ai/oauth/claude-code-client-metadata';
export const CODEX_CLIENT = 'https://chatgpt.com/oauth/codex/client.json';
const CODEX_SERVER_CLIENT = /^https:\/\/chatgpt\.com\/oauth\/codex\/[A-Za-z0-9_-]{12}\/client\.json$/;
const KNOWN_CLIENTS: Record<string, string> = {
  [CLAUDE_CODE_CLIENT]: 'Claude Code',
  [CODEX_CLIENT]: 'Codex',
  'https://antigravity.google/oauth/client-metadata.json': 'Antigravity',
  'https://opencode.ai/oauth/opencode/client.json': 'OpenCode',
};
/** What each known app's own executable is called, read from its path (`listener.ts` `readableName`). */
const KNOWN_PROCESSES: Record<string, readonly string[]> = {
  'Claude Code': ['claude'],
  Codex: ['codex'],
  Antigravity: ['antigravity', 'agy'],
  OpenCode: ['opencode'],
};
const CODE_TTL_MS = 120_000;
const ACCESS_TTL_S = 3_600;
const REFRESH_TTL_MS = 30 * 24 * 3_600_000;
/** Claude Code in a terminal and in Claude Desktop share one stored sign-in, so two of them may refresh with the same token at once (ONL-3627). */
const REFRESH_REUSE_MS = 10_000;
const DENY_HOLD_MS = 60_000;
const CONNECT_WINDOW_MS = 2 * 60_000;
const DECIDE_TIMEOUT_MS = 5 * 60_000;
const CALLBACK_TIMEOUT_MS = 5_000;
const MAX_WAITING = 3;
const MAX_REGISTERED = 32;
const MAX_BODY_BYTES = 64 * 1024;

export const AUTH_PATHS = new Set([
  '/.well-known/oauth-protected-resource',
  '/.well-known/oauth-protected-resource/mcp',
  '/.well-known/oauth-authorization-server',
  '/.well-known/openid-configuration',
  '/register',
  '/authorize',
  '/authorize/wait',
  '/token',
]);

export interface Approval {
  clientId: string;
  label: string;
  /** The name came from the app's own registration, so it is the app's claim, not one Onlook knows. */
  isSelfNamed: boolean;
  approvedAt: number;
}

type SignInOutcome = 'approved' | 'denied' | 'timed-out' | 'cancelled';

export interface SignInAnswer {
  clientId: string;
  outcome: SignInOutcome;
  via: 'dialog' | 'connect';
}

interface AuthorizeRequest {
  clientId: string;
  label: string;
  isSelfNamed: boolean;
  redirectUri: string;
  state: string | undefined;
  challenge: string;
  issuer: string;
}

interface Registered {
  label: string;
  redirectUris: string[];
  at: number;
}

interface Held {
  clientId: string;
  expires: number;
  isSpent?: boolean;
}

interface Stored {
  approvals: Approval[];
  registered: Record<string, Registered>;
  /** Keyed by the token's sha256; the token itself is never written. */
  access: Record<string, Held>;
  refresh: Record<string, Held>;
}

interface DirectResult {
  ok: boolean;
  reason?: string;
  /** How the code reached the app: its loopback callback, or typed into the terminal it reads from. */
  delivered?: 'callback' | 'terminal';
}

export interface LocalAuth {
  /** True when the request was a sign-in request and has been answered. */
  handle: (req: IncomingMessage, res: ServerResponse) => Promise<boolean>;
  approvalFor: (authorization: string | undefined) => Approval | undefined;
  challenge: (req: IncomingMessage, res: ServerResponse, invalid: boolean) => void;
  approvals: () => Approval[];
  revoke: (clientId: string) => boolean;
  /** A Connect press that opens a browser sign-in: the next sign-in from that app, and only that one, is approved with no dialog. */
  expectConnect: (clientId: string) => void;
  /** Answers the sign-in an app printed in the terminal Onlook holds: its loopback callback first, else `type` writes the answer into that terminal. */
  completeDirect: (authorizeUrl: string, serverOrigin: string, type?: (answer: string) => void) => Promise<DirectResult>;
}

export interface LocalAuthOptions {
  store: string;
  ask: (request: { label: string; isSelfNamed: boolean; process: string }, signal: AbortSignal) => Promise<boolean>;
  now?: () => number;
  /** Calls the app's callback; `address` is the socket the app was found listening on. */
  callback?: (url: string, address?: string) => Promise<number>;
  /** This user's process listening on a loopback port, or undefined. */
  findListener?: (port: number) => Promise<Listener | undefined>;
  callbackTimeoutMs?: number;
  decideTimeoutMs?: number;
  onChange?: () => void;
  onAnswer?: (answer: SignInAnswer) => void;
}

const newToken = (): string => randomBytes(32).toString('base64url');

/** A GET of the app's callback, at the socket it listens on when that is known, with the Host it expects. */
function getCallback(url: string, address: string | undefined, timeoutMs: number): Promise<number> {
  const target = new URL(url);
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: address ?? target.hostname.replace(/^\[|\]$/g, ''), port: Number(target.port === '' ? 80 : target.port), path: `${target.pathname}${target.search}`, method: 'GET', headers: { host: target.host }, timeout: timeoutMs },
      (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      },
    );
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end();
  });
}
const s256 = (value: string): string => createHash('sha256').update(value).digest('base64url');

/** Codex names a client per server when the server can't bind its answer to an issuer: the first 9 bytes of the server address's sha256. */
export function codexServerClient(mcpUrl: string): string {
  return `https://chatgpt.com/oauth/codex/${createHash('sha256').update(mcpUrl).digest().subarray(0, 9).toString('base64url')}/client.json`;
}

const UNSHOWABLE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

/** A name an app gave itself, without the characters that hide, reorder or break the text it is shown in. */
function showableName(name: string): string {
  return name.replace(UNSHOWABLE, '').trim().slice(0, 60);
}

function isLoopback(uri: string): boolean {
  try {
    const url = new URL(uri);
    return url.protocol === 'http:' && (url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '[::1]') && url.username === '' && url.password === '' && url.hash === '';
  } catch {
    return false;
  }
}

function sameLoopbackTarget(registered: string, given: string): boolean {
  if (registered === given) return true;
  if (!isLoopback(registered) || !isLoopback(given)) return false;
  const a = new URL(registered);
  const b = new URL(given);
  return a.hostname === b.hostname && a.pathname === b.pathname && a.search === b.search;
}

function withParams(uri: string, params: Record<string, string | undefined>): string {
  const pairs = Object.entries(params)
    .filter((entry): entry is [string, string] => entry[1] !== undefined)
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`);
  return `${uri}${uri.includes('?') ? '&' : '?'}${pairs.join('&')}`;
}

async function bodyOf(req: IncomingMessage): Promise<string | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) return undefined;
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function json(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers }).end(JSON.stringify(body));
}

const ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escapeHtml = (value: string): string => value.replace(/[&<>"']/g, (char) => ESCAPES[char] ?? char);

type PageKind = 'waiting' | 'connected' | 'ended' | 'refused' | 'busy' | 'asking' | 'failed';

const PAGE: Record<PageKind, { title: StringKey; text: StringKey }> = {
  waiting: { title: 'onboarding.agentApps.signInPage.waiting.title', text: 'onboarding.agentApps.signInPage.waiting.text' },
  connected: { title: 'onboarding.agentApps.signInPage.connected.title', text: 'onboarding.agentApps.signInPage.connected.text' },
  ended: { title: 'onboarding.agentApps.signInPage.ended.title', text: 'onboarding.agentApps.signInPage.ended.text' },
  refused: { title: 'onboarding.agentApps.signInPage.refused.title', text: 'onboarding.agentApps.signInPage.refused.text' },
  busy: { title: 'onboarding.agentApps.signInPage.busy.title', text: 'onboarding.agentApps.signInPage.busy.text' },
  asking: { title: 'onboarding.agentApps.signInPage.asking.title', text: 'onboarding.agentApps.signInPage.asking.text' },
  failed: { title: 'onboarding.agentApps.signInPage.failed.title', text: 'onboarding.agentApps.signInPage.failed.text' },
};

function page(res: ServerResponse, status: number, kind: PageKind, app: string, next?: string): void {
  const title = escapeHtml(t(PAGE[kind].title, { app }));
  const text = escapeHtml(t(PAGE[kind].text, { app }));
  const refresh = next === undefined ? '' : `<meta http-equiv="refresh" content="1;url=${escapeHtml(next)}">`;
  res
    .writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'" })
    .end(`<!doctype html><html><head><meta charset="utf-8">${refresh}<title>${title}</title></head><body style="font:15px -apple-system,system-ui,sans-serif;margin:56px;color:#222"><h1 style="font-size:19px;font-weight:600">${title}</h1><p>${text}</p></body></html>`);
}

function emptyStore(): Stored {
  return { approvals: [], registered: {}, access: {}, refresh: {} };
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

function isApproval(value: unknown): value is Approval {
  return isRecord(value) && typeof value['clientId'] === 'string' && typeof value['label'] === 'string' && typeof value['isSelfNamed'] === 'boolean' && typeof value['approvedAt'] === 'number';
}

function isRegistered(value: unknown): value is Registered {
  return isRecord(value) && typeof value['label'] === 'string' && Array.isArray(value['redirectUris']) && value['redirectUris'].every((uri) => typeof uri === 'string') && typeof value['at'] === 'number';
}

const isHeld = (value: unknown): value is Held => isRecord(value) && typeof value['clientId'] === 'string' && typeof value['expires'] === 'number';

function entriesOf<T>(value: unknown, keep: (entry: unknown) => entry is T): Record<string, T> {
  return isRecord(value) ? Object.fromEntries(Object.entries(value).filter((entry): entry is [string, T] => keep(entry[1]))) : {};
}

/** `isWritable` is false when the file exists but could not be read: writing then would replace sign-ins Onlook never saw. */
function readStore(path: string): { stored: Stored; isWritable: boolean } {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? 'unknown';
    if (code === 'ENOENT') return { stored: emptyStore(), isWritable: true };
    logger.warn('mcp sign-ins not read', { code });
    return { stored: emptyStore(), isWritable: false };
  }
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    value = undefined;
  }
  if (!isRecord(value)) {
    logger.warn('mcp sign-ins unreadable, starting empty');
    return { stored: emptyStore(), isWritable: true };
  }
  const approvals = Array.isArray(value['approvals']) ? value['approvals'].filter(isApproval) : [];
  return { stored: { approvals, registered: entriesOf(value['registered'], isRegistered), access: entriesOf(value['access'], isHeld), refresh: entriesOf(value['refresh'], isHeld) }, isWritable: true };
}

/** Which app a client id is, where Onlook sets that app up itself. */
export function appOfClient(clientId: string): 'claude-code' | 'codex' | undefined {
  if (clientId === CLAUDE_CODE_CLIENT) return 'claude-code';
  return clientId === CODEX_CLIENT || CODEX_SERVER_CLIENT.test(clientId) ? 'codex' : undefined;
}

/** One app is one key: a hold, an open dialog and a Connect apply to the app, whichever of its ids it signs in under. */
const keyOf = (clientId: string): string => appOfClient(clientId) ?? clientId;

const portOf = (redirectUri: string): number => Number(new URL(redirectUri).port);

/** The process waiting for the answer looks like the app the request names; a name an app gave itself never does. */
function isItself(request: Pick<AuthorizeRequest, 'label' | 'isSelfNamed'>, listener: Listener): boolean {
  const known = KNOWN_PROCESSES[request.label];
  return !request.isSelfNamed && known !== undefined && known.includes(listener.name.toLowerCase());
}

type Answered = { kind: 'connected' } | { kind: 'ended' } | { kind: 'denied'; location: string };

/** A browser sends `none` for an address the person or an app opened, and `same-origin` for the waiting page's own refresh; a page elsewhere sends neither. */
function isOpenedDirectly(req: IncomingMessage, path: string): boolean {
  const site = req.headers['sec-fetch-site'];
  return site === undefined || site === 'none' || (path === '/authorize/wait' && site === 'same-origin');
}

export function createLocalAuth(options: LocalAuthOptions): LocalAuth {
  const now = options.now ?? Date.now;
  const callbackTimeoutMs = options.callbackTimeoutMs ?? CALLBACK_TIMEOUT_MS;
  const callback = options.callback ?? ((url: string, address?: string) => getCallback(url, address, callbackTimeoutMs));
  const findListener = options.findListener ?? ownListener;
  const decideTimeoutMs = options.decideTimeoutMs ?? DECIDE_TIMEOUT_MS;
  const { stored, isWritable } = readStore(options.store);
  let approvals = stored.approvals;
  const deniedAt = new Map<string, number>();
  const connectUntil = new Map<string, number>();
  const asking = new Set<string>();
  /** The open dialog of each app, so a Remove can close it and void its answer. */
  const dialogs = new Map<string, { controller: AbortController; isCancelled: boolean }>();
  const pending = new Map<string, { clientId: string; label: string; answer: Promise<Answered>; expires: number }>();
  const codes = new Map<string, { request: AuthorizeRequest; expires: number }>();

  const persist = (): void => {
    const at = now();
    for (const tokens of [stored.access, stored.refresh]) for (const [hash, held] of Object.entries(tokens)) if (held.expires < at) delete tokens[hash];
    if (!isWritable) {
      logger.warn('mcp sign-ins not written: the file could not be read at launch');
      return;
    }
    try {
      writeAtomicFile(options.store, `${JSON.stringify({ ...stored, approvals })}\n`, { mode: 0o600 });
    } catch (error) {
      logger.warn('mcp sign-ins not written', { error: error instanceof Error ? error.message : 'unknown' });
    }
  };

  const prune = (): void => {
    const at = now();
    for (const [code, held] of codes) if (held.expires < at) codes.delete(code);
    for (const [id, held] of pending) if (held.expires < at) pending.delete(id);
    for (const [key, until] of connectUntil) if (until <= at) connectUntil.delete(key);
  };

  const approvalOf = (clientId: string): Approval | undefined => approvals.find((approval) => approval.clientId === clientId);

  const nameOf = (clientId: string, issuer: string): { label: string; isSelfNamed: boolean } | undefined => {
    const known = KNOWN_CLIENTS[clientId];
    if (known !== undefined) return { label: known, isSelfNamed: false };
    if (clientId === codexServerClient(`${issuer}/mcp`)) return { label: 'Codex', isSelfNamed: false };
    const reg = stored.registered[clientId];
    return reg === undefined ? undefined : { label: reg.label, isSelfNamed: true };
  };

  const baseOf = (req: IncomingMessage): string => `http://${req.headers.host ?? '127.0.0.1'}`;

  const parseAuthorize = (url: URL, issuer: string): { ok: true; request: AuthorizeRequest } | { ok: false; reason: string } => {
    const q = url.searchParams;
    const clientId = q.get('client_id') ?? '';
    const redirectUri = q.get('redirect_uri') ?? '';
    const name = nameOf(clientId, issuer);
    if (q.get('response_type') !== 'code') return { ok: false, reason: 'response_type' };
    if (name === undefined) return { ok: false, reason: 'unknown-client' };
    const reg = stored.registered[clientId];
    const redirectOk = reg === undefined ? isLoopback(redirectUri) : reg.redirectUris.some((uri) => sameLoopbackTarget(uri, redirectUri));
    if (!redirectOk) return { ok: false, reason: 'redirect' };
    if (q.get('code_challenge_method') !== 'S256' || (q.get('code_challenge') ?? '') === '') return { ok: false, reason: 'pkce' };
    const resource = q.get('resource');
    if (resource !== null && resource !== `${issuer}/mcp` && resource !== `${issuer}/mcp/`) return { ok: false, reason: 'resource' };
    return { ok: true, request: { clientId, ...name, redirectUri, state: q.get('state') ?? undefined, challenge: q.get('code_challenge') ?? '', issuer } };
  };

  /** One code for this one request, to its own redirect; the app is recorded as allowed once it collects it. */
  const approve = (request: AuthorizeRequest): string => {
    deniedAt.delete(keyOf(request.clientId));
    const code = newToken();
    codes.set(code, { request, expires: now() + CODE_TTL_MS });
    return withParams(request.redirectUri, { code, state: request.state, iss: request.issuer });
  };

  const deny = (request: AuthorizeRequest): string => {
    deniedAt.set(keyOf(request.clientId), now());
    return withParams(request.redirectUri, { error: 'access_denied', error_description: 'The person chose Deny in Onlook.', state: request.state, iss: request.issuer });
  };

  const isRecentlyDenied = (clientId: string): boolean => {
    const at = deniedAt.get(keyOf(clientId));
    return at !== undefined && now() - at < DENY_HOLD_MS;
  };

  const isConnecting = (clientId: string): boolean => (connectUntil.get(keyOf(clientId)) ?? 0) > now();

  /** A Connect's sign-in is spent by the first one that arrives for its app. */
  const takeConnect = (clientId: string): boolean => {
    const key = keyOf(clientId);
    const until = connectUntil.get(key);
    connectUntil.delete(key);
    return until !== undefined && until > now();
  };

  /** Its own dialog for this request alone; the caller holds the app's one place in line. A Remove meanwhile closes it and voids the answer. */
  const decide = (request: AuthorizeRequest, listener: Listener): Promise<SignInOutcome> => {
    const key = keyOf(request.clientId);
    const dialog = { controller: new AbortController(), isCancelled: false };
    dialogs.set(key, dialog);
    let isTimedOut = false;
    const timer = setTimeout(() => {
      isTimedOut = true;
      dialog.controller.abort();
    }, decideTimeoutMs);
    return options
      .ask({ label: request.label, isSelfNamed: request.isSelfNamed || !isItself(request, listener), process: listener.name }, dialog.controller.signal)
      .catch(() => false)
      .then((approved) => {
        clearTimeout(timer);
        if (dialogs.get(key) === dialog) dialogs.delete(key);
        const outcome: SignInOutcome = dialog.isCancelled ? 'cancelled' : isTimedOut ? 'timed-out' : approved ? 'approved' : 'denied';
        options.onAnswer?.({ clientId: request.clientId, outcome, via: 'dialog' });
        return outcome;
      });
  };

  const issue = (res: ServerResponse, clientId: string): void => {
    const accessToken = newToken();
    const refreshToken = newToken();
    stored.access[s256(accessToken)] = { clientId, expires: now() + ACCESS_TTL_S * 1000 };
    stored.refresh[s256(refreshToken)] = { clientId, expires: now() + REFRESH_TTL_MS };
    persist();
    json(res, 200, { access_token: accessToken, token_type: 'Bearer', expires_in: ACCESS_TTL_S, refresh_token: refreshToken, scope: 'mcp' });
  };

  const tokenEndpoint = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const raw = await bodyOf(req);
    if (raw === undefined) return json(res, 413, { error: 'invalid_request' });
    const form = new URLSearchParams(raw);
    const bad = (error: string, description: string): void => json(res, 400, { error, error_description: description });
    prune();
    if (form.get('grant_type') === 'authorization_code') {
      const code = form.get('code') ?? '';
      const held = codes.get(code);
      codes.delete(code);
      if (held === undefined || held.expires < now()) return bad('invalid_grant', 'The code is unknown, used or expired.');
      if (held.request.clientId !== form.get('client_id')) return bad('invalid_grant', 'The code was issued to another client.');
      if (held.request.redirectUri !== form.get('redirect_uri')) return bad('invalid_grant', 'redirect_uri does not match.');
      if (s256(form.get('code_verifier') ?? '') !== held.request.challenge) return bad('invalid_grant', 'PKCE verification failed.');
      const { request } = held;
      if (approvalOf(request.clientId) === undefined) {
        approvals = [...approvals, { clientId: request.clientId, label: request.label, isSelfNamed: request.isSelfNamed, approvedAt: now() }];
        options.onChange?.();
      }
      return issue(res, request.clientId);
    }
    if (form.get('grant_type') === 'refresh_token') {
      const hash = s256(form.get('refresh_token') ?? '');
      const held = stored.refresh[hash];
      if (held === undefined) return bad('invalid_grant', 'Sign in to Onlook again.');
      const asked = form.get('client_id');
      if (held.expires < now() || approvalOf(held.clientId) === undefined || (asked !== null && asked !== held.clientId)) {
        delete stored.refresh[hash];
        persist();
        return bad('invalid_grant', 'Sign in to Onlook again.');
      }
      if (held.clientId === CLAUDE_CODE_CLIENT && held.isSpent !== true) stored.refresh[hash] = { clientId: held.clientId, expires: Math.min(held.expires, now() + REFRESH_REUSE_MS), isSpent: true };
      else delete stored.refresh[hash];
      return issue(res, held.clientId);
    }
    return bad('unsupported_grant_type', 'Only authorization_code and refresh_token are supported.');
  };

  const registerEndpoint = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const raw = await bodyOf(req);
    let meta: { redirect_uris?: unknown; client_name?: unknown } = {};
    try {
      meta = JSON.parse(raw ?? '') as typeof meta;
    } catch {
      return json(res, 400, { error: 'invalid_client_metadata' });
    }
    const uris = Array.isArray(meta.redirect_uris) ? meta.redirect_uris.filter((uri): uri is string => typeof uri === 'string') : [];
    if (uris.length === 0 || uris.length > 8 || !uris.every(isLoopback)) return json(res, 400, { error: 'invalid_redirect_uri', error_description: 'Onlook accepts only loopback redirect addresses.' });
    const clientId = `local-${newToken().slice(0, 16)}`;
    const named = typeof meta.client_name === 'string' ? showableName(meta.client_name) : '';
    const label = named === '' ? 'App' : named;
    const inUse = new Set([...[...pending.values()].map((held) => held.clientId), ...[...codes.values()].map((held) => held.request.clientId)]);
    const spare = Object.entries(stored.registered).filter(([id]) => approvalOf(id) === undefined && !inUse.has(id)).sort((a, b) => a[1].at - b[1].at);
    while (Object.keys(stored.registered).length >= MAX_REGISTERED && spare.length > 0) delete stored.registered[spare.shift()![0]];
    if (Object.keys(stored.registered).length >= MAX_REGISTERED) return json(res, 400, { error: 'invalid_client_metadata', error_description: 'Too many apps are waiting to sign in to Onlook.' });
    stored.registered[clientId] = { label, redirectUris: uris, at: now() };
    persist();
    json(res, 201, { client_id: clientId, client_id_issued_at: Math.floor(now() / 1000), client_name: label, redirect_uris: uris, grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none' });
  };

  const deliver = (location: string, address?: string): Promise<boolean> =>
    callback(location, address).then(
      (status) => status >= 200 && status < 400,
      () => false,
    );

  /** The code goes to the app's own socket, never into a response: whoever asked for the sign-in can't collect it. */
  const deliverTo = async (request: AuthorizeRequest, listener: Listener): Promise<boolean> => {
    const current = await findListener(portOf(request.redirectUri));
    if (current === undefined || current.pid !== listener.pid) return false;
    return deliver(approve(request), current.address);
  };

  const authorize = async (url: URL, base: string, res: ServerResponse): Promise<void> => {
    prune();
    const parsed = parseAuthorize(url, base);
    if (!parsed.ok) {
      logger.warn('mcp sign-in refused', { reason: parsed.reason });
      return page(res, 400, 'refused', '');
    }
    const { request } = parsed;
    const key = keyOf(request.clientId);
    const refuseCheaply = (): boolean => {
      if (isRecentlyDenied(request.clientId)) {
        res.writeHead(302, { location: deny(request), 'cache-control': 'no-store' }).end();
        return true;
      }
      if (asking.has(key)) {
        page(res, 409, 'asking', request.label);
        return true;
      }
      if (asking.size >= MAX_WAITING) {
        page(res, 429, 'busy', request.label);
        return true;
      }
      return false;
    };
    if (!isConnecting(request.clientId) && refuseCheaply()) return;
    const listener = await findListener(portOf(request.redirectUri));
    if (listener === undefined) {
      logger.warn('mcp sign-in refused', { reason: 'listener' });
      return page(res, 403, 'refused', '');
    }
    if (isItself(request, listener) && takeConnect(request.clientId)) {
      const isDone = await deliverTo(request, listener);
      options.onAnswer?.({ clientId: request.clientId, outcome: 'approved', via: 'connect' });
      return page(res, isDone ? 200 : 502, isDone ? 'connected' : 'failed', request.label);
    }
    if (refuseCheaply()) return;
    asking.add(key);
    const id = newToken();
    const held = { clientId: request.clientId, label: request.label, expires: now() + decideTimeoutMs + CODE_TTL_MS, answer: Promise.resolve<Answered>({ kind: 'ended' }) };
    held.answer = decide(request, listener).then(async (outcome): Promise<Answered> => {
      asking.delete(key);
      held.expires = now() + CODE_TTL_MS;
      if (outcome === 'cancelled') return { kind: 'ended' };
      if (outcome !== 'approved') return { kind: 'denied', location: deny(request) };
      return (await deliverTo(request, listener)) ? { kind: 'connected' } : { kind: 'ended' };
    });
    pending.set(id, held);
    page(res, 200, 'waiting', request.label, `/authorize/wait?id=${id}`);
  };

  const wait = async (url: URL, res: ServerResponse): Promise<void> => {
    prune();
    const id = url.searchParams.get('id') ?? '';
    const held = pending.get(id);
    pending.delete(id);
    if (held === undefined) return page(res, 400, 'ended', '');
    const answered = await held.answer;
    if (answered.kind === 'denied') {
      res.writeHead(302, { location: answered.location, 'cache-control': 'no-store' }).end();
      return;
    }
    if (answered.kind === 'connected' && held.expires >= now()) return page(res, 200, 'connected', held.label);
    page(res, 400, 'ended', '');
  };

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<boolean> => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const path = url.pathname;
    if (!AUTH_PATHS.has(path)) return false;
    const base = baseOf(req);
    if (req.method === 'GET' && path.startsWith('/.well-known/oauth-protected-resource')) {
      json(res, 200, { resource: `${base}/mcp`, resource_name: 'Onlook', authorization_servers: [base], bearer_methods_supported: ['header'], scopes_supported: ['mcp'] });
      return true;
    }
    if (req.method === 'GET' && (path === '/.well-known/oauth-authorization-server' || path === '/.well-known/openid-configuration')) {
      json(res, 200, {
        issuer: base,
        authorization_endpoint: `${base}/authorize`,
        token_endpoint: `${base}/token`,
        registration_endpoint: `${base}/register`,
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none'],
        scopes_supported: ['mcp'],
        client_id_metadata_document_supported: true,
        authorization_response_iss_parameter_supported: true,
      });
      return true;
    }
    if (req.method === 'POST' && path === '/register') {
      await registerEndpoint(req, res);
      return true;
    }
    if (req.method === 'POST' && path === '/token') {
      await tokenEndpoint(req, res);
      return true;
    }
    if (req.method === 'GET' && (path === '/authorize' || path === '/authorize/wait') && !isOpenedDirectly(req, path)) {
      logger.warn('mcp sign-in refused', { reason: 'fetch-site' });
      page(res, 403, 'refused', '');
      return true;
    }
    if (req.method === 'GET' && path === '/authorize') {
      await authorize(url, base, res);
      return true;
    }
    if (req.method === 'GET' && path === '/authorize/wait') {
      await wait(url, res);
      return true;
    }
    res.writeHead(405).end();
    return true;
  };

  const approvalFor = (authorization: string | undefined): Approval | undefined => {
    if (authorization?.startsWith('Bearer ') !== true) return undefined;
    const held = stored.access[s256(authorization.slice('Bearer '.length))];
    if (held === undefined || held.expires < now()) return undefined;
    return approvalOf(held.clientId);
  };

  const challenge = (req: IncomingMessage, res: ServerResponse, invalid: boolean): void => {
    const metadata = `resource_metadata="${baseOf(req)}/.well-known/oauth-protected-resource/mcp"`;
    const value = invalid ? `Bearer error="invalid_token", error_description="Sign in to Onlook again", ${metadata}` : `Bearer ${metadata}`;
    json(res, 401, { error: invalid ? 'invalid_token' : 'unauthorized' }, { 'WWW-Authenticate': value });
  };

  const revoke = (clientId: string): boolean => {
    const had = approvalOf(clientId) !== undefined;
    approvals = approvals.filter((approval) => approval.clientId !== clientId);
    for (const tokens of [stored.access, stored.refresh]) for (const [hash, held] of Object.entries(tokens)) if (held.clientId === clientId) delete tokens[hash];
    for (const [code, held] of codes) if (held.request.clientId === clientId) codes.delete(code);
    for (const [id, held] of pending) if (keyOf(held.clientId) === keyOf(clientId)) pending.delete(id);
    const dialog = dialogs.get(keyOf(clientId));
    if (dialog !== undefined) {
      dialog.isCancelled = true;
      dialog.controller.abort();
    }
    connectUntil.delete(keyOf(clientId));
    persist();
    if (had) options.onChange?.();
    return had;
  };

  const completeDirect = async (authorizeUrl: string, serverOrigin: string, type?: (answer: string) => void): Promise<DirectResult> => {
    let url: URL;
    try {
      url = new URL(authorizeUrl);
    } catch {
      return { ok: false, reason: 'not-a-url' };
    }
    if (url.origin !== serverOrigin || url.pathname !== '/authorize') return { ok: false, reason: 'not-this-server' };
    const parsed = parseAuthorize(url, url.origin);
    if (!parsed.ok) return { ok: false, reason: parsed.reason };
    const location = approve(parsed.request);
    options.onAnswer?.({ clientId: parsed.request.clientId, outcome: 'approved', via: 'connect' });
    if (await deliver(location)) return { ok: true, delivered: 'callback' };
    if (type === undefined) return { ok: false, reason: 'callback' };
    try {
      type(location);
    } catch {
      return { ok: false, reason: 'terminal' };
    }
    return { ok: true, delivered: 'terminal' };
  };

  return {
    handle,
    approvalFor,
    challenge,
    approvals: () => approvals.map((approval) => ({ ...approval })),
    revoke,
    expectConnect: (clientId) => connectUntil.set(keyOf(clientId), now() + CONNECT_WINDOW_MS),
    completeDirect,
  };
}
