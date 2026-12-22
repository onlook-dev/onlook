import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import { request as httpRequest, type ClientRequest, type IncomingMessage, type RequestOptions, type ServerResponse } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIP, type LookupFunction } from 'node:net';
import { htmlLang, t, type StringKey } from '@studio/i18n';
import { writeAtomicFile } from '../fs-atomic.js';
import { log } from '../log/index.js';
import { kindOf, telemetryKind } from './clients.js';
import { isListener, ownListener, type Listener, type NoListener } from './listener.js';
import { signInPageHtml, type SignInPage } from './sign-in-page.js';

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
const METADATA_TIMEOUT_MS = 5_000;
const METADATA_MAX_BYTES = 64 * 1024;
const METADATA_KEEP_MS = 10 * 60_000;
const METADATA_MISS_KEEP_MS = 30_000;
const MAX_DESCRIBED = 32;
const MAX_METADATA_REDIRECTS = 32;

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

export interface AskRequest {
  label: string;
  isSelfNamed: boolean;
  process: string;
  isWsl: boolean;
}

export function alertMessage(request: AskRequest): string {
  const key = request.isWsl ? 'onboarding.agentApps.approve.messageWsl' : request.isSelfNamed ? 'onboarding.agentApps.approve.messageSelfNamed' : 'onboarding.agentApps.approve.message';
  return t(key, { app: request.label, process: request.process });
}

export interface LocalAuthOptions {
  store: string;
  ask: (request: AskRequest, signal: AbortSignal) => Promise<boolean>;
  /** The link that brings Onlook to the front, where this build registers one. */
  openOnlookUrl?: string;
  now?: () => number;
  /** Calls the app's callback; `address` is the socket the app was found listening on. */
  callback?: (url: string, address?: string) => Promise<number>;
  /** This user's process listening on a loopback port, or why none was found. */
  findListener?: (port: number, options?: { withWsl: boolean }) => Promise<Listener | NoListener>;
  /** Reads a client's metadata document from its https address; undefined when it can't be read. */
  fetchMetadata?: (url: string) => Promise<unknown>;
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
type Resolve = (hostname: string, callback: (error: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void) => void;

/** What reading a metadata document goes through: the name lookup and the https request. */
export interface MetadataNetwork {
  resolve: Resolve;
  request: (url: URL, options: RequestOptions, onReply: (reply: IncomingMessage) => void) => ClientRequest;
}

const SYSTEM_NETWORK: MetadataNetwork = {
  resolve: (hostname, callback) => dnsLookup(hostname, { all: true, verbatim: true }, callback),
  request: (url, options, onReply) => httpsRequest(url, options, onReply),
};

/** 198.18.0.0/15 counts as public: a proxy in fake-IP mode, such as Clash or Surge, answers every public name from it (ONL-3636). */
const NOT_PUBLIC = new BlockList();
for (const [prefix, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3]] as const) NOT_PUBLIC.addSubnet(prefix, bits, 'ipv4');
for (const [prefix, bits] of [['::', 96], ['64:ff9b::', 96], ['64:ff9b:1::', 48], ['100::', 64], ['2001::', 32], ['2001:db8::', 32], ['2002::', 16], ['fc00::', 7], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8]] as const) NOT_PUBLIC.addSubnet(prefix, bits, 'ipv6');

export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 0) return false;
  if (family === 6 && /^::ffff:/i.test(address)) {
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address)?.[1];
    return mapped !== undefined && isPublicAddress(mapped);
  }
  return !NOT_PUBLIC.check(address, family === 4 ? 'ipv4' : 'ipv6');
}

/** The connection's own lookup, so the address checked is the address connected to. */
function publicOnly(resolve: Resolve): LookupFunction {
  return (hostname, options, callback) => {
    resolve(hostname, (error, addresses) => {
      if (error !== null) return callback(error, '');
      const first = addresses[0];
      if (first === undefined || !addresses.every((found) => isPublicAddress(found.address))) {
        return callback(Object.assign(new Error(`${hostname} is not a public address`), { code: 'ENOTPUBLIC' }), '');
      }
      if (options.all === true) return callback(null, addresses);
      callback(null, first.address, first.family);
    });
  };
}

