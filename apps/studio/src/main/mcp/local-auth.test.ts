import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { createServer, type ClientRequest, type IncomingMessage, type Server } from 'node:http';
import { isIP } from 'node:net';
import { Readable } from 'node:stream';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { Listener } from './listener.js';
import { alertMessage, CLAUDE_CODE_CLIENT, CODEX_CLIENT, codexServerClient, createLocalAuth, fetchMetadataDocument, isMetadataAddress, isPublicAddress, type AskRequest, type LocalAuth, type LocalAuthOptions, type MetadataNetwork, type SignInAnswer } from './local-auth.js';
import { startMcpServer, type RunningMcpServer } from './server.js';

const running: RunningMcpServer[] = [];
const roots: string[] = [];

afterEach(async () => {
  await Promise.all(running.splice(0).map((server) => server.close()));
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const CALLBACK = 'http://127.0.0.1:9/callback';
const VERIFIER = 'v'.repeat(64);
const CHALLENGE = createHash('sha256').update(VERIFIER).digest('base64url');

function build(): McpServer {
  const server = new McpServer({ name: 'test', version: '0' });
  server.registerTool('ping', { description: 'Answers pong.' }, () => Promise.resolve({ content: [{ type: 'text' as const, text: 'pong' }] }));
  return server;
}

interface Rig {
  base: string;
  store: string;
  auth: LocalAuth;
  asked: string[];
  /** What each dialog was asked to show. */
  requests: AskRequest[];
  answers: SignInAnswer[];
  called: string[];
  /** The socket each callback was delivered to. */
  addresses: (string | undefined)[];
  clock: { now: number };
  lookups: number[];
  /** Whether each lookup could answer with a WSL program. */
  withWsl: boolean[];
  /** Metadata documents read, by address. */
  read: string[];
}

const rigs = new Map<string, Rig>();

/** The app's own process, listening on its callback port. */
const APP: Listener = { pid: 4242, name: 'claude', executable: '/srv/agent/.local/share/claude/versions/2.1.337', address: '127.0.0.1', isWsl: false, distro: '' };
const CODEX_APP: Listener = { pid: 4343, name: 'codex', executable: '/opt/homebrew/bin/codex', address: '127.0.0.1', isWsl: false, distro: '' };

async function rig(options: { answer?: (signal: AbortSignal) => Promise<boolean>; root?: string; clock?: { now: number }; decideTimeoutMs?: number; callback?: (url: string) => Promise<number>; listener?: (port: number) => Listener | undefined; documents?: Record<string, unknown>; openOnlookUrl?: string } = {}): Promise<Rig> {
  const root = options.root ?? mkdtempSync(join(tmpdir(), 'local-auth-'));
  if (options.root === undefined) roots.push(root);
  const store = join(root, 'mcp-sign-ins.json');
  const clock = options.clock ?? { now: 1_000_000 };
  const asked: string[] = [];
  const requests: AskRequest[] = [];
  const answers: SignInAnswer[] = [];
  const called: string[] = [];
  const addresses: (string | undefined)[] = [];
  const lookups: number[] = [];
  const withWsl: boolean[] = [];
  const read: string[] = [];
  const authOptions: LocalAuthOptions = {
    store,
    now: () => clock.now,
    ask: (request, signal) => {
      requests.push(request);
      asked.push(`${request.label}${request.isSelfNamed ? ' (self-named)' : ''}${request.isWsl ? ' (wsl)' : ''}${request.process === APP.name || request.process === CODEX_APP.name ? '' : ` [${request.process}]`}`);
      return options.answer?.(signal) ?? Promise.resolve(true);
    },
    findListener: (port, lookup) => {
      lookups.push(port);
      withWsl.push(lookup?.withWsl ?? true);
      return Promise.resolve(options.listener === undefined ? APP : (options.listener(port) ?? { refused: 'no-row' }));
    },
    callback: (url, address) => {
      called.push(url);
      addresses.push(address);
      return options.callback?.(url) ?? Promise.resolve(200);
    },
    onAnswer: (answer) => answers.push(answer),
    fetchMetadata: (url) => {
      read.push(url);
      return Promise.resolve(options.documents?.[url]);
    },
    ...(options.decideTimeoutMs === undefined ? {} : { decideTimeoutMs: options.decideTimeoutMs }),
    ...(options.openOnlookUrl === undefined ? {} : { openOnlookUrl: options.openOnlookUrl }),
  };
  const auth = createLocalAuth(authOptions);
  const server = await startMcpServer({ port: 0, connectionFile: join(root, 'mcp.json'), build, localAuth: auth });
  if (server.phase !== 'listening') throw new Error('the server did not listen');
  running.push(server);
  const made = { base: `http://127.0.0.1:${String(server.port)}`, store, auth, asked, requests, answers, called, addresses, clock, lookups, withWsl, read };
  rigs.set(made.base, made);
  return made;
}

function authorizeUrl(base: string, clientId = CLAUDE_CODE_CLIENT, state = 's1', redirect = CALLBACK): string {
  const q = new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: redirect, code_challenge: CHALLENGE, code_challenge_method: 'S256', state, resource: `${base}/mcp` });
  return `${base}/authorize?${q.toString()}`;
}

