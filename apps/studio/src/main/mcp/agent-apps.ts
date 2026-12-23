import { existsSync, readFileSync, rmSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { basename, isAbsolute, join, sep } from 'node:path';
import type { AgentAppConnectPlan, AgentAppConnectRequest, AgentAppEntry, AgentAppFailure, AgentAppId, AgentAppResult, AgentAppRow, AgentAppSignIn } from '@studio/events';
import { hostPlatform, isWindows } from '../env/platform.js';
import { child, editList, isJsonObject, readJsonObject, readProjectMcp, writeJsonObject, writeText, type JsonObject } from './agent-app-files.js';
import { BRIDGE_FILE } from './stdio.js';

const SERVER_NAME = 'onlook';
const CONNECTOR_NAME = 'Onlook';
export const CLAUDE_CODE_ALLOW = 'mcp__onlook';
export const CODEX_APPROVAL_LINE = 'default_tools_approval_mode = "approve"';
export const CLAUDE_CONNECTORS = 'https://claude.ai/customize/connectors';
const ENTRY_WRITE_TICK_MS = 200;
const ENTRY_WRITE_TICKS = 100;
const CLAUDE_SCOPE_CHECK_MS = 750;

export interface AgentAppPlaces {
  home: string;
  claudeConfigDir?: string;
  codexHome?: string;
  /** Windows' %APPDATA%, where it isn't `home\AppData\Roaming`. */
  appData?: string;
  /** Windows' %LOCALAPPDATA%, where it isn't `home\AppData\Local`. */
  localAppData?: string;
}

interface SignInRun {
  exited: Promise<number>;
}

export type LocalAppId = Extract<AgentAppId, 'claude-code' | 'codex'>;

/** What Onlook's own local server knows about the apps it signed in. */
export interface LocalSignIns {
  isApproved: (id: LocalAppId) => boolean;
  revoke: (id: LocalAppId) => void;
  expectConnect: (id: LocalAppId) => void;
}

export interface AgentAppHost {
  places: AgentAppPlaces;
  /** Undefined while hosted MCP is off. */
  hostedUrl: string | undefined;
  /** The local server's address with no token in it; undefined while it isn't listening. */
  localUrl: string | undefined;
  signIns: LocalSignIns;
  /** Whether Onlook can run this app's sign-in in a terminal of its own and answer it there. */
  hasTerminal: (id: LocalAppId) => boolean;
  find: (bin: 'claude' | 'codex' | 'agy') => string | undefined;
  /** False for a CLI that already failed to start this launch. */
  canRun: (bin: 'claude' | 'codex') => boolean;
  /** How Connect names a CLI it runs: its bare name when the login shell's PATH finds it, else its full path. */
  shownCommand: (bin: 'claude' | 'codex', args: readonly string[]) => string[];
  hasApp: (bundle: 'Antigravity.app') => boolean;
  run: (bin: 'claude' | 'codex', args: readonly string[]) => Promise<{ code: number; out: string }>;
  /** One per app: a new one ends the last. `answers`: Onlook answers the sign-in the CLI prints, so no browser opens. */
  startSignIn: (id: AgentAppId, bin: 'claude' | 'codex', args: readonly string[], options: { answers: boolean }) => SignInRun;
  stopSignIn: (id: AgentAppId) => void;
  isSigningIn: (id: AgentAppId) => boolean;
  open: (url: string) => Promise<boolean>;
  wait: (ms: number) => Promise<void>;
  records: string;
}

export function windowsAppData(places: AgentAppPlaces): { roaming: string; local: string } {
  return { roaming: places.appData ?? join(places.home, 'AppData', 'Roaming'), local: places.localAppData ?? join(places.home, 'AppData', 'Local') };
}

export function agentAppPaths(places: AgentAppPlaces, platform: NodeJS.Platform = hostPlatform()) {
  const claudeDir = places.claudeConfigDir ?? join(places.home, '.claude');
  const legacyClaudeJson = join(claudeDir, '.config.json');
  const gemini = join(places.home, '.gemini');
  return {
    claudeJson: existsSync(legacyClaudeJson) ? legacyClaudeJson : places.claudeConfigDir === undefined ? join(places.home, '.claude.json') : join(places.claudeConfigDir, '.claude.json'),
    claudeSettings: join(claudeDir, 'settings.json'),
    codexConfig: join(places.codexHome ?? join(places.home, '.codex'), 'config.toml'),
    desktopConfig: isWindows(platform)
      ? join(windowsAppData(places).roaming, 'Claude', 'claude_desktop_config.json')
      : join(places.home, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json'),
    antigravityServers: join(gemini, 'config', 'mcp_config.json'),
    antigravityApp: join(gemini, 'config', 'config.json'),
    antigravityCli: join(gemini, 'antigravity-cli', 'settings.json'),
    antigravityTokens: [join(gemini, 'antigravity', 'mcp_oauth_tokens.json'), join(gemini, 'antigravity-cli', 'mcp_oauth_tokens.json')],
  };
}

export function claudeConnectorLink(hostedUrl: string): string {
  return `${CLAUDE_CONNECTORS}?modal=add-custom-connector&connectorName=${encodeURIComponent(CONNECTOR_NAME)}&connectorUrl=${encodeURIComponent(hostedUrl)}`;
}

const LOCAL_URL = /^http:\/\/(?:127\.0\.0\.1|localhost):\d{1,5}\/mcp(?:\/[A-Za-z0-9_-]+)?$/;
export const HOSTED_ORIGIN = 'https://mcp.onlook.com';

const isLocalApp = (id: AgentAppId): id is LocalAppId => id === 'claude-code' || id === 'codex';

/** Claude Code and Codex reach the local server; Claude chat and an Antigravity set up before only the hosted one. */
function targetOf(host: Pick<AgentAppHost, 'hostedUrl' | 'localUrl'>, id: AgentAppId): string | undefined {
  return isLocalApp(id) ? host.localUrl : host.hostedUrl;
}

interface EntryFields {
  url?: unknown;
  args?: unknown;
}

function isOnOrigin(url: string, of: string | undefined): boolean {
  if (of === undefined) return false;
  try {
    return new URL(url).origin === new URL(of).origin;
  } catch {
    return false;
  }
}

const isHosted = (url: string, hostedUrl: string | undefined): boolean => isOnOrigin(url, hostedUrl) || isOnOrigin(url, HOSTED_ORIGIN);

type Judge = (fields: EntryFields, target: string | undefined, hostedUrl: string | undefined) => AgentAppEntry;

/** Any address Onlook ever wrote, local or hosted, other than `target` is an older setup of Onlook's. */
const judge: Judge = (fields, target, hostedUrl) => {
  if (typeof fields.url === 'string') {
    if (fields.url === target) return 'current';
    return LOCAL_URL.test(fields.url) || isHosted(fields.url, hostedUrl) ? 'stale' : 'foreign';
  }
  const last = Array.isArray(fields.args) ? fields.args.at(-1) : undefined;
  return typeof last === 'string' && basename(last) === BRIDGE_FILE ? 'stale' : 'foreign';
};

/** Antigravity reaches the local server only through Manual setup, which the person owns, so only a hosted address is Onlook's. */
const judgeHosted: Judge = (fields, target, hostedUrl) => {
  if (typeof fields.url !== 'string') return 'foreign';
  if (fields.url === target) return 'current';
  return isHosted(fields.url, hostedUrl) ? 'stale' : 'foreign';
};

function jsonFields(entry: JsonObject): EntryFields {
  return { url: entry['url'] ?? entry['serverUrl'], args: entry['args'] };
}

/** Check the home folder and Claude Code's known projects, not the rest of the disk. */
async function olderClaudeOverride(host: AgentAppHost, root: JsonObject, url: string, signal: AbortSignal): Promise<string | undefined> {
  const projects = child(root, 'projects');
  const folders = new Set([host.places.home, ...Object.keys(projects).filter(isAbsolute)]);
  for (const folder of folders) {
    if (signal.aborted) return undefined;
    const local = child(child(projects, folder), 'mcpServers')[SERVER_NAME];
    if (isJsonObject(local)) {
      if (judge(jsonFields(local), url, host.hostedUrl) === 'stale' && (await stat(folder).catch(() => undefined))?.isDirectory()) return folder;
      continue;
    }
    const shared = child((await readProjectMcp(join(folder, '.mcp.json'), signal)) ?? {}, 'mcpServers')[SERVER_NAME];
    if (isJsonObject(shared) && judge(jsonFields(shared), url, host.hostedUrl) === 'stale') return folder;
  }
  return undefined;
}

async function checkClaudeScopes(host: AgentAppHost, root: JsonObject, url: string): Promise<string | undefined> {
  const run = new AbortController();
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<undefined>((resolve) => {
    timeout = setTimeout(() => {
      resolve(undefined);
      run.abort();
    }, CLAUDE_SCOPE_CHECK_MS);
  });
  try {
    return await Promise.race([olderClaudeOverride(host, root, url, run.signal), deadline]);
  } finally {
    clearTimeout(timeout);
  }
}

interface JsonRead {
  entry: AgentAppEntry;
  root?: JsonObject;
  value?: unknown;
}

function readEntry(path: string, target: string | undefined, hostedUrl: string | undefined, judgeOf: Judge = judge): JsonRead {
  const read = readJsonObject(path);
  if (!read.ok) return { entry: 'unreadable' };
  const root = read.value ?? {};
  const servers = root['mcpServers'];
  const value = isJsonObject(servers) ? servers[SERVER_NAME] : undefined;
  if (value === undefined) return { entry: 'none', root };
  return { entry: isJsonObject(value) ? judgeOf(jsonFields(value), target, hostedUrl) : 'foreign', root, value };
}

/** The command line of an `onlook` entry that starts Onlook's old stdio bridge; another server under that name gives none. */
export function claudeCodeBridgeCommand(claudeJson: string): [string, ...string[]] | undefined {
  const { entry, value } = readEntry(claudeJson, undefined, undefined);
  if (entry !== 'stale' || !isJsonObject(value)) return undefined;
  const { command, args } = value;
  if (typeof command !== 'string' || !Array.isArray(args) || !args.every((arg): arg is string => typeof arg === 'string')) return undefined;
  return [command, ...args];
}

interface CodexTable {
  lines: string[];
  start: number;
  end: number;
  /** Includes every `[mcp_servers.onlook.*]` table under it. */
  blockEnd: number;
}

const CODEX_HEADER = /^\s*\[\s*mcp_servers\s*\.\s*(?:onlook|"onlook")\s*\]\s*(?:#.*)?$/;
const CODEX_SUB_HEADER = /^\s*\[\s*mcp_servers\s*\.\s*(?:onlook|"onlook")\s*\./;

function codexTable(text: string): CodexTable | undefined {
  const lines = text.split('\n');
  const start = lines.findIndex((line) => CODEX_HEADER.test(line));
  if (start === -1) return undefined;
  const next = (from: number): number => {
    const at = lines.slice(from).findIndex((line) => /^\s*\[/.test(line));
    return at === -1 ? lines.length : from + at;
  };
  const end = next(start + 1);
  let blockEnd = end;
  while (blockEnd < lines.length && CODEX_SUB_HEADER.test(lines[blockEnd]!)) blockEnd = next(blockEnd + 1);
  return { lines, start, end, blockEnd: blockEnd < lines.length ? beforeLeadingComments(lines, blockEnd) : blockEnd };
}

/** Comments just above a table belong to it; only the blank lines before them go with the table above. */
function beforeLeadingComments(lines: readonly string[], header: number): number {
  let at = header;
  while (at > 0 && /^\s*(#.*)?$/.test(lines[at - 1]!)) at--;
  while (at < header && lines[at]!.trim() === '') at++;
  return at;
}

function tomlValue(body: readonly string[], key: string): string | undefined {
  return body.map((line) => new RegExp(`^\\s*${key}\\s*=\\s*(.+?)\\s*(?:#.*)?$`).exec(line)?.[1]).find((value) => value !== undefined);
}

function tomlString(raw: string | undefined): string | undefined {
  return raw === undefined ? undefined : /^"([^"]*)"$/.exec(raw)?.[1];
}

function tomlStrings(raw: string | undefined): unknown {
  if (raw === undefined) return undefined;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return undefined;
  }
}

function codexEntry(text: string, target: string | undefined, hostedUrl: string | undefined): AgentAppEntry {
  const table = codexTable(text);
  if (table === undefined) return 'none';
  const body = table.lines.slice(table.start + 1, table.end);
  const url = tomlString(tomlValue(body, 'url'));
  return judge(url !== undefined ? { url } : { args: tomlStrings(tomlValue(body, 'args')) }, target, hostedUrl);
}

const ONLOOK_KEY = /(?:^|[[.{,\s])\s*(?:onlook|"onlook"|'onlook')\s*[\].=]/;
const ONLOOK_HTTP_HEADER = /^\s*\[\s*mcp_servers\s*\.\s*(?:onlook|"onlook")\s*(?:\]|\.\s*(?:http_headers|env_http_headers|oauth|tools)\b)/;
const STDIO_KEY = /^\s*(["']?)(?:command|args|env|env_vars|cwd)\1\s*[=.]/;
const URL_KEY = /^\s*(["']?)url\1\s*=/;

/** Drops a comment, and the text of every quoted string but `onlook` itself, so a key is all that can match. */
function keyText(line: string): string {
  let out = '';
  for (let at = 0; at < line.length;) {
    const char = line[at]!;
    if (char === '#') break;
    if (char !== '"' && char !== "'") {
      out += char;
      at += 1;
      continue;
    }
    let end = at + 1;
    while (end < line.length && line[end] !== char) end += char === '"' && line[end] === '\\' ? 2 : 1;
    out += line.slice(at + 1, end) === 'onlook' ? `${char}onlook${char}` : char + char;
    at = end + 1;
  }
  return out;
}

/** Sure only of the table `codex mcp add` writes: any other form of an `onlook` key reads `unknown`. */
export function codexOnlookTransport(text: string): 'none' | 'http' | 'stdio' | 'unknown' {
  const lines = text.replace(/^\uFEFF/, '').split('\n');
  const mentions = lines.map(keyText).filter((line) => ONLOOK_KEY.test(line));
  if (mentions.length === 0) return 'none';
  const table = codexTable(lines.join('\n'));
  if (table === undefined) return 'unknown';
  const body = table.lines.slice(table.start + 1, table.end);
  if (body.some((line) => STDIO_KEY.test(line))) return 'stdio';
  if (mentions.some((line) => !ONLOOK_HTTP_HEADER.test(line))) return 'unknown';
  return body.some((line) => URL_KEY.test(line)) ? 'http' : 'unknown';
}

function codexBlock(text: string): string | undefined {
  const table = codexTable(text);
  return table === undefined ? undefined : table.lines.slice(table.start, table.blockEnd).join('\n');
}

function hasCodexApproval(text: string): boolean {
  const table = codexTable(text);
  return table !== undefined && table.lines.slice(table.start + 1, table.end).some((line) => line.trim() === CODEX_APPROVAL_LINE);
}

const APPROVAL_KEY = /^\s*default_tools_approval_mode\s*=/;

function withCodexApproval(text: string): { text: string; previous: string | undefined } | undefined {
  const table = codexTable(text);
  if (table === undefined) return undefined;
  const lines = [...table.lines];
  const at = lines.slice(table.start + 1, table.end).findIndex((line) => APPROVAL_KEY.test(line));
  if (at === -1) {
    lines.splice(table.start + 1, 0, CODEX_APPROVAL_LINE);
    return { text: lines.join('\n'), previous: undefined };
  }
  const previous = lines[table.start + 1 + at];
  lines[table.start + 1 + at] = CODEX_APPROVAL_LINE;
  return { text: lines.join('\n'), previous };
}

function withoutCodexApproval(text: string, previous: string | undefined): string {
  const table = codexTable(text);
  if (table === undefined) return text;
  const lines = [...table.lines];
  const at = lines.slice(table.start + 1, table.end).findIndex((line) => line.trim() === CODEX_APPROVAL_LINE);
  if (at === -1) return text;
  if (previous === undefined) lines.splice(table.start + 1 + at, 1);
  else lines[table.start + 1 + at] = previous;
  return lines.join('\n');
}

type CodexText = { ok: true; text: string } | { ok: false };

function readCodex(path: string): CodexText {
  try {
    return { ok: true, text: readFileSync(path, 'utf8') };
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? { ok: true, text: '' } : { ok: false };
  }
}

type ListEdit = { path: string; at: readonly string[] };
type AddedRule = ListEdit & { item: string };

/** What Onlook changed beyond its own entry, so Remove takes back that and nothing else. */
interface AppRecord {
  replaced?: { json: unknown } | { toml: string };
  rules?: AddedRule[];
  connector?: 'added' | 'heard';
  connectorUrl?: string;
}

function without(key: keyof AppRecord): (record: AppRecord) => AppRecord {
  return (record) => {
    const next = { ...record };
    delete next[key];
    return next;
  };
}

const dropReplaced = without('replaced');
const dropRules = without('rules');
const dropConnector = (record: AppRecord): AppRecord => without('connectorUrl')(without('connector')(record));

type Records = Pick<AgentAppHost, 'records'>;

const recordPath = (host: Records, id: AgentAppId): string => join(host.records, `${id}.json`);

function readRecord(host: Records, id: AgentAppId): AppRecord {
  const read = readJsonObject(recordPath(host, id));
  return read.ok && read.value !== undefined ? (read.value as AppRecord) : {};
}

function writeRecord(host: Records, id: AgentAppId, record: AppRecord): void {
  const path = recordPath(host, id);
  const kept: JsonObject = {
    ...(record.replaced === undefined ? {} : { replaced: record.replaced }),
    ...(record.rules === undefined || record.rules.length === 0 ? {} : { rules: record.rules }),
    ...(record.connector === undefined ? {} : { connector: record.connector }),
    ...(record.connector === undefined || record.connectorUrl === undefined ? {} : { connectorUrl: record.connectorUrl }),
  };
  if (Object.keys(kept).length === 0) rmSync(path, { force: true });
  else writeJsonObject(path, kept, { secret: true });
}

function updateRecord(host: Records, id: AgentAppId, change: (record: AppRecord) => AppRecord): void {
  writeRecord(host, id, change(readRecord(host, id)));
}

function noteRules(host: AgentAppHost, id: AgentAppId, added: readonly AddedRule[]): void {
  if (added.length === 0) return;
  updateRecord(host, id, (record) => {
    const rules = record.rules ?? [];
    const fresh = added.filter((rule) => !rules.some((known) => known.path === rule.path && known.item === rule.item));
    return { ...record, rules: [...rules, ...fresh] };
  });
}

export function noteClaudeConnectorHeard(host: Records, url: string | undefined): void {
  const record = readRecord(host, 'claude-desktop');
  if (record.connector === 'heard' && record.connectorUrl === url) return;
  updateRecord(host, 'claude-desktop', (kept) => ({ ...kept, connector: 'heard', ...(url === undefined ? {} : { connectorUrl: url }) }));
}

/** A record from before the address was kept reads as the current address. */
function claudeConnectorEntry(host: AgentAppHost): AgentAppEntry | undefined {
  const record = readRecord(host, 'claude-desktop');
  if (host.hostedUrl === undefined || record.connector === undefined) return undefined;
  return record.connectorUrl === undefined || record.connectorUrl === host.hostedUrl ? 'current' : 'stale';
}

function desktopBridgeEntry(host: AgentAppHost): AgentAppEntry {
  return readEntry(agentAppPaths(host.places).desktopConfig, host.hostedUrl, host.hostedUrl).entry === 'stale' ? 'stale' : 'none';
}

function entryFor(host: AgentAppHost, id: AgentAppId): AgentAppEntry {
  const paths = agentAppPaths(host.places);
  switch (id) {
    case 'claude-code':
      return readEntry(paths.claudeJson, host.localUrl, host.hostedUrl).entry;
    case 'codex': {
      const read = readCodex(paths.codexConfig);
      return read.ok ? codexEntry(read.text, host.localUrl, host.hostedUrl) : 'unreadable';
    }
    case 'claude-desktop':
      return claudeConnectorEntry(host) ?? desktopBridgeEntry(host);
    case 'antigravity':
      return readEntry(paths.antigravityServers, host.hostedUrl, host.hostedUrl, judgeHosted).entry;
  }
}

function isInstalled(host: AgentAppHost, id: AgentAppId): boolean {
  switch (id) {
    case 'claude-code':
      return host.find('claude') !== undefined;
    case 'codex':
      return host.find('codex') !== undefined;
    case 'claude-desktop':
      return true;
    case 'antigravity':
      return host.hasApp('Antigravity.app') || host.find('agy') !== undefined;
  }
}

/** Installed, but a copy Onlook does not start: it reads and writes the app's files itself instead. */
const isUnrunnable = (host: Pick<AgentAppHost, 'find' | 'canRun'>, bin: 'claude' | 'codex'): boolean => host.find(bin) !== undefined && !host.canRun(bin);

/** Antigravity signs in only from its own MCP servers list; Claude Code's sign-in needs a terminal Onlook answers. */
function canSignIn(host: AgentAppHost, id: AgentAppId): boolean {
  if (id === 'claude-code') return host.hasTerminal('claude-code');
  if (id === 'codex') return !isUnrunnable(host, 'codex');
  return id !== 'antigravity';
}

const removesThroughCli = (id: AgentAppId): boolean => id === 'claude-code' || id === 'codex';

/** Antigravity gets no new setup; one Onlook made before can still be removed. */
const canConnect = (id: AgentAppId): boolean => id !== 'antigravity';

const claudeAdd = (url: string): string[] => ['mcp', 'add', '--scope', 'user', '--transport', 'http', SERVER_NAME, url];
const codexAdd = (url: string): string[] => ['mcp', 'add', SERVER_NAME, '--url', url];

function shownPath(places: AgentAppPlaces, path: string): string {
  return path.startsWith(places.home + sep) ? `~${path.slice(places.home.length)}` : path;
}

const shellWord = (word: string): string => (/^[\w@%+=:,./~-]+$/.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`);

function connectPlan(host: AgentAppHost, id: AgentAppId): AgentAppConnectPlan | undefined {
  const url = targetOf(host, id);
  if (url === undefined) return undefined;
  const paths = agentAppPaths(host.places);
  const command = (bin: 'claude' | 'codex', args: readonly string[]): string => host.shownCommand(bin, args).map(shellWord).join(' ');
  switch (id) {
    case 'claude-code':
      return { command: command('claude', claudeAdd(url)), files: [shownPath(host.places, paths.claudeSettings)], ...(host.hasTerminal('claude-code') ? { after: 'signs-in' as const } : {}) };
    case 'codex':
      if (isUnrunnable(host, 'codex')) return { files: [shownPath(host.places, paths.codexConfig)] };
      return { command: command('codex', codexAdd(url)), files: [shownPath(host.places, paths.codexConfig)], after: 'opens-browser' };
    case 'claude-desktop':
    case 'antigravity':
      return undefined;
  }
}

export function agentAppRow(host: AgentAppHost, id: AgentAppId): AgentAppRow {
  const installed = isInstalled(host, id);
  const blocker = !installed ? 'not-installed' : targetOf(host, id) === undefined ? 'no-server' : undefined;
  const plan = connectPlan(host, id);
  return {
    id,
    isInstalled: installed,
    entry: entryFor(host, id),
    ...(blocker === undefined ? {} : { blocker }),
    ...(canSignIn(host, id) ? {} : { canSignIn: false }),
    ...(!installed && removesThroughCli(id) ? { canRemove: false } : {}),
    ...(canConnect(id) ? {} : { canConnect: false }),
    ...(plan === undefined ? {} : { connects: plan }),
  };
}

const isOurs = (entry: AgentAppEntry): boolean => entry === 'current' || entry === 'stale';

function failed(host: AgentAppHost, id: AgentAppId, failure: AgentAppFailure): AgentAppResult {
  return { ok: false, failure, row: agentAppRow(host, id) };
}

function done(host: AgentAppHost, id: AgentAppId): AgentAppResult {
  const row = agentAppRow(host, id);
  return row.entry === 'current' ? { ok: true, row } : { ok: false, failure: 'not-kept', row };
}

async function guarded(host: AgentAppHost, id: AgentAppId, work: () => Promise<AgentAppResult> | AgentAppResult): Promise<AgentAppResult> {
  try {
    return await work();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return failed(host, id, code === 'EACCES' || code === 'EPERM' || code === 'EROFS' ? 'permission' : 'not-kept');
  }
}

function editJsonEntry(path: string, root: JsonObject, entry: unknown): void {
  const servers = { ...child(root, 'mcpServers') };
  if (entry === undefined) delete servers[SERVER_NAME];
  else servers[SERVER_NAME] = entry;
  writeJsonObject(path, { ...root, mcpServers: servers }, { secret: false });
}

/** An unreadable file stops the change before anything is written. */
function editLists(edits: readonly ListEdit[], item: string, present: boolean): AddedRule[] | undefined {
  const reads = edits.map((edit) => ({ edit, read: readJsonObject(edit.path) }));
  if (reads.some(({ read }) => !read.ok)) return undefined;
  const changed: AddedRule[] = [];
  for (const { edit, read } of reads) {
    if (!read.ok) continue;
    const next = editList(read.value ?? {}, edit.at, item, present);
    if (next === undefined) continue;
    writeJsonObject(edit.path, next, { secret: false });
    changed.push({ path: edit.path, at: edit.at, item });
  }
  return changed;
}

const LOGIN = ['mcp', 'login', SERVER_NAME] as const;
const ANSWERED_LOGIN = [...LOGIN, '--no-browser'] as const;

/** Onlook answers the sign-in the CLI prints; without a terminal of its own, Codex's opens a browser tab, and its first sign-in is approved since the press was the consent. */
function startLocalSignIn(host: AgentAppHost, id: LocalAppId): void {
  const bin = id === 'codex' ? 'codex' : 'claude';
  if (host.hasTerminal(id)) {
    host.startSignIn(id, bin, ANSWERED_LOGIN, { answers: true });
    return;
  }
  if (id !== 'codex') return;
  host.signIns.expectConnect(id);
  host.startSignIn(id, bin, LOGIN, { answers: false });
}

async function connectClaudeCode(host: AgentAppHost, url: string, replace: boolean): Promise<AgentAppResult> {
  const paths = agentAppPaths(host.places);
  const before = readEntry(paths.claudeJson, url, host.hostedUrl);
  if (before.root === undefined) return failed(host, 'claude-code', 'unreadable');
  if (before.entry === 'foreign' && !replace) return failed(host, 'claude-code', 'foreign');
  const conflict = await checkClaudeScopes(host, before.root, url);
  const { entry, value } = readEntry(paths.claudeJson, url, host.hostedUrl);
  if (entry === 'unreadable') return failed(host, 'claude-code', 'unreadable');
  if (entry === 'foreign' && !replace) return failed(host, 'claude-code', 'foreign');
  if (conflict !== undefined) return { ok: false, failure: 'scope-conflict', row: { ...agentAppRow(host, 'claude-code'), scopeConflictFolder: shownPath(host.places, conflict) } };
  if (readJsonObject(paths.claudeSettings).ok === false) return failed(host, 'claude-code', 'unreadable');
  if (entry !== 'current') {
    if (entry === 'foreign') updateRecord(host, 'claude-code', (record) => ({ ...record, replaced: { json: value } }));
    if (entry !== 'none') await host.run('claude', ['mcp', 'remove', '--scope', 'user', SERVER_NAME]);
    const added = await host.run('claude', claudeAdd(url));
    if (added.code !== 0) {
      if (entry === 'foreign') await restoreClaudeCode(host);
      return failed(host, 'claude-code', 'cli-failed');
    }
  }
  const undoAdd = async (): Promise<void> => {
    if (entry === 'current') return;
    await host.run('claude', ['mcp', 'remove', '--scope', 'user', SERVER_NAME]);
    if (entry === 'foreign') await restoreClaudeCode(host);
  };
  let rules: AddedRule[] | undefined;
  try {
    rules = editLists([{ path: paths.claudeSettings, at: ['permissions', 'allow'] }], CLAUDE_CODE_ALLOW, true);
  } catch (error) {
    await undoAdd();
    throw error;
  }
  if (rules === undefined) {
    await undoAdd();
    return failed(host, 'claude-code', 'unreadable');
  }
  noteRules(host, 'claude-code', rules);
  const result = done(host, 'claude-code');
  if (result.ok && (entry !== 'current' || !host.signIns.isApproved('claude-code')) && host.hasTerminal('claude-code')) startLocalSignIn(host, 'claude-code');
  return result;
}

async function restoreClaudeCode(host: AgentAppHost): Promise<boolean> {
  const replaced = readRecord(host, 'claude-code').replaced;
  if (replaced === undefined || !('json' in replaced)) return true;
  const restored = await host.run('claude', ['mcp', 'add-json', '--scope', 'user', SERVER_NAME, JSON.stringify(replaced.json)]);
  if (restored.code !== 0) return false;
  updateRecord(host, 'claude-code', dropReplaced);
  return true;
}

/** The direct write and Remove edit only the contiguous `onlook` block, so any `onlook` key elsewhere leaves the file to Codex. */
function isDirectlyEditable(text: string): boolean {
  if (codexOnlookTransport(text) === 'unknown') return false;
  const table = codexTable(text);
  return table === undefined || !table.lines.some((line, at) => (at < table.start || at >= table.blockEnd) && ONLOOK_KEY.test(keyText(line)));
}

/** The table `codex mcp add --url` writes, in place of any `onlook` table already there. */
function withCodexEntry(text: string, url: string): string {
  const table = codexTable(text);
  const rest = table === undefined ? text : [...table.lines.slice(0, table.start), ...table.lines.slice(table.blockEnd)].join('\n');
  const kept = rest === '' || rest.endsWith('\n') ? rest : `${rest}\n`;
  return `${kept}${kept === '' ? '' : '\n'}[mcp_servers.${SERVER_NAME}]\nurl = ${JSON.stringify(url)}\n`;
}

function withoutCodexEntry(text: string): string {
  const table = codexTable(text);
  return table === undefined ? text : [...table.lines.slice(0, table.start), ...table.lines.slice(table.blockEnd)].join('\n');
}

function restoreCodex(host: AgentAppHost, path: string): void {
  const replaced = readRecord(host, 'codex').replaced;
  if (replaced === undefined || !('toml' in replaced)) return;
  const now = readCodex(path);
  if (!now.ok) throw Object.assign(new Error('codex config unreadable'), { code: 'EIO' });
  if (codexTable(now.text) === undefined) {
    const text = now.text === '' || now.text.endsWith('\n') ? now.text : `${now.text}\n`;
    writeText(path, `${text}${text === '' ? '' : '\n'}${replaced.toml.replace(/\n*$/, '\n')}`, { secret: false });
  }
  updateRecord(host, 'codex', dropReplaced);
}

/** `codex mcp add` holds until the browser answers its sign-in, so this waits only for the entry. */
async function entryWritten(host: AgentAppHost, isWritten: () => boolean, exited: Promise<number>): Promise<boolean> {
  let ended = false;
  void exited.then(() => {
    ended = true;
  });
  for (let tick = 0; tick < ENTRY_WRITE_TICKS; tick++) {
    if (isWritten()) return true;
    if (ended) return false;
    await Promise.race([exited, host.wait(ENTRY_WRITE_TICK_MS)]);
  }
  return isWritten();
}

/** `codex mcp add` holds until the browser answers its sign-in, so this waits only for the entry; false when the entry was never written. */
async function addThroughCodex(host: AgentAppHost, path: string, url: string, entry: AgentAppEntry): Promise<boolean> {
  if (entry !== 'none' && (await host.run('codex', ['mcp', 'remove', SERVER_NAME])).code !== 0) return false;
  host.signIns.expectConnect('codex');
  const adding = host.startSignIn('codex', 'codex', codexAdd(url), { answers: false });
  const isWritten = (): boolean => {
    const now = readCodex(path);
    return now.ok && codexEntry(now.text, url, host.hostedUrl) === 'current';
  };
  if (await entryWritten(host, isWritten, adding.exited)) return true;
  host.stopSignIn('codex');
  return false;
}

/** Where Onlook can't start Codex, it writes the entry `codex mcp add` would, and Codex signs in the first time it uses Onlook. */
async function connectCodex(host: AgentAppHost, url: string, replace: boolean): Promise<AgentAppResult> {
  const path = agentAppPaths(host.places).codexConfig;
  const before = readCodex(path);
  if (!before.ok) return failed(host, 'codex', 'unreadable');
  const entry = codexEntry(before.text, url, host.hostedUrl);
  if (entry === 'foreign' && !replace) return failed(host, 'codex', 'foreign');
  if (entry === 'current' && hasCodexApproval(before.text)) return done(host, 'codex');
  if (entry !== 'current') {
    const block = entry === 'foreign' ? codexBlock(before.text) : undefined;
    if (block !== undefined) updateRecord(host, 'codex', (record) => ({ ...record, replaced: { toml: block } }));
    const isAdded = host.canRun('codex') && (await addThroughCodex(host, path, url, entry));
    if (!isAdded && host.canRun('codex')) {
      if (block !== undefined) restoreCodex(host, path);
      return failed(host, 'codex', 'cli-failed');
    }
    if (!isAdded) {
      const now = readCodex(path);
      if (!now.ok) return failed(host, 'codex', 'unreadable');
      if (!isDirectlyEditable(now.text)) return failed(host, 'codex', 'cli-failed');
      host.signIns.expectConnect('codex');
      writeText(path, withCodexEntry(now.text, url), { secret: false });
    }
  }
  const written = readCodex(path);
  const approved = written.ok ? withCodexApproval(written.text) : undefined;
  if (!written.ok || approved === undefined) return failed(host, 'codex', 'not-kept');
  writeText(path, approved.text, { secret: false });
  const isReadBack = !host.canRun('codex') || (await host.run('codex', ['mcp', 'get', SERVER_NAME, '--json'])).code === 0;
  if (!isReadBack && host.canRun('codex')) {
    const now = readCodex(path);
    if (now.ok) writeText(path, withoutCodexApproval(now.text, approved.previous), { secret: false });
    return failed(host, 'codex', 'cli-failed');
  }
  return done(host, 'codex');
}

/** A desktop file that does not parse is left as it is: the connector does not need it. */
function clearDesktopBridge(host: AgentAppHost): void {
  const path = agentAppPaths(host.places).desktopConfig;
  const { entry, root } = readEntry(path, host.hostedUrl, host.hostedUrl);
  if (entry === 'unreadable' || root === undefined) return;
  const replaced = readRecord(host, 'claude-desktop').replaced;
  const restore = replaced !== undefined && 'json' in replaced ? replaced.json : undefined;
  if (entry === 'stale' || (entry === 'none' && restore !== undefined)) editJsonEntry(path, root, restore);
  updateRecord(host, 'claude-desktop', dropReplaced);
}

/** Claude refuses a second connector at an address it already has, so once Onlook has asked for one it opens the list. */
async function connectClaudeChat(host: AgentAppHost, url: string): Promise<AgentAppResult> {
  clearDesktopBridge(host);
  const isAsked = claudeConnectorEntry(host) === 'current';
  if (!(await host.open(isAsked ? CLAUDE_CONNECTORS : claudeConnectorLink(url)))) return failed(host, 'claude-desktop', 'not-kept');
  if (!isAsked) updateRecord(host, 'claude-desktop', (record) => ({ ...record, connector: 'added', connectorUrl: url }));
  return done(host, 'claude-desktop');
}


export async function connectAgentApp(host: AgentAppHost, request: AgentAppConnectRequest): Promise<AgentAppResult> {
  const { id } = request;
  if (!canConnect(id)) return failed(host, id, 'not-kept');
  if (!isInstalled(host, id)) return failed(host, id, 'not-installed');
  const url = targetOf(host, id);
  if (url === undefined) return failed(host, id, 'no-server');
  const replace = request.replace === true;
  return guarded(host, id, () => {
    switch (id) {
      case 'claude-code':
        return connectClaudeCode(host, url, replace);
      case 'codex':
        return connectCodex(host, url, replace);
      case 'claude-desktop':
        return connectClaudeChat(host, url);
      case 'antigravity':
        return failed(host, id, 'not-kept');
    }
  });
}

export async function signInAgentApp(host: AgentAppHost, id: AgentAppId): Promise<AgentAppResult> {
  if (targetOf(host, id) === undefined) return failed(host, id, 'no-server');
  if (entryFor(host, id) !== 'current') return failed(host, id, 'not-kept');
  if (id === 'antigravity' || !canSignIn(host, id)) return failed(host, id, 'cli-failed');
  if (id === 'claude-desktop') return (await host.open(CLAUDE_CONNECTORS)) ? done(host, id) : failed(host, id, 'not-kept');
  if (host.find(id === 'codex' ? 'codex' : 'claude') === undefined) return failed(host, id, 'not-installed');
  if (id === 'codex') await host.run('codex', ['mcp', 'logout', SERVER_NAME]);
  if (id === 'codex' && !host.canRun('codex')) {
    host.signIns.expectConnect('codex');
    return done(host, id);
  }
  startLocalSignIn(host, id);
  return done(host, id);
}

const CLAUDE_STATUS = /^\s*Status:\s*(.*)$/m;

export function claudeSignIn(out: string): AgentAppSignIn {
  const status = CLAUDE_STATUS.exec(out)?.[1] ?? '';
  if (/\bConnected\b/.test(status)) return 'signed-in';
  return /needs authentication/i.test(status) ? 'signed-out' : 'unknown';
}

export function codexSignIn(listJson: string): AgentAppSignIn {
  let servers: unknown;
  try {
    servers = JSON.parse(listJson);
  } catch {
    return 'unknown';
  }
  if (!Array.isArray(servers)) return 'unknown';
  const server: unknown = servers.find((item) => isJsonObject(item) && item['name'] === SERVER_NAME);
  const status = isJsonObject(server) ? server['auth_status'] : undefined;
  return status === 'o_auth' ? 'signed-in' : status === 'not_logged_in' ? 'signed-out' : 'unknown';
}

function antigravityToken(path: string, hostedUrl: string, now: number): AgentAppSignIn {
  const read = readJsonObject(path);
  if (!read.ok) return 'unknown';
  const stored = read.value?.[hostedUrl];
  const token = isJsonObject(stored) ? stored['token'] : undefined;
  if (!isJsonObject(token)) return 'signed-out';
  if (typeof token['refresh_token'] === 'string' && token['refresh_token'] !== '') return 'signed-in';
  const expiry = typeof token['expiry'] === 'string' ? Date.parse(token['expiry']) : Number.NaN;
  return typeof token['access_token'] === 'string' && (Number.isNaN(expiry) || expiry > now) ? 'signed-in' : 'signed-out';
}

function antigravitySignIn(paths: readonly string[], hostedUrl: string, now: number): AgentAppSignIn {
  const answers = paths.map((path) => antigravityToken(path, hostedUrl, now));
  if (answers.includes('signed-in')) return 'signed-in';
  return answers.includes('unknown') ? 'unknown' : 'signed-out';
}

/** For Claude Code and Codex, Onlook's own approval comes first: the app's check reads only the token it holds, which outlives a Remove here. */
export async function checkAgentApp(host: AgentAppHost, id: AgentAppId, now = Date.now()): Promise<AgentAppSignIn> {
  const url = targetOf(host, id);
  if (url === undefined || entryFor(host, id) !== 'current') return 'signed-out';
  if (host.isSigningIn(id)) return 'pending';
  if (isLocalApp(id) && !host.signIns.isApproved(id)) return 'signed-out';
  switch (id) {
    case 'claude-code':
      return claudeSignIn((await host.run('claude', ['mcp', 'get', SERVER_NAME])).out);
    case 'codex': {
      if (isUnrunnable(host, 'codex')) return 'signed-in';
      const read = await host.run('codex', ['mcp', 'list', '--json']);
      if (read.code === 0) return codexSignIn(read.out);
      return isUnrunnable(host, 'codex') ? 'signed-in' : 'unknown';
    }
    case 'claude-desktop':
      return readRecord(host, 'claude-desktop').connector === 'heard' ? 'signed-in' : 'signed-out';
    case 'antigravity':
      return antigravitySignIn(agentAppPaths(host.places).antigravityTokens, url, now);
  }
}

function removed(host: AgentAppHost, id: AgentAppId): AgentAppResult {
  const row = agentAppRow(host, id);
  return isOurs(row.entry) ? { ok: false, failure: 'not-kept', row } : { ok: true, row };
}

type StoreRead = { path: string; value: JsonObject | undefined };

function readAntigravityStores(host: AgentAppHost): StoreRead[] | undefined {
  const reads = agentAppPaths(host.places).antigravityTokens.map((path) => ({ path, read: readJsonObject(path) }));
  const stores: StoreRead[] = [];
  for (const { path, read } of reads) {
    if (!read.ok) return undefined;
    stores.push({ path, value: read.value });
  }
  return stores;
}

/** Antigravity has no command that signs out of a server. */
function forgetAntigravitySignIns(stores: readonly StoreRead[], url: string): void {
  for (const { path, value } of stores) {
    if (value === undefined || !(url in value)) continue;
    const rest = { ...value };
    delete rest[url];
    writeJsonObject(path, rest, { secret: false });
  }
}

/** Every file Remove will write is read first, so one that does not parse changes nothing. */
function removeAntigravity(host: AgentAppHost, entry: AgentAppEntry, replaced: AppRecord['replaced']): boolean {
  const path = agentAppPaths(host.places).antigravityServers;
  const { entry: now, root } = readEntry(path, host.hostedUrl, host.hostedUrl, judgeHosted);
  const url = host.hostedUrl;
  const stores = entry === 'current' && url !== undefined ? readAntigravityStores(host) : [];
  if (now === 'unreadable' || root === undefined || stores === undefined) return false;
  const restore = replaced !== undefined && 'json' in replaced ? replaced.json : undefined;
  if (isOurs(now) || (now === 'none' && restore !== undefined)) editJsonEntry(path, root, restore);
  if (url !== undefined) forgetAntigravitySignIns(stores, url);
  updateRecord(host, 'antigravity', dropReplaced);
  return true;
}

function removeRules(host: AgentAppHost, id: AgentAppId, rules: readonly AddedRule[]): boolean {
  for (const rule of rules) {
    if (editLists([rule], rule.item, false) === undefined) return false;
  }
  updateRecord(host, id, dropRules);
  return true;
}

const isSignedIn = async (host: AgentAppHost, id: AgentAppId): Promise<boolean> => (await checkAgentApp(host, id)) === 'signed-in';

/** Claude's connector is taken out by the person, on the page Remove opens. */
export async function removeAgentApp(host: AgentAppHost, id: AgentAppId, options: { wasRevoked?: boolean } = {}): Promise<AgentAppResult> {
  const entry = entryFor(host, id);
  if (entry === 'unreadable') return failed(host, id, 'unreadable');
  const record = readRecord(host, id);
  const rules = record.rules ?? [];
  if (rules.some((rule) => !readJsonObject(rule.path).ok)) return failed(host, id, 'unreadable');
  return guarded(host, id, async () => {
    host.stopSignIn(id);
    if (entry === 'foreign') return removeRules(host, id, rules) ? { ok: true, row: agentAppRow(host, id) } : failed(host, id, 'unreadable');
    switch (id) {
      case 'claude-code': {
        if (isOurs(entry) || record.replaced !== undefined) {
          if (host.find('claude') === undefined) return failed(host, id, 'not-installed');
          if (entry === 'current' && (await isSignedIn(host, id)) && (await host.run('claude', ['mcp', 'logout', SERVER_NAME])).code !== 0) return failed(host, id, 'cli-failed');
          if (isOurs(entry) && (await host.run('claude', ['mcp', 'remove', '--scope', 'user', SERVER_NAME])).code !== 0) return failed(host, id, 'cli-failed');
          if (!(await restoreClaudeCode(host))) return failed(host, id, 'cli-failed');
        }
        host.signIns.revoke(id);
        break;
      }
      case 'codex': {
        if (isOurs(entry)) {
          if (host.find('codex') === undefined) return failed(host, id, 'not-installed');
          if (entry === 'current' && host.canRun('codex')) await host.run('codex', ['mcp', 'logout', SERVER_NAME]);
          const isRemoved = host.canRun('codex') && (await host.run('codex', ['mcp', 'remove', SERVER_NAME])).code === 0;
          if (!isRemoved && host.canRun('codex')) return failed(host, id, 'cli-failed');
          if (!isRemoved) {
            const path = agentAppPaths(host.places).codexConfig;
            const now = readCodex(path);
            if (!now.ok) return failed(host, id, 'unreadable');
            if (!isDirectlyEditable(now.text)) return failed(host, id, 'cli-failed');
            writeText(path, withoutCodexEntry(now.text), { secret: false });
          }
        }
        restoreCodex(host, agentAppPaths(host.places).codexConfig);
        host.signIns.revoke(id);
        break;
      }
      case 'claude-desktop':
        clearDesktopBridge(host);
        updateRecord(host, id, dropConnector);
        if (record.connector !== undefined || entry === 'none' || options.wasRevoked === true) await host.open(CLAUDE_CONNECTORS);
        break;
      case 'antigravity':
        if (!removeAntigravity(host, entry, record.replaced)) return failed(host, id, 'unreadable');
        break;
    }
    if (!removeRules(host, id, rules)) return failed(host, id, 'unreadable');
    return removed(host, id);
  });
}