/** An app's metadata document: one https GET to a public address, no redirects followed, no larger than a client's metadata needs. */
export function fetchMetadataDocument(url: string, network: MetadataNetwork = SYSTEM_NETWORK, timeoutMs = METADATA_TIMEOUT_MS): Promise<unknown> {
  return new Promise((resolve) => {
    let isDone = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let req: ClientRequest | undefined;
    const finish = (value: unknown): void => {
      if (isDone) return;
      isDone = true;
      clearTimeout(timer);
      req?.destroy();
      resolve(value);
    };
    try {
      req = network.request(new URL(url), { method: 'GET', headers: { accept: 'application/json' }, lookup: publicOnly(network.resolve) }, (reply) => {
        const status = reply.statusCode ?? 0;
        if (status < 200 || status >= 300 || Number(reply.headers['content-length']) > METADATA_MAX_BYTES) {
          reply.resume();
          return finish(undefined);
        }
        const chunks: Buffer[] = [];
        let size = 0;
        reply.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > METADATA_MAX_BYTES) return finish(undefined);
          chunks.push(chunk);
        });
        reply.on('end', () => {
          try {
            finish(JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown);
          } catch {
            finish(undefined);
          }
        });
        reply.on('error', () => finish(undefined));
      });
    } catch {
      return finish(undefined);
    }
    timer = setTimeout(() => finish(undefined), timeoutMs);
    req.on('error', () => finish(undefined));
    req.end();
  });
}

const SPECIAL_USE = new Set(['localhost', 'local', 'internal', 'arpa', 'test', 'invalid', 'example', 'lan', 'home', 'corp']);