/** The waiting page's own address for the answer. */
async function waitPath(base: string, url: string): Promise<string> {
  const waiting = await fetch(url, { redirect: 'manual', headers: { 'sec-fetch-site': 'none' } });
  const html = await waiting.text();
  const next = /url=([^"]+)"/.exec(html)?.[1];
  if (next === undefined) throw new Error(`no answer page: ${String(waiting.status)} ${html}`);
  return `${base}${next.replaceAll('&amp;', '&')}`;
}

const answerAt = (url: string): Promise<Response> => fetch(url, { redirect: 'manual', headers: { 'sec-fetch-site': 'same-origin' } });

/** The browser's walk: the waiting page, then its refresh to the answer; an Allow's answer is what reached the app's callback. */
async function browse(base: string, clientId = CLAUDE_CODE_CLIENT): Promise<URL> {
  const answered = await answerAt(await waitPath(base, authorizeUrl(base, clientId)));
  const location = answered.headers.get('location');
  return new URL(location ?? rigs.get(base)!.called.at(-1) ?? '');
}

const codeFor = async (r: Rig, code: string, redirect = CALLBACK, clientId = CLAUDE_CODE_CLIENT) => token(r.base, { grant_type: 'authorization_code', code, client_id: clientId, redirect_uri: redirect, code_verifier: VERIFIER });

async function token(base: string, form: Record<string, string>): Promise<{ status: number; body: Record<string, string> }> {
  const reply = await fetch(`${base}/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(form).toString() });
  return { status: reply.status, body: (await reply.json()) as Record<string, string> };
}

async function signIn(r: Rig, clientId = CLAUDE_CODE_CLIENT): Promise<Record<string, string>> {
  const code = (await browse(r.base, clientId)).searchParams.get('code') ?? '';
  const { body } = await token(r.base, { grant_type: 'authorization_code', code, client_id: clientId, redirect_uri: CALLBACK, code_verifier: VERIFIER });
  return body;
}

const initialize = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } } };

function callMcp(base: string, accessToken?: string): Promise<Response> {
  return fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(accessToken === undefined ? {} : { authorization: `Bearer ${accessToken}` }) },
    body: JSON.stringify(initialize),
  });
}

describe('an app that comes without the token', () => {
  test('is told where to sign in', async () => {
    const r = await rig();
    const reply = await callMcp(r.base);
    expect(reply.status).toBe(401);
    expect(reply.headers.get('www-authenticate')).toBe(`Bearer resource_metadata="${r.base}/.well-known/oauth-protected-resource/mcp"`);
    const metadata = (await (await fetch(`${r.base}/.well-known/oauth-protected-resource/mcp`)).json()) as { authorization_servers: string[] };
    expect(metadata.authorization_servers).toEqual([r.base]);
  });

  test('signs in once the person approves, and its token opens /mcp', async () => {
    const r = await rig();
    const tokens = await signIn(r);
    expect(r.asked).toEqual(['Claude Code']);
    expect(r.answers).toEqual([{ clientId: CLAUDE_CODE_CLIENT, outcome: 'approved', via: 'dialog' }]);
    expect((await callMcp(r.base, tokens['access_token'])).status).toBe(200);
    expect(r.auth.approvals().map((approval) => approval.label)).toEqual(['Claude Code']);
  });

  test('the token address from mcp.json keeps working', async () => {
    const r = await rig();
    const { token: stored } = JSON.parse(readFileSync(join(r.store, '..', 'mcp.json'), 'utf8')) as { token: string };
    const reply = await fetch(`${r.base}/mcp/${stored}`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify(initialize) });
    expect(reply.status).toBe(200);
  });

  test('a web page cannot post to the sign-in, and another host name is not answered', async () => {
    const r = await rig();
    const posted = await fetch(`${r.base}/token`, { method: 'POST', headers: { origin: 'https://example.com', 'content-type': 'application/x-www-form-urlencoded' }, body: 'grant_type=refresh_token' });
    expect(posted.status).toBe(403);
    const rebound = await fetch(authorizeUrl(r.base), { headers: { host: 'attacker.example:80' }, redirect: 'manual' });
    expect(rebound.status).toBe(404);
    expect(r.asked).toEqual([]);
  });

  test('a token Onlook never issued is told to sign in again', async () => {
    const r = await rig();
    const reply = await callMcp(r.base, 'x'.repeat(43));
    expect(reply.status).toBe(401);
    expect(reply.headers.get('www-authenticate')).toContain('error="invalid_token"');
  });
});

describe('what Onlook keeps', () => {
  test('an approval and its tokens survive a restart, stored only as hashes in a file only the person can read', async () => {
    const root = mkdtempSync(join(tmpdir(), 'local-auth-'));
    roots.push(root);
    const first = await rig({ root });
    const tokens = await signIn(first);
    const text = readFileSync(first.store, 'utf8');
    expect(text).not.toContain(tokens['access_token']!);
    expect(text).not.toContain(tokens['refresh_token']!);
    expect(statSync(first.store).mode & 0o777).toBe(0o600);
    await Promise.all(running.splice(0).map((server) => server.close()));
    const second = await rig({ root });
    expect((await callMcp(second.base, tokens['access_token'])).status).toBe(200);
    const refreshed = await token(second.base, { grant_type: 'refresh_token', refresh_token: tokens['refresh_token']!, client_id: CLAUDE_CODE_CLIENT });
    expect(refreshed.status).toBe(200);
    expect(second.asked).toEqual([]);
  });

  test('Claude Code’s used refresh token works once more within ten seconds, for a second copy sharing it, and survives a restart', async () => {
    const root = mkdtempSync(join(tmpdir(), 'local-auth-'));
    roots.push(root);
    const r = await rig({ root });
    const used = (await signIn(r))['refresh_token']!;
    const first = await token(r.base, { grant_type: 'refresh_token', refresh_token: used });
    expect(first.status).toBe(200);
    r.clock.now += 9_000;
    await Promise.all(running.splice(0).map((server) => server.close()));
    const again = await rig({ root, clock: r.clock });
    const second = await token(again.base, { grant_type: 'refresh_token', refresh_token: used });
    expect(second.status).toBe(200);
    expect((await callMcp(again.base, second.body['access_token'])).status).toBe(200);
    expect((await token(again.base, { grant_type: 'refresh_token', refresh_token: used })).body['error']).toBe('invalid_grant');
    expect((await token(again.base, { grant_type: 'refresh_token', refresh_token: first.body['refresh_token']! })).status).toBe(200);
    expect((await token(again.base, { grant_type: 'refresh_token', refresh_token: second.body['refresh_token']! })).status).toBe(200);
  });

  test('Claude Code’s used refresh token stops after ten seconds', async () => {
    const r = await rig();
    const used = (await signIn(r))['refresh_token']!;
    expect((await token(r.base, { grant_type: 'refresh_token', refresh_token: used })).status).toBe(200);
    r.clock.now += 11_000;
    expect((await token(r.base, { grant_type: 'refresh_token', refresh_token: used })).body['error']).toBe('invalid_grant');
  });

  test('Claude Code’s used refresh token stops at once when the app is removed', async () => {
    const r = await rig();
    const used = (await signIn(r))['refresh_token']!;
    expect((await token(r.base, { grant_type: 'refresh_token', refresh_token: used })).status).toBe(200);
    r.auth.revoke(CLAUDE_CODE_CLIENT);
    expect((await token(r.base, { grant_type: 'refresh_token', refresh_token: used })).body['error']).toBe('invalid_grant');
  });

  test('any other app’s refresh token works once', async () => {
    const r = await rig({ listener: () => CODEX_APP });
    const used = (await signIn(r, CODEX_CLIENT))['refresh_token']!;
    expect((await token(r.base, { grant_type: 'refresh_token', refresh_token: used })).status).toBe(200);
    expect((await token(r.base, { grant_type: 'refresh_token', refresh_token: used })).body['error']).toBe('invalid_grant');
  });

  test('a file that does not parse starts empty', async () => {
    const root = mkdtempSync(join(tmpdir(), 'local-auth-'));
    roots.push(root);
    await Bun.write(join(root, 'mcp-sign-ins.json'), '{ "approvals": ');
    const r = await rig({ root });
    expect(r.auth.approvals()).toEqual([]);
  });
});

describe('removing an app’s access', () => {
  test('stops its token and its refresh at once, and stays removed after a restart', async () => {
    const root = mkdtempSync(join(tmpdir(), 'local-auth-'));
    roots.push(root);
    const r = await rig({ root });
    const tokens = await signIn(r);
    expect(r.auth.revoke(CLAUDE_CODE_CLIENT)).toBe(true);
    expect((await callMcp(r.base, tokens['access_token'])).status).toBe(401);
    expect((await token(r.base, { grant_type: 'refresh_token', refresh_token: tokens['refresh_token']! })).body['error']).toBe('invalid_grant');
    await Promise.all(running.splice(0).map((server) => server.close()));
    const again = await rig({ root });
    expect(again.auth.approvals()).toEqual([]);
    expect((await callMcp(again.base, tokens['access_token'])).status).toBe(401);
  });
});

describe('the person’s answer', () => {
  test('Deny sends the app away, and its retry a moment later is refused without asking again', async () => {
    const r = await rig({ listener: () => CODEX_APP, answer: () => Promise.resolve(false) });
    const first = await browse(r.base, CODEX_CLIENT);
    expect(first.searchParams.get('error')).toBe('access_denied');
    const retry = await fetch(authorizeUrl(r.base, CODEX_CLIENT, 's2'), { redirect: 'manual' });
    expect(retry.status).toBe(302);
    expect(new URL(retry.headers.get('location') ?? '').searchParams.get('error')).toBe('access_denied');
    expect(r.asked).toEqual(['Codex']);
  });

  test('one Allow approves one sign-in: a second one from the same app while the dialog shows is refused, and gets no code', async () => {
    let approve: (value: boolean) => void = () => undefined;
    const r = await rig({ answer: () => new Promise<boolean>((resolve) => { approve = resolve; }) });
    const mine = await waitPath(r.base, authorizeUrl(r.base));
    const theirs = await fetch(authorizeUrl(r.base, CLAUDE_CODE_CLIENT, 's2', 'http://127.0.0.1:7/theirs'), { redirect: 'manual' });
    expect(theirs.status).toBe(409);
    approve(true);
    expect((await answerAt(mine)).status).toBe(200);
    const answered = new URL(r.called[0]!);
    expect(r.called).toHaveLength(1);
    expect(`${answered.origin}${answered.pathname}`).toBe(CALLBACK);
    expect(answered.searchParams.get('state')).toBe('s1');
    expect(r.asked).toEqual(['Claude Code']);
  });

  test('a sign-in after the person answered is asked about on its own', async () => {
    const r = await rig();
    await browse(r.base);
    await browse(r.base);
    expect(r.asked).toEqual(['Claude Code', 'Claude Code']);
  });

  test('no answer in time is a deny, and the dialog is told to close', async () => {
    let signalOf: AbortSignal | undefined;
    const r = await rig({ decideTimeoutMs: 20, answer: (signal) => { signalOf = signal; return new Promise<boolean>((resolve) => signal.addEventListener('abort', () => resolve(false))); } });
    expect((await browse(r.base)).searchParams.get('error')).toBe('access_denied');
    expect(signalOf?.aborted).toBe(true);
    expect(r.answers.map((answer) => answer.outcome)).toEqual(['timed-out']);
  });

  test('an app that names itself is asked about as its own claim, and its name never becomes markup', async () => {
    const r = await rig();
    const registered = await fetch(`${r.base}/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_name: '<img src=x>', redirect_uris: [CALLBACK] }) });
    const { client_id: clientId } = (await registered.json()) as { client_id: string };
    const page = await (await fetch(authorizeUrl(r.base, clientId), { redirect: 'manual' })).text();
    expect(page).not.toContain('<img');
    expect(r.asked).toEqual(['<img src=x> (self-named)']);
  });

  test('a redirect off this computer is refused before anyone is asked', async () => {
    const r = await rig();
    const url = authorizeUrl(r.base).replace(encodeURIComponent(CALLBACK), encodeURIComponent('https://example.com/cb'));
    expect((await fetch(url, { redirect: 'manual' })).status).toBe(400);
    expect(r.asked).toEqual([]);
  });
});

describe('a sign-in Connect started', () => {
  test('approves only the first sign-in after it with no dialog, completes the app’s callback, and the tab says so; the next one is asked about', async () => {
    const r = await rig({ listener: () => CODEX_APP });
    r.auth.expectConnect(CODEX_CLIENT);
    const reply = await fetch(authorizeUrl(r.base, CODEX_CLIENT, 's1'), { redirect: 'manual' });
    expect(reply.status).toBe(200);
    expect(await reply.text()).toContain('Codex');
    expect(r.asked).toEqual([]);
    expect(r.called.map((url) => new URL(url).searchParams.get('state'))).toEqual(['s1']);
    expect(r.answers.map((answer) => answer.via)).toEqual(['connect']);
    expect((await fetch(authorizeUrl(r.base, CODEX_CLIENT, 's2'), { redirect: 'manual' })).status).toBe(200);
    expect(r.asked).toEqual(['Codex']);
  });

  test('takes Codex’s per-server address only for this server, and refuses any other under Codex’s name', async () => {
    const r = await rig({ listener: () => CODEX_APP });
    expect(r.auth.approvals()).toEqual([]);
    expect((await fetch(authorizeUrl(r.base, 'https://chatgpt.com/oauth/codex/server/abc.json'), { redirect: 'manual' })).status).toBe(400);
    expect((await fetch(authorizeUrl(r.base, codexServerClient('http://127.0.0.1:1/mcp')), { redirect: 'manual' })).status).toBe(400);
    expect((await browse(r.base, codexServerClient(`${r.base}/mcp`))).searchParams.get('code')).toBeString();
    expect(r.asked).toEqual(['Codex']);
  });

  test('is asked about again once its moment has passed', async () => {
    const r = await rig({ listener: () => CODEX_APP });
    r.auth.expectConnect(CODEX_CLIENT);
    r.clock.now += 3 * 60_000;
    await browse(r.base, CODEX_CLIENT);
    expect(r.asked).toEqual(['Codex']);
  });

  test('a printed sign-in is answered directly, and only for this server’s own address', async () => {
    const r = await rig();
    expect(await r.auth.completeDirect(authorizeUrl(r.base), r.base)).toEqual({ ok: true, delivered: 'callback' });
    expect(new URL(r.called[0]!).searchParams.get('code')).toBeString();
    expect((await r.auth.completeDirect(authorizeUrl('http://127.0.0.1:1'), r.base)).ok).toBe(false);
    expect(r.asked).toEqual([]);
    expect(r.called).toHaveLength(1);
  });

  test('answering a printed sign-in leaves nothing open: the next sign-in from that app is asked about', async () => {
    const r = await rig();
    await r.auth.completeDirect(authorizeUrl(r.base), r.base);
    await browse(r.base);
    expect(r.asked).toEqual(['Claude Code']);
  });

  test('when the app’s callback doesn’t answer, the code is typed where the app reads it, and it signs in', async () => {
    const r = await rig({ callback: () => Promise.reject(new Error('refused')) });
    const typed: string[] = [];
    expect(await r.auth.completeDirect(authorizeUrl(r.base), r.base, (answer) => typed.push(answer))).toEqual({ ok: true, delivered: 'terminal' });
    const answer = new URL(typed[0]!);
    expect(answer.searchParams.get('state')).toBe('s1');
    expect((await codeFor(r, answer.searchParams.get('code') ?? '')).status).toBe(200);
  });

  test('a callback that never answers gives up, so the sign-in moves on', async () => {
    const root = mkdtempSync(join(tmpdir(), 'local-auth-'));
    roots.push(root);
    const silent: Server = createServer(() => undefined);
    await new Promise<void>((resolve) => silent.listen(0, '127.0.0.1', resolve));
    try {
      const port = (silent.address() as { port: number }).port;
      const auth = createLocalAuth({ store: join(root, 's.json'), ask: () => Promise.resolve(true), callbackTimeoutMs: 50 });
      const issuer = 'http://127.0.0.1:47820';
      const typed: string[] = [];
      const result = await auth.completeDirect(authorizeUrl(issuer, CLAUDE_CODE_CLIENT, 's1', `http://127.0.0.1:${String(port)}/callback`), issuer, (answer) => typed.push(answer));
      expect(result).toEqual({ ok: true, delivered: 'terminal' });
      expect(typed).toHaveLength(1);
    } finally {
      silent.closeAllConnections();
      await new Promise((resolve) => silent.close(resolve));
    }
  });
});