/** A client id that is a metadata document's address: https on a public name, on its default port, with a path, and nothing that hides where it points. */
export function isMetadataAddress(clientId: string): boolean {
  let url: URL;
  try {
    url = new URL(clientId);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:' || url.port !== '' || url.username !== '' || url.password !== '' || url.hash !== '' || url.pathname === '/' || url.href !== clientId) return false;
  const labels = url.hostname.split('.');
  const top = labels.at(-1) ?? '';
  return labels.length >= 2 && labels.every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) && /^(?:[a-z]{2,63}|xn--[a-z0-9-]+)$/.test(top) && !SPECIAL_USE.has(top);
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


type PageKind = 'waiting' | 'connected' | 'ended' | 'refused' | 'busy' | 'asking' | 'failed';

interface Described {
  label: string;
  redirectUris: string[];
}

/** What a metadata document says of its app, when it describes the address it was read from and a sign-in Onlook can give. */
function describedBy(clientId: string, document: unknown): Described | undefined {
  if (!isRecord(document) || document['client_id'] !== clientId) return undefined;
  const method = document['token_endpoint_auth_method'];
  if (method !== undefined && method !== 'none') return undefined;
  const uris = document['redirect_uris'];
  if (!Array.isArray(uris) || uris.length === 0 || uris.length > MAX_METADATA_REDIRECTS) return undefined;
  const loopback = uris.filter((uri): uri is string => typeof uri === 'string' && isLoopback(uri));
  if (loopback.length === 0) return undefined;
  const named = typeof document['client_name'] === 'string' ? showableName(document['client_name']) : '';
  return { label: named === '' ? new URL(clientId).hostname : named, redirectUris: loopback };
}

const PAGE: Record<PageKind, { title: StringKey; text: StringKey }> = {
  waiting: { title: 'onboarding.agentApps.signInPage.waiting.title', text: 'onboarding.agentApps.signInPage.waiting.text' },
  connected: { title: 'onboarding.agentApps.signInPage.connected.title', text: 'onboarding.agentApps.signInPage.connected.text' },
  ended: { title: 'onboarding.agentApps.signInPage.ended.title', text: 'onboarding.agentApps.signInPage.ended.text' },
  refused: { title: 'onboarding.agentApps.signInPage.refused.title', text: 'onboarding.agentApps.signInPage.refused.text' },
  busy: { title: 'onboarding.agentApps.signInPage.busy.title', text: 'onboarding.agentApps.signInPage.busy.text' },
  asking: { title: 'onboarding.agentApps.signInPage.asking.title', text: 'onboarding.agentApps.signInPage.asking.text' },
  failed: { title: 'onboarding.agentApps.signInPage.failed.title', text: 'onboarding.agentApps.signInPage.failed.text' },
};

interface Waiting {
  asked: AskRequest;
  userAgent: string | undefined;
  openOnlookUrl: string | undefined;
}

function page(res: ServerResponse, status: number, kind: PageKind, app: string, next?: string, waiting?: Waiting): void {
  res
    .writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'" })
    .end(signInPageHtml({
      lang: htmlLang(),
      title: t(PAGE[kind].title, { app }),
      text: t(PAGE[kind].text, { app }),
      ...(next === undefined ? {} : { refreshTo: next }),
      ...(waiting === undefined ? {} : waitingParts(waiting)),
    }));
}

function waitingParts({ asked, userAgent, openOnlookUrl }: Waiting): Pick<SignInPage, 'picture' | 'switchTo'> {
  const message = alertMessage(asked);
  return {
    picture: {
      platform: /\bWindows\b/.test(userAgent ?? '') ? 'windows' : 'mac',
      appName: t('app.name'),
      message,
      allow: t('onboarding.agentApps.approve.approve'),
      deny: t('onboarding.agentApps.approve.deny'),
      label: t('onboarding.agentApps.signInPage.waiting.picture', { message }),
    },
    ...(openOnlookUrl === undefined ? {} : { switchTo: { label: t('onboarding.agentApps.signInPage.waiting.switch'), href: openOnlookUrl } }),
  };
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

/** The kind of app asking, for the log: an enumerated id, never the name an app gave itself. */
const clientKindOf = (clientId: string, label: string | undefined): string => appOfClient(clientId) ?? telemetryKind(kindOf(label));

const portOf = (redirectUri: string): number => Number(new URL(redirectUri).port);

/** The process waiting for the answer looks like the app the request names; a name an app gave itself, or a Linux program in WSL, never does. */
function isItself(request: Pick<AuthorizeRequest, 'label' | 'isSelfNamed'>, listener: Listener): boolean {
  const known = KNOWN_PROCESSES[request.label];
  return !request.isSelfNamed && !listener.isWsl && known !== undefined && known.includes(listener.name.toLowerCase());
}

function askedAbout(request: Pick<AuthorizeRequest, 'label' | 'isSelfNamed'>, listener: Listener): AskRequest {
  return { label: request.label, isSelfNamed: request.isSelfNamed || !isItself(request, listener), process: listener.name, isWsl: listener.isWsl };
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
  const fetchMetadata = options.fetchMetadata ?? fetchMetadataDocument;
  const described = new Map<string, { value: Promise<Described | undefined>; expires: number }>();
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

  /** One read per document at a time, kept a while, so a sign-in and its retries don't fetch it again. */
  const describe = (clientId: string): Promise<Described | undefined> => {
    const at = now();
    for (const [id, held] of described) if (held.expires <= at) described.delete(id);
    const held = described.get(clientId);
    if (held !== undefined) return held.value;
    if (described.size >= MAX_DESCRIBED) return Promise.resolve(undefined);
    const entry = { value: Promise.resolve<Described | undefined>(undefined), expires: at + METADATA_KEEP_MS };
    entry.value = fetchMetadata(clientId).then(
      (document) => {
        const found = describedBy(clientId, document);
        if (found === undefined) entry.expires = now() + METADATA_MISS_KEEP_MS;
        return found;
      },
      () => {
        entry.expires = now() + METADATA_MISS_KEEP_MS;
        return undefined;
      },
    );
    described.set(clientId, entry);
    return entry.value;
  };

  type Client = { label: string; isSelfNamed: boolean; redirectUris?: string[] };

  /** Onlook names the apps it knows; any other app is its registration's or its metadata document's own claim, read only when `mayRead`. */
  const clientOf = async (clientId: string, issuer: string, mayRead: boolean): Promise<Client | undefined> => {
    const known = KNOWN_CLIENTS[clientId];
    if (known !== undefined) return { label: known, isSelfNamed: false };
    if (clientId === codexServerClient(`${issuer}/mcp`)) return { label: 'Codex', isSelfNamed: false };
    if (CODEX_SERVER_CLIENT.test(clientId)) return undefined;
    const reg = stored.registered[clientId];
    if (reg !== undefined) return { label: reg.label, isSelfNamed: true, redirectUris: reg.redirectUris };
    if (!mayRead || !isMetadataAddress(clientId)) return undefined;
    const found = await describe(clientId);
    return found === undefined ? undefined : { label: found.label, isSelfNamed: true, redirectUris: found.redirectUris };
  };

  const baseOf = (req: IncomingMessage): string => `http://${req.headers.host ?? '127.0.0.1'}`;

  type Problem = { reason: string; error: string; description: string };

  const problemWith = (q: URLSearchParams, issuer: string): Problem | undefined => {
    if (q.get('response_type') !== 'code') return { reason: 'response_type', error: 'unsupported_response_type', description: 'Onlook answers response_type=code only.' };
    if (q.get('code_challenge_method') !== 'S256' || (q.get('code_challenge') ?? '') === '') return { reason: 'pkce', error: 'invalid_request', description: 'Onlook needs PKCE with S256.' };
    const resource = q.get('resource');
    if (resource !== null && resource !== `${issuer}/mcp` && resource !== `${issuer}/mcp/`) return { reason: 'resource', error: 'invalid_target', description: `The resource is ${issuer}/mcp.` };
    return undefined;
  };

  type Refusal = { ok: false; reason: string; client?: string; redirect?: 'not-loopback' | 'unregistered'; errorTo?: Pick<AuthorizeRequest, 'label' | 'redirectUri'>; errorAt?: string };

  /** A metadata document is read only for a request Onlook could answer; an OAuth error (`errorAt`) goes back only to an app Onlook knows. */
  const parseAuthorize = async (url: URL, issuer: string): Promise<{ ok: true; request: AuthorizeRequest } | Refusal> => {
    const q = url.searchParams;
    const clientId = q.get('client_id') ?? '';
    const redirectUri = q.get('redirect_uri') ?? '';
    if (!isLoopback(redirectUri)) return { ok: false, reason: 'redirect', redirect: 'not-loopback', client: clientKindOf(clientId, undefined) };
    const problem = problemWith(q, issuer);
    const client = await clientOf(clientId, issuer, problem === undefined);
    if (client === undefined) return { ok: false, reason: problem?.reason ?? 'unknown-client' };
    const redirectOk = client.redirectUris === undefined || client.redirectUris.some((uri) => sameLoopbackTarget(uri, redirectUri));
    if (!redirectOk) return { ok: false, reason: 'redirect', redirect: 'unregistered', client: clientKindOf(clientId, client.label) };
    const state = q.get('state') ?? undefined;
    if (problem !== undefined) {
      if (client.isSelfNamed) return { ok: false, reason: problem.reason };
      return { ok: false, reason: problem.reason, errorTo: { label: client.label, redirectUri }, errorAt: withParams(redirectUri, { error: problem.error, error_description: problem.description, state, iss: issuer }) };
    }
    return { ok: true, request: { clientId, label: client.label, isSelfNamed: client.isSelfNamed, redirectUri, state, challenge: q.get('code_challenge') ?? '', issuer } };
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
      .ask(askedAbout(request, listener), dialog.controller.signal)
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
    if (!isListener(current) || current.pid !== listener.pid || current.isWsl !== listener.isWsl || current.distro !== listener.distro || current.name !== listener.name || current.executable !== listener.executable) return false;
    return deliver(approve(request), current.address);
  };

  const authorize = async (url: URL, base: string, res: ServerResponse, userAgent: string | undefined): Promise<void> => {
    prune();
    const parsed = await parseAuthorize(url, base);
    if (!parsed.ok) {
      logger.warn('mcp sign-in refused', { reason: parsed.reason, ...(parsed.client === undefined ? {} : { client: parsed.client }), ...(parsed.redirect === undefined ? {} : { redirect: parsed.redirect }) });
      if (parsed.errorAt !== undefined && parsed.errorTo !== undefined) {
        const listener = await findListener(portOf(parsed.errorTo.redirectUri), { withWsl: false });
        if (isListener(listener) && isItself({ label: parsed.errorTo.label, isSelfNamed: false }, listener)) {
          res.writeHead(302, { location: parsed.errorAt, 'cache-control': 'no-store' }).end();
          return;
        }
      }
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
    if (!isListener(listener)) {
      logger.warn('mcp sign-in refused', { reason: 'listener', listener: listener.refused, client: clientKindOf(request.clientId, request.label) });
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
    page(res, 200, 'waiting', request.label, `/authorize/wait?id=${id}`, { asked: askedAbout(request, listener), userAgent, openOnlookUrl: options.openOnlookUrl });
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
      await authorize(url, base, res, req.headers['user-agent']);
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
    const parsed = await parseAuthorize(url, url.origin);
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