describe('Remove', () => {
  test('sticks: an answered sign-in whose code wasn’t exchanged can’t bring the access back', async () => {
    const r = await rig();
    await signIn(r);
    const answer = await waitPath(r.base, authorizeUrl(r.base, CLAUDE_CODE_CLIENT, 's2'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    const code = new URL(r.called.at(-1)!).searchParams.get('code') ?? '';
    expect(r.auth.revoke(CLAUDE_CODE_CLIENT)).toBe(true);
    expect((await answerAt(answer)).status).toBe(400);
    expect((await codeFor(r, code)).body['error']).toBe('invalid_grant');
    expect(r.auth.approvals()).toEqual([]);
  });

  test('an Allow whose code the app never exchanges leaves no approval', async () => {
    const r = await rig();
    await browse(r.base);
    expect(r.called).toHaveLength(1);
    expect(r.auth.approvals()).toEqual([]);
  });

  test('a code handed out before Remove no longer signs in', async () => {
    const r = await rig();
    const code = (await browse(r.base)).searchParams.get('code') ?? '';
    r.auth.revoke(CLAUDE_CODE_CLIENT);
    expect((await codeFor(r, code)).body['error']).toBe('invalid_grant');
    expect(r.auth.approvals()).toEqual([]);
  });

  test('a waiting page left open too long has ended', async () => {
    const r = await rig();
    const answer = await waitPath(r.base, authorizeUrl(r.base));
    await new Promise((resolve) => setTimeout(resolve, 0));
    r.clock.now += 10 * 60_000;
    expect((await answerAt(answer)).status).toBe(400);
  });
});

describe('a web page', () => {
  test('can’t open the sign-in, so no dialog shows', async () => {
    const r = await rig();
    for (const site of ['cross-site', 'same-site', 'same-origin']) {
      const reply = await fetch(authorizeUrl(r.base), { redirect: 'manual', headers: { 'sec-fetch-site': site } });
      expect(reply.status).toBe(403);
    }
    expect(r.asked).toEqual([]);
  });

  test('can’t collect an answer from elsewhere', async () => {
    let approve: (value: boolean) => void = () => undefined;
    const r = await rig({ answer: () => new Promise<boolean>((resolve) => { approve = resolve; }) });
    const answer = await waitPath(r.base, authorizeUrl(r.base));
    expect((await fetch(answer, { redirect: 'manual', headers: { 'sec-fetch-site': 'cross-site' } })).status).toBe(403);
    approve(true);
    expect((await answerAt(answer)).status).toBe(200);
  });
});

describe('what Onlook keeps, when it goes wrong', () => {
  test('a refresh token ends after thirty days', async () => {
    const r = await rig();
    const tokens = await signIn(r);
    r.clock.now += 31 * 24 * 3_600_000;
    expect((await token(r.base, { grant_type: 'refresh_token', refresh_token: tokens['refresh_token']! })).body['error']).toBe('invalid_grant');
  });

  test('an entry that doesn’t fit is dropped, and the rest still works', async () => {
    const root = mkdtempSync(join(tmpdir(), 'local-auth-'));
    roots.push(root);
    const first = await rig({ root });
    const tokens = await signIn(first);
    await Promise.all(running.splice(0).map((server) => server.close()));
    const kept = JSON.parse(readFileSync(first.store, 'utf8')) as Record<string, Record<string, unknown> | unknown[]>;
    (kept['access'] as Record<string, unknown>)['broken'] = null;
    (kept['refresh'] as Record<string, unknown>)['broken'] = 'an older shape';
    (kept['approvals'] as unknown[]).push({ clientId: 7 });
    await Bun.write(first.store, JSON.stringify(kept));
    const again = await rig({ root });
    expect((await callMcp(again.base, 'y'.repeat(43))).status).toBe(401);
    expect((await callMcp(again.base, tokens['access_token'])).status).toBe(200);
    expect(again.auth.approvals().map((approval) => approval.clientId)).toEqual([CLAUDE_CODE_CLIENT]);
    expect((await token(again.base, { grant_type: 'refresh_token', refresh_token: tokens['refresh_token']! })).status).toBe(200);
  });

  test('a file it can’t read is never overwritten', async () => {
    const root = mkdtempSync(join(tmpdir(), 'local-auth-'));
    roots.push(root);
    const store = join(root, 'mcp-sign-ins.json');
    const before = `${JSON.stringify({ approvals: [{ clientId: 'local-x', label: 'Zed', isSelfNamed: true, approvedAt: 1 }], registered: {}, access: {}, refresh: {} })}\n`;
    await Bun.write(store, before);
    chmodSync(store, 0o000);
    try {
      const r = await rig({ root });
      await signIn(r);
    } finally {
      chmodSync(store, 0o600);
    }
    expect(readFileSync(store, 'utf8')).toBe(before);
  });
});

describe('a name an app gives itself', () => {
  test('is shown without the characters that hide or reorder it', async () => {
    const r = await rig();
    const registered = await fetch(`${r.base}/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_name: 'Zed‮edoc​ ⁦Code⁩­', redirect_uris: [CALLBACK] }) });
    const { client_id: clientId, client_name: name } = (await registered.json()) as { client_id: string; client_name: string };
    expect(name).toBe('Zededoc Code');
    await browse(r.base, clientId);
    expect(r.asked).toEqual(['Zededoc Code (self-named)']);
  });
});

describe('the app waiting for the answer', () => {
  test('must be this user’s process on the redirect’s port, or no dialog shows and no code is made', async () => {
    const r = await rig({ listener: () => undefined });
    const reply = await fetch(authorizeUrl(r.base), { redirect: 'manual', headers: { 'sec-fetch-site': 'none' } });
    expect(reply.status).toBe(403);
    expect(r.asked).toEqual([]);
    expect(r.called).toEqual([]);
  });

  test('gets the code at its own socket; the page that asked never sees it', async () => {
    const r = await rig({ listener: () => ({ ...APP, address: '::1' }) });
    const waiting = await fetch(authorizeUrl(r.base), { redirect: 'manual', headers: { 'sec-fetch-site': 'none' } });
    const answer = await answerAt(`${r.base}${(/url=([^"]+)"/.exec(await waiting.text())?.[1] ?? '').replaceAll('&amp;', '&')}`);
    const shown = `${JSON.stringify([...answer.headers])}${await answer.text()}`;
    const code = new URL(r.called[0]!).searchParams.get('code') ?? '';
    expect(code).not.toBe('');
    expect(shown).not.toContain(code);
    expect(answer.headers.get('location')).toBeNull();
    expect(r.addresses).toEqual(['::1']);
  });

  test('that is gone or changed by the time the person answers gets nothing', async () => {
    let approve: (value: boolean) => void = () => undefined;
    let current: Listener | undefined = APP;
    const r = await rig({ answer: () => new Promise<boolean>((resolve) => { approve = resolve; }), listener: () => current });
    const answer = await waitPath(r.base, authorizeUrl(r.base));
    current = { ...APP, pid: 999 };
    approve(true);
    expect((await answerAt(answer)).status).toBe(400);
    expect(r.called).toEqual([]);
  });

  test('in WSL that is a different program, or in another distro, by the time the person answers gets nothing', async () => {
    const WSL_APP: Listener = { pid: 812, name: 'claude', executable: '/usr/local/bin/claude', address: '127.0.0.1', isWsl: true, distro: 'Ubuntu' };
    for (const changed of [{ ...WSL_APP, isWsl: false }, { ...WSL_APP, distro: 'Debian' }, { ...WSL_APP, name: 'python3' }]) {
      let approve: (value: boolean) => void = () => undefined;
      let current: Listener = WSL_APP;
      const r = await rig({ answer: () => new Promise<boolean>((resolve) => { approve = resolve; }), listener: () => current });
      const answer = await waitPath(r.base, authorizeUrl(r.base));
      current = changed;
      approve(true);
      expect((await answerAt(answer)).status).toBe(400);
      expect(r.called).toEqual([]);
    }
  });

  test('running another file under the same name and pid by the time the person answers gets nothing; on Windows, where no file is known, the same process gets its code', async () => {
    const WINDOWS_APP: Listener = { ...APP, executable: '' };
    for (const [before, after, delivered] of [[APP, { ...APP, executable: '/tmp/claude' }, false], [WINDOWS_APP, WINDOWS_APP, true]] as const) {
      let approve: (value: boolean) => void = () => undefined;
      let current: Listener = before;
      const r = await rig({ answer: () => new Promise<boolean>((resolve) => { approve = resolve; }), listener: () => current });
      const answer = await waitPath(r.base, authorizeUrl(r.base));
      current = after;
      approve(true);
      await answerAt(answer);
      expect(r.called.length > 0).toBe(delivered);
    }
  });

  test('is named in the dialog, and one that doesn’t look like the app named is asked about as a claim', async () => {
    const r = await rig({ listener: () => ({ ...APP, name: 'OrbStack Helper', executable: '/Applications/OrbStack.app/Contents/Frameworks/OrbStack Helper.app/Contents/MacOS/OrbStack Helper' }) });
    await browse(r.base);
    expect(r.asked).toEqual(['Claude Code (self-named) [OrbStack Helper]']);
  });

  test('a caller that isn’t one holds no place in line and sets no hold', async () => {
    let isReal = false;
    const r = await rig({ answer: () => Promise.resolve(false), listener: () => (isReal ? APP : undefined) });
    for (const id of [CODEX_CLIENT, 'https://antigravity.google/oauth/client-metadata.json', 'https://opencode.ai/oauth/opencode/client.json', CLAUDE_CODE_CLIENT]) {
      expect((await fetch(authorizeUrl(r.base, id), { redirect: 'manual', headers: { 'sec-fetch-site': 'none' } })).status).toBe(403);
    }
    isReal = true;
    expect((await fetch(authorizeUrl(r.base), { redirect: 'manual', headers: { 'sec-fetch-site': 'none' } })).status).toBe(200);
  });
});

describe('a Connect that opens a browser tab', () => {
  test('is spent only by a sign-in whose callback is the app’s own process', async () => {
    let isReal = false;
    const r = await rig({ listener: () => (isReal ? CODEX_APP : undefined) });
    r.auth.expectConnect(CODEX_CLIENT);
    expect((await fetch(authorizeUrl(r.base, CODEX_CLIENT, 'evil'), { redirect: 'manual' })).status).toBe(403);
    isReal = true;
    expect((await fetch(authorizeUrl(r.base, CODEX_CLIENT, 's1'), { redirect: 'manual' })).status).toBe(200);
    expect(r.asked).toEqual([]);
    expect(r.called.map((url) => new URL(url).searchParams.get('state'))).toEqual(['s1']);
  });

  test('asks the person when the process waiting isn’t the app', async () => {
    const r = await rig({ listener: () => ({ ...APP, name: 'node', executable: '/usr/local/bin/node' }) });
    r.auth.expectConnect(CODEX_CLIENT);
    await browse(r.base, CODEX_CLIENT);
    expect(r.asked).toEqual(['Codex (self-named) [node]']);
  });

  test('asks the person when the app waiting is a Linux program in WSL, even one named like the app', async () => {
    const r = await rig({ listener: () => ({ pid: 812, name: 'codex', executable: '/usr/local/bin/codex', address: '127.0.0.1', isWsl: true, distro: 'Ubuntu' }) });
    r.auth.expectConnect(CODEX_CLIENT);
    expect((await browse(r.base, CODEX_CLIENT)).searchParams.get('code')).toBeString();
    expect(r.asked).toEqual(['Codex (self-named) (wsl)']);
  });
});

describe('registering', () => {
  test('a flood can’t push out an app that is signing in', async () => {
    let approve: (value: boolean) => void = () => undefined;
    const r = await rig({ answer: () => new Promise<boolean>((resolve) => { approve = resolve; }) });
    const register = async (name: string): Promise<Response> => fetch(`${r.base}/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_name: name, redirect_uris: [CALLBACK] }) });
    const { client_id: clientId } = (await (await register('Zed')).json()) as { client_id: string };
    const answer = await waitPath(r.base, authorizeUrl(r.base, clientId));
    for (let i = 0; i < 40; i++) await register(`spam${String(i)}`);
    expect((await fetch(authorizeUrl(r.base, clientId, 's2'), { redirect: 'manual' })).status).toBe(409);
    approve(true);
    expect((await answerAt(answer)).status).toBe(200);
    expect((await codeFor(r, new URL(r.called[0]!).searchParams.get('code') ?? '', CALLBACK, clientId)).status).toBe(200);
  });
});

describe('a printed sign-in whose terminal can’t be written', () => {
  test('ends as not answered instead of throwing', async () => {
    const r = await rig({ callback: () => Promise.resolve(400) });
    const result = await r.auth.completeDirect(authorizeUrl(r.base), r.base, () => {
      throw new Error('EIO');
    });
    expect(result).toEqual({ ok: false, reason: 'terminal' });
  });
});

describe.if(process.platform === 'darwin')('on this Mac, with no stand-ins', () => {
  test('a browser sign-in finds the app’s listener and delivers the code to it, with the host it named', async () => {
    const root = mkdtempSync(join(tmpdir(), 'local-auth-'));
    roots.push(root);
    const heard: { url: string; host: string }[] = [];
    const app: Server = createServer((req, res) => {
      heard.push({ url: req.url ?? '', host: req.headers.host ?? '' });
      res.end('ok');
    });
    await new Promise<void>((resolve) => app.listen(0, '127.0.0.1', resolve));
    const port = (app.address() as { port: number }).port;
    const asked: string[] = [];
    const auth = createLocalAuth({ store: join(root, 's.json'), ask: (request) => { asked.push(request.process); return Promise.resolve(true); } });
    const server = await startMcpServer({ port: 0, connectionFile: join(root, 'mcp.json'), build, localAuth: auth });
    if (server.phase !== 'listening') throw new Error('the server did not listen');
    running.push(server);
    const base = `http://127.0.0.1:${String(server.port)}`;
    try {
      const answer = await answerAt(await waitPath(base, authorizeUrl(base, CLAUDE_CODE_CLIENT, 's1', `http://localhost:${String(port)}/callback`)));
      expect(answer.status).toBe(200);
      expect(asked).toHaveLength(1);
      expect(heard).toHaveLength(1);
      expect(heard[0]!.host).toBe(`localhost:${String(port)}`);
      expect(new URL(heard[0]!.url, 'http://x').searchParams.get('code')).toBeString();
    } finally {
      await new Promise((resolve) => app.close(resolve));
    }
  });
});

describe('a Connect and a stranger', () => {
  test('a forwarder’s sign-in doesn’t spend the Connect, and Codex then signs in without a dialog', async () => {
    const r = await rig({ answer: () => new Promise<boolean>(() => undefined), listener: (port) => (port === 5000 ? { ...APP, name: 'Docker', executable: '/Applications/Docker.app/Contents/MacOS/com.docker.backend' } : CODEX_APP) });
    r.auth.expectConnect(CODEX_CLIENT);
    expect((await fetch(authorizeUrl(r.base, CODEX_CLIENT, 'theirs', 'http://127.0.0.1:5000/cb'), { redirect: 'manual' })).status).toBe(200);
    expect((await fetch(authorizeUrl(r.base, CODEX_CLIENT, 's1', 'http://127.0.0.1:6000/cb'), { redirect: 'manual' })).status).toBe(200);
    expect(r.asked).toEqual(['Codex (self-named) [Docker]']);
    expect(r.called.map((url) => new URL(url).searchParams.get('state'))).toEqual(['s1']);
  });

  test('a process whose own executable isn’t the app is asked about as a claim, whatever its path holds', async () => {
    const r = await rig({ listener: () => ({ ...APP, name: 'bun', executable: '/srv/claude/tools/bun' }) });
    await browse(r.base);
    expect(r.asked).toEqual(['Claude Code (self-named) [bun]']);
  });
});

describe('what is refused before looking for the app', () => {
  test('a second sign-in while the dialog shows, one past the waiting limit, and one in a Deny’s hold start no lookup', async () => {
    const answers: ((value: boolean) => void)[] = [];
    const r = await rig({ answer: () => new Promise<boolean>((resolve) => answers.push(resolve)) });
    await waitPath(r.base, authorizeUrl(r.base));
    await waitPath(r.base, authorizeUrl(r.base, CODEX_CLIENT));
    await waitPath(r.base, authorizeUrl(r.base, 'https://opencode.ai/oauth/opencode/client.json'));
    const looked = r.lookups.length;
    expect((await fetch(authorizeUrl(r.base, CLAUDE_CODE_CLIENT, 's2'), { redirect: 'manual' })).status).toBe(409);
    expect((await fetch(authorizeUrl(r.base, 'https://antigravity.google/oauth/client-metadata.json'), { redirect: 'manual' })).status).toBe(429);
    expect(r.lookups).toHaveLength(looked);
    answers[0]!(false);
    await new Promise((resolve) => setTimeout(resolve, 0));
    const held = r.lookups.length;
    expect((await fetch(authorizeUrl(r.base, CLAUDE_CODE_CLIENT, 's3'), { redirect: 'manual' })).status).toBe(302);
    expect(r.lookups).toHaveLength(held);
  });
});

describe('Remove while the dialog shows', () => {
  test('closes it, and a later Allow delivers nothing and allows nothing', async () => {
    let approve: (value: boolean) => void = () => undefined;
    let signalOf: AbortSignal | undefined;
    const r = await rig({ answer: (signal) => { signalOf = signal; return new Promise<boolean>((resolve) => { approve = resolve; }); } });
    const answer = await waitPath(r.base, authorizeUrl(r.base));
    r.auth.revoke(CLAUDE_CODE_CLIENT);
    expect(signalOf?.aborted).toBe(true);
    approve(true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect((await answerAt(answer)).status).toBe(400);
    expect(r.called).toEqual([]);
    expect(r.auth.approvals()).toEqual([]);
    expect(r.answers.map((outcome) => outcome.outcome)).toEqual(['cancelled']);
    expect((await fetch(authorizeUrl(r.base, CLAUDE_CODE_CLIENT, 's2'), { redirect: 'manual' })).status).toBe(200);
  });
});

const HERMES = 'https://nousresearch.github.io/hermes-agent/docs/oauth/client-metadata.json';
const HERMES_CALLBACK = 'http://127.0.0.1:27890/callback';
const HERMES_DOCUMENT = {
  client_id: HERMES,
  client_name: 'Hermes Agent',
  token_endpoint_auth_method: 'none',
  redirect_uris: ['http://127.0.0.1:27890/callback', 'http://localhost:27890/callback'],
};
const PYTHON: Listener = { pid: 4545, name: 'Python', executable: '/opt/homebrew/Cellar/python@3.12/Frameworks/Python.framework/Versions/3.12/Resources/Python.app/Contents/MacOS/Python', address: '127.0.0.1', isWsl: false, distro: '' };

describe('an app Onlook does not know, named by its metadata document', () => {
  test('signs in on a redirect its document lists, asked about as its own claim, and its document is read once', async () => {
    const r = await rig({ documents: { [HERMES]: HERMES_DOCUMENT }, listener: () => PYTHON });
    const answered = await answerAt(await waitPath(r.base, authorizeUrl(r.base, HERMES, 's1', HERMES_CALLBACK)));
    expect(answered.status).toBe(200);
    const code = new URL(r.called.at(-1) ?? '').searchParams.get('code') ?? '';
    const { status, body } = await codeFor(r, code, HERMES_CALLBACK, HERMES);
    expect(status).toBe(200);
    expect((await callMcp(r.base, body['access_token'])).status).toBe(200);
    expect(r.asked).toEqual(['Hermes Agent (self-named) [Python]']);
    expect(r.auth.approvals().map(({ label, isSelfNamed }) => ({ label, isSelfNamed }))).toEqual([{ label: 'Hermes Agent', isSelfNamed: true }]);
    await waitPath(r.base, authorizeUrl(r.base, HERMES, 's2', HERMES_CALLBACK));
    expect(r.read).toEqual([HERMES]);
  });

  test('is refused with no dialog and no redirect when its document is missing, names another address, or does not list the redirect', async () => {
    const r = await rig({
      documents: {
        'https://agent.example.com/elsewhere.json': { ...HERMES_DOCUMENT, client_id: HERMES },
        'https://agent.example.com/secret.json': { ...HERMES_DOCUMENT, client_id: 'https://agent.example.com/secret.json', token_endpoint_auth_method: 'private_key_jwt' },
        [HERMES]: HERMES_DOCUMENT,
      },
    });
    for (const [clientId, redirect] of [
      ['https://agent.example.com/missing.json', CALLBACK],
      ['https://agent.example.com/elsewhere.json', HERMES_CALLBACK],
      ['https://agent.example.com/secret.json', HERMES_CALLBACK],
      [HERMES, 'http://127.0.0.1:9/other'],
      ['http://agent.example.com/plain.json', CALLBACK],
      ['https://127.0.0.1/doc.json', CALLBACK],
      ['https://agent.example.com:8443/doc.json', HERMES_CALLBACK],
      ['https://printer.local/doc.json', HERMES_CALLBACK],
      ['https://metadata.internal/doc.json', HERMES_CALLBACK],
      ['https://intranet/doc.json', HERMES_CALLBACK],
    ] as const) {
      const reply = await fetch(authorizeUrl(r.base, clientId, 's', redirect), { redirect: 'manual' });
      expect([clientId, reply.status, reply.headers.get('location')]).toEqual([clientId, 400, null]);
    }
    expect(r.asked).toEqual([]);
    expect(r.read).not.toContain('http://agent.example.com/plain.json');
    expect(r.read).not.toContain('https://127.0.0.1/doc.json');
    expect(r.read.filter((address) => !address.startsWith('https://agent.example.com/') && address !== HERMES)).toEqual([]);
  });

  test('is not read for a request Onlook would refuse anyway, and its refusal goes nowhere', async () => {
    const r = await rig({ documents: { [HERMES]: HERMES_DOCUMENT }, listener: () => PYTHON });
    const url = new URL(authorizeUrl(r.base, HERMES, 's', HERMES_CALLBACK));
    url.searchParams.set('response_type', 'token');
    const reply = await fetch(url, { redirect: 'manual' });
    expect([reply.status, reply.headers.get('location')]).toEqual([400, null]);
    const elsewhere = await fetch(authorizeUrl(r.base, HERMES, 's', 'https://agent.example.com/callback'), { redirect: 'manual' });
    expect([elsewhere.status, elsewhere.headers.get('location')]).toEqual([400, null]);
    expect(r.read).toEqual([]);
  });
});

describe('a sign-in whose app and redirect check out', () => {
  test('that Onlook still can’t answer goes back to the app as an OAuth error, with its state', async () => {
    const r = await rig();
    const url = new URL(authorizeUrl(r.base, CLAUDE_CODE_CLIENT, 's9'));
    url.searchParams.set('code_challenge_method', 'plain');
    const reply = await fetch(url, { redirect: 'manual' });
    expect(reply.status).toBe(302);
    const back = new URL(reply.headers.get('location') ?? '');
    expect([back.origin + back.pathname, back.searchParams.get('error'), back.searchParams.get('state'), back.searchParams.get('iss')]).toEqual([CALLBACK, 'invalid_request', 's9', r.base]);
    expect(r.asked).toEqual([]);
    expect(r.withWsl).toEqual([false]);
  });

  test('goes nowhere when the redirect’s port is not the app’s own process, or the app named itself', async () => {
    for (const listener of [undefined, PYTHON]) {
      const r = await rig({ listener: () => listener });
      const url = new URL(authorizeUrl(r.base, CLAUDE_CODE_CLIENT, 's9', 'http://127.0.0.1:8080/admin/reset'));
      url.searchParams.set('code_challenge_method', 'plain');
      const reply = await fetch(url, { redirect: 'manual' });
      expect([reply.status, reply.headers.get('location')]).toEqual([400, null]);
    }
    const r = await rig();
    const registered = await fetch(`${r.base}/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_name: 'Claude Code', redirect_uris: [CALLBACK] }) });
    const { client_id: clientId } = (await registered.json()) as { client_id: string };
    const url = new URL(authorizeUrl(r.base, clientId, 's9'));
    url.searchParams.set('resource', 'http://127.0.0.1:1/mcp');
    const reply = await fetch(url, { redirect: 'manual' });
    expect([reply.status, reply.headers.get('location')]).toEqual([400, null]);
  });
});

interface FakeReply {
  status: number;
  headers?: Record<string, string>;
  chunks?: Iterable<Buffer> | AsyncIterable<Buffer>;
  /** Never answers once connected. */
  isSilent?: boolean;
}

/** DNS answers and an https server, faked below the guard: the request is handed the guard's own lookup and connects only where it allows. */
function network(addresses: Record<string, string[]>, answer: (url: URL) => FakeReply, lookupAll = true) {
  const requested: string[] = [];
  const connected: string[] = [];
  const destroyed: string[] = [];
  const net: MetadataNetwork = {
    resolve: (hostname, callback) => {
      const found = addresses[hostname];
      queueMicrotask(() => (found === undefined ? callback(Object.assign(new Error('not found'), { code: 'ENOTFOUND' }), []) : callback(null, found.map((address) => ({ address, family: isIP(address) })))));
    },
    request: (url, options, onReply) => {
      requested.push(url.href);
      let reply: Readable | undefined;
      const req = Object.assign(new EventEmitter(), {
        end: () => {
          options.lookup?.(url.hostname, { all: lookupAll }, (error, address) => {
            if (error !== null) return req.emit('error', error);
            connected.push(typeof address === 'string' ? address : address.map((found) => found.address).join(','));
            const given = answer(url);
            if (given.isSilent === true) return;
            reply = Readable.from(given.chunks ?? []);
            Object.assign(reply, { statusCode: given.status, headers: given.headers ?? {} });
            onReply(reply as unknown as IncomingMessage);
          });
        },
        destroy: () => {
          destroyed.push(url.href);
          reply?.destroy();
        },
      });
      return req as unknown as ClientRequest;
    },
  };
  return { net, requested, connected, destroyed };
}

const DOCUMENT_AT = 'https://agent.example.com/client.json';
const json = (value: unknown): Buffer[] => [Buffer.from(JSON.stringify(value))];

describe('reading a metadata document', () => {
  test('reads a document from a public address, with the connection’s lookup in either form', async () => {
    for (const lookupAll of [true, false]) {
      const fake = network({ 'agent.example.com': ['93.184.215.14', '2606:2800:21f:cb07:6820:80da:af6b:8b2c'] }, () => ({ status: 200, chunks: json(HERMES_DOCUMENT) }), lookupAll);
      expect(await fetchMetadataDocument(DOCUMENT_AT, fake.net)).toEqual(HERMES_DOCUMENT);
      expect(fake.connected).toHaveLength(1);
    }
  });

  test('never connects to a name that resolves to this Mac, the local network or any address that is not public', async () => {
    for (const addresses of [['127.0.0.1'], ['::1'], ['10.0.0.5'], ['192.168.1.20'], ['172.20.0.1'], ['169.254.169.254'], ['100.100.1.1'], ['fd12::1'], ['fe80::1'], ['::ffff:127.0.0.1'], ['::ffff:7f00:1'], ['0.0.0.0'], ['93.184.215.14', '10.0.0.5']]) {
      const fake = network({ 'agent.example.com': addresses }, () => ({ status: 200, chunks: json(HERMES_DOCUMENT) }));
      expect([addresses, await fetchMetadataDocument(DOCUMENT_AT, fake.net)]).toEqual([addresses, undefined]);
      expect(fake.connected).toEqual([]);
    }
  });

  test('reads a document through a proxy that answers every public name from 198.18.0.0/15', async () => {
    for (const address of ['198.18.0.1', '198.19.255.254']) {
      const fake = network({ 'agent.example.com': [address] }, () => ({ status: 200, chunks: json(HERMES_DOCUMENT) }));
      expect([address, await fetchMetadataDocument(DOCUMENT_AT, fake.net)]).toEqual([address, HERMES_DOCUMENT]);
    }
  });

  test('follows no redirect and reads nothing from an answer that isn’t a success', async () => {
    for (const status of [301, 302, 307, 308, 404, 500]) {
      const fake = network({ 'agent.example.com': ['93.184.215.14'] }, () => ({ status, headers: { location: 'https://127.0.0.1/doc.json' }, chunks: json(HERMES_DOCUMENT) }));
      expect([status, await fetchMetadataDocument(DOCUMENT_AT, fake.net)]).toEqual([status, undefined]);
      expect(fake.requested).toEqual([DOCUMENT_AT]);
    }
  });

  test('stops reading a body past 64 KB as it arrives, whatever length it declares', async () => {
    let sent = 0;
    function* long(): Generator<Buffer> {
      sent += 1;
      yield Buffer.from('{"client_id":"https://agent.example.com/client.json","pad":"');
      for (let i = 0; i < 64; i += 1) {
        sent += 1;
        yield Buffer.alloc(16 * 1024, 97);
      }
      yield Buffer.from('"}');
    }
    const fake = network({ 'agent.example.com': ['93.184.215.14'] }, () => ({ status: 200, chunks: long() }));
    expect(await fetchMetadataDocument(DOCUMENT_AT, fake.net)).toBeUndefined();
    expect(fake.destroyed).toEqual([DOCUMENT_AT]);
    expect(sent).toBeLessThan(8);
    const declared = network({ 'agent.example.com': ['93.184.215.14'] }, () => ({ status: 200, headers: { 'content-length': String(65 * 1024) }, chunks: json(HERMES_DOCUMENT) }));
    expect(await fetchMetadataDocument(DOCUMENT_AT, declared.net)).toBeUndefined();
  });

  test('gives up on a server that never answers', async () => {
    const fake = network({ 'agent.example.com': ['93.184.215.14'] }, () => ({ status: 200, isSilent: true }));
    expect(await fetchMetadataDocument(DOCUMENT_AT, fake.net, 20)).toBeUndefined();
    expect(fake.destroyed).toEqual([DOCUMENT_AT]);
  });

  test('reads nothing that isn’t JSON, and nothing from a name that doesn’t resolve', async () => {
    const fake = network({ 'agent.example.com': ['93.184.215.14'] }, () => ({ status: 200, chunks: [Buffer.from('<html>')] }));
    expect(await fetchMetadataDocument(DOCUMENT_AT, fake.net)).toBeUndefined();
    expect(await fetchMetadataDocument('https://gone.example.com/client.json', fake.net)).toBeUndefined();
  });
});

describe('which client ids are metadata addresses', () => {
  test('https on a public name, its default port and a path', () => {
    expect([HERMES, DOCUMENT_AT, 'https://opencode.ai/oauth/opencode/client.json', 'https://xn--bcher-kva.example.com/c.json'].filter(isMetadataAddress)).toHaveLength(4);
  });

  test('never a port, an address, a local or reserved name, a bare name, or anything that hides where it points', () => {
    for (const clientId of [
      'https://agent.example.com:443/client.json',
      'https://agent.example.com:8443/client.json',
      'http://agent.example.com/client.json',
      'https://127.0.0.1/client.json',
      'https://[::1]/client.json',
      'https://2130706433/client.json',
      'https://localhost/client.json',
      'https://app.localhost/client.json',
      'https://printer.local/client.json',
      'https://metadata.google.internal/client.json',
      'https://1.0.0.127.in-addr.arpa/client.json',
      'https://agent.test/client.json',
      'https://agent.example/client.json',
      'https://intranet/client.json',
      'https://agent.example.com/',
      'https://user@agent.example.com/client.json',
      'https://agent.example.com/client.json#x',
      'https://agent.example.com/a/../client.json',
      'https://Agent.example.com/client.json',
      'https://-agent.example.com/client.json',
    ]) {
      expect([clientId, isMetadataAddress(clientId)]).toEqual([clientId, false]);
    }
  });

  test('a public address only', () => {
    expect(['93.184.215.14', '2606:2800:21f:cb07:6820:80da:af6b:8b2c', '2001:4860:4860::8888', '1.1.1.1'].every(isPublicAddress)).toBe(true);
    expect(['127.0.0.1', '10.1.2.3', '::', '::1', '::ffff:10.0.0.1', '224.0.0.1', '255.255.255.255', '64:ff9b::7f00:1', '64:ff9b:1::a00:1', '2002:a00:1::1', '2001:0:a00:1::1', 'fec0::1', '::a00:1', '::10.0.0.1', 'not-an-address'].filter(isPublicAddress)).toEqual([]);
  });
});

describe('the page that waits on the alert', () => {
  const WINDOWS = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36';
  const MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36';
  const WSL_APP: Listener = { ...APP, isWsl: true, distro: 'Ubuntu' };
  const pageFor = async (r: Rig, userAgent: string): Promise<string> => (await fetch(authorizeUrl(r.base), { redirect: 'manual', headers: { 'user-agent': userAgent } })).text();
  const never = (): Promise<boolean> => new Promise(() => {});
  const escaped = (text: string): string => text.replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char] ?? char);

  test('draws the alert the way the browser’s system shows it, with the message the alert was asked to show', async () => {
    const wsl = await rig({ answer: never, listener: () => WSL_APP });
    const onWindows = await pageFor(wsl, WINDOWS);
    expect(onWindows).toContain('class="alert win"');
    expect(wsl.requests[0]?.isWsl).toBe(true);
    expect(onWindows).toContain(`<b>${escaped(alertMessage(wsl.requests[0]!))}</b>`);
    const mac = await rig({ answer: never });
    const onMac = await pageFor(mac, MAC);
    expect(onMac).toContain('class="alert mac"');
    expect(onMac).toContain(`<b>${escaped(alertMessage(mac.requests[0]!))}</b>`);
  });

  test('an app’s own name reaches the page as text, never as markup', async () => {
    const r = await rig({ answer: never });
    const registered = await fetch(`${r.base}/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_name: '<script>x("1")</script> & Co', redirect_uris: [CALLBACK] }) });
    const { client_id: clientId } = (await registered.json()) as { client_id: string };
    const html = await (await fetch(authorizeUrl(r.base, clientId), { redirect: 'manual', headers: { 'user-agent': MAC } })).text();
    expect(r.requests[0]?.label).toBe('<script>x("1")</script> & Co');
    expect(html).not.toContain('<script');
    expect(html).not.toContain('"1"');
    expect(html).toContain('&lt;script&gt;x(&quot;1&quot;)&lt;/script&gt; &amp; Co');
    expect(html).toContain(`<b>${escaped(alertMessage(r.requests[0]!))}</b>`);
  });

  test('Open Onlook leaves the waiting page where it is, so the page still hears the answer', async () => {
    const html = await pageFor(await rig({ answer: never, openOnlookUrl: 'onlook://show' }), MAC);
    expect(html).toMatch(/<a class="switch" href="onlook:\/\/show" target="_blank">/);
  });

  test('offers Open Onlook only where this build answers its link', async () => {
    expect(await pageFor(await rig({ answer: never }), MAC)).not.toContain('onlook://');
    expect(await pageFor(await rig({ answer: never, openOnlookUrl: 'onlook://show' }), MAC)).toContain('href="onlook://show"');
  });

  test('no other outcome draws the alert', async () => {
    const r = await rig({ answer: never, openOnlookUrl: 'onlook://show' });
    const refused = await (await fetch(`${r.base}/authorize?response_type=code`, { redirect: 'manual', headers: { 'user-agent': MAC } })).text();
    expect(refused).not.toContain('class="scene"');
    expect(refused).not.toContain('onlook://');
  });
});
