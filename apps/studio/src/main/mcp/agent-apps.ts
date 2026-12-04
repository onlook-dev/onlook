import { chmodSync, existsSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { AgentAppConnectRequest, AgentAppEntry, AgentAppFailure, AgentAppId, AgentAppResult, AgentAppRow } from '@studio/events';
import { child, editList, isJsonObject, readJsonObject, writeJsonObject, writeTarget, writeText, type JsonObject } from './agent-app-files.js';
import type { McpConnectionFile } from './server.js';

const SERVER_NAME = 'onlook';
export const CLAUDE_CODE_ALLOW = 'mcp__onlook';
export const ANTIGRAVITY_ALLOW = 'mcp(onlook/*)';
export const CODEX_APPROVAL_LINE = 'default_tools_approval_mode = "approve"';

export interface AgentAppPlaces {
  home: string;
  /** The person's own `CLAUDE_CONFIG_DIR`, never the one Onlook names for its own agent. */
  claudeConfigDir?: string;
  codexHome?: string;
}

/** What makes an entry this install's, whether or not its server runs this launch. */
interface AgentAppOwnership {
  token: string | undefined;
  bridge: string;
}

export interface AgentAppHost {
  places: AgentAppPlaces;
  find: (bin: 'claude' | 'codex' | 'agy') => string | undefined;
  hasApp: (bundle: 'Claude.app' | 'Antigravity.app') => boolean;
  run: (bin: string, args: readonly string[]) => Promise<{ code: number }>;
  /** This launch's running server; undefined when it did not start, whatever an earlier launch left on disk. */
  connection: () => McpConnectionFile | undefined;
  ownership: () => AgentAppOwnership;
  /** Where Onlook keeps, per app, the entry it replaced and the allow rules it added. */
  records: string;
}

export function agentAppPaths(places: AgentAppPlaces) {
  const claudeDir = places.claudeConfigDir ?? join(places.home, '.claude');
  const legacyClaudeJson = join(claudeDir, '.config.json');
  const gemini = join(places.home, '.gemini');
  return {
    claudeJson: existsSync(legacyClaudeJson) ? legacyClaudeJson : places.claudeConfigDir === undefined ? join(places.home, '.claude.json') : join(places.claudeConfigDir, '.claude.json'),
    claudeSettings: join(claudeDir, 'settings.json'),
    codexConfig: join(places.codexHome ?? join(places.home, '.codex'), 'config.toml'),
    desktopConfig: join(places.home, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json'),
    antigravityServers: join(gemini, 'config', 'mcp_config.json'),
    antigravityApp: join(gemini, 'config', 'config.json'),
    antigravityCli: join(gemini, 'antigravity-cli', 'settings.json'),
  };
}

const ONLOOK_URL = /^http:\/\/(?:127\.0\.0\.1|localhost):\d{1,5}\/mcp\/([A-Za-z0-9_-]+)$/;

interface EntryFields {
  url?: unknown;
  command?: unknown;
  args?: unknown;
}

function judge(fields: EntryFields, host: AgentAppHost): AgentAppEntry {
  const connection = host.connection();
  const { token, bridge } = host.ownership();
  if (typeof fields.url === 'string') {
    if (connection !== undefined && fields.url === connection.tokenUrl) return 'current';
    const found = ONLOOK_URL.exec(fields.url)?.[1];
    return token !== undefined && found === token ? 'stale' : 'foreign';
  }
  const args = Array.isArray(fields.args) ? fields.args : [];
  if (args.at(-1) !== bridge) return 'foreign';
  const stdio = connection?.stdio;
  const same = stdio !== undefined && fields.command === stdio.command && args.length === stdio.args.length && args.every((arg, index) => arg === stdio.args[index]);
  return same ? 'current' : 'stale';
}

function jsonFields(entry: JsonObject): EntryFields {
  return { url: entry['url'] ?? entry['serverUrl'], command: entry['command'], args: entry['args'] };
}

interface JsonRead {
  entry: AgentAppEntry;
  root?: JsonObject;
  value?: unknown;
}

function readEntry(path: string, host: AgentAppHost): JsonRead {
  const read = readJsonObject(path);
  if (!read.ok) return { entry: 'unreadable' };
  const root = read.value ?? {};
  const servers = root['mcpServers'];
  const value = isJsonObject(servers) ? servers[SERVER_NAME] : undefined;
  if (value === undefined) return { entry: 'none', root };
  return { entry: isJsonObject(value) ? judge(jsonFields(value), host) : 'foreign', root, value };
}

interface CodexTable {
  lines: string[];
  start: number;
  /** End of the table's own keys. */
  end: number;
  /** End of the table and every `[mcp_servers.onlook.*]` table under it. */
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
  return { lines, start, end, blockEnd };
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

function codexEntry(text: string, host: AgentAppHost): AgentAppEntry {
  const table = codexTable(text);
  if (table === undefined) return 'none';
  const body = table.lines.slice(table.start + 1, table.end);
  const url = tomlString(tomlValue(body, 'url'));
  return judge(url !== undefined ? { url } : { command: tomlString(tomlValue(body, 'command')), args: tomlStrings(tomlValue(body, 'args')) }, host);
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

/** `previous` is the approval line it replaced, so a revert puts back only that line. */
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

function tighten(path: string): void {
  if (!existsSync(path)) return;
  const target = writeTarget(path);
  if ((statSync(target).mode & 0o077) !== 0) chmodSync(target, 0o600);
}

type ListEdit = { path: string; at: readonly string[] };
type AddedRule = ListEdit & { item: string };

/** What Onlook changed in an app beyond its own entry, so Remove takes back that and nothing else. */
interface AppRecord {
  replaced?: { json: unknown } | { toml: string };
  rules?: AddedRule[];
}

const dropReplaced = ({ rules }: AppRecord): AppRecord => (rules === undefined ? {} : { rules });
const dropRules = ({ replaced }: AppRecord): AppRecord => (replaced === undefined ? {} : { replaced });

const recordPath = (host: AgentAppHost, id: AgentAppId): string => join(host.records, `${id}.json`);

function readRecord(host: AgentAppHost, id: AgentAppId): AppRecord {
  const read = readJsonObject(recordPath(host, id));
  return read.ok && read.value !== undefined ? (read.value as AppRecord) : {};
}

function writeRecord(host: AgentAppHost, id: AgentAppId, record: AppRecord): void {
  const path = recordPath(host, id);
  const kept: JsonObject = { ...(record.replaced === undefined ? {} : { replaced: record.replaced }), ...(record.rules === undefined || record.rules.length === 0 ? {} : { rules: record.rules }) };
  if (Object.keys(kept).length === 0) rmSync(path, { force: true });
  else writeJsonObject(path, kept, { secret: true });
}

function updateRecord(host: AgentAppHost, id: AgentAppId, change: (record: AppRecord) => AppRecord): void {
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

function entryFor(host: AgentAppHost, id: AgentAppId): AgentAppEntry {
  const paths = agentAppPaths(host.places);
  switch (id) {
    case 'claude-code':
      return readEntry(paths.claudeJson, host).entry;
    case 'codex': {
      const read = readCodex(paths.codexConfig);
      return read.ok ? codexEntry(read.text, host) : 'unreadable';
    }
    case 'claude-desktop':
      return readEntry(paths.desktopConfig, host).entry;
    case 'antigravity':
      return readEntry(paths.antigravityServers, host).entry;
  }
}

function isInstalled(host: AgentAppHost, id: AgentAppId): boolean {
  switch (id) {
    case 'claude-code':
      return host.find('claude') !== undefined;
    case 'codex':
      return host.find('codex') !== undefined;
    case 'claude-desktop':
      return host.hasApp('Claude.app');
    case 'antigravity':
      return host.hasApp('Antigravity.app') || host.find('agy') !== undefined;
  }
}

export function agentAppRow(host: AgentAppHost, id: AgentAppId): AgentAppRow {
  const installed = isInstalled(host, id);
  const connection = host.connection();
  const blocker = !installed ? 'not-installed' : connection === undefined ? 'no-server' : id === 'claude-desktop' && connection.stdio === undefined ? 'needs-node' : undefined;
  return { id, isInstalled: installed, entry: entryFor(host, id), ...(blocker === undefined ? {} : { blocker }) };
}

const isOurs = (entry: AgentAppEntry): boolean => entry === 'current' || entry === 'stale';

function failed(host: AgentAppHost, id: AgentAppId, failure: AgentAppFailure): AgentAppResult {
  return { ok: false, failure, row: agentAppRow(host, id) };
}

function done(host: AgentAppHost, id: AgentAppId): AgentAppResult {
  const row = agentAppRow(host, id);
  return row.entry === 'current' ? { ok: true, row } : { ok: false, failure: 'not-kept', row };
}

/** A file Onlook cannot write lands as a row the person can read, never as a rejected call. */
async function guarded(host: AgentAppHost, id: AgentAppId, work: () => Promise<AgentAppResult> | AgentAppResult): Promise<AgentAppResult> {
  try {
    return await work();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return failed(host, id, code === 'EACCES' || code === 'EPERM' || code === 'EROFS' ? 'permission' : 'not-kept');
  }
}

function editJsonEntry(path: string, root: JsonObject, entry: unknown, secret: boolean): void {
  const servers = { ...child(root, 'mcpServers') };
  if (entry === undefined) delete servers[SERVER_NAME];
  else servers[SERVER_NAME] = entry;
  writeJsonObject(path, { ...root, mcpServers: servers }, { secret });
}

/** Reads every list file first, so an unreadable one stops the change before anything is written; answers the edits that changed a file. */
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

async function connectClaudeCode(host: AgentAppHost, connection: McpConnectionFile, replace: boolean): Promise<AgentAppResult> {
  const paths = agentAppPaths(host.places);
  const { entry, value } = readEntry(paths.claudeJson, host);
  if (entry === 'unreadable') return failed(host, 'claude-code', 'unreadable');
  if (entry === 'foreign' && !replace) return failed(host, 'claude-code', 'foreign');
  if (readJsonObject(paths.claudeSettings).ok === false) return failed(host, 'claude-code', 'unreadable');
  if (entry !== 'current') {
    if (entry === 'foreign') updateRecord(host, 'claude-code', (record) => ({ ...record, replaced: { json: value } }));
    if (entry !== 'none') await host.run('claude', ['mcp', 'remove', '--scope', 'user', SERVER_NAME]);
    const added = await host.run('claude', ['mcp', 'add-json', '--scope', 'user', SERVER_NAME, JSON.stringify({ type: 'http', url: connection.tokenUrl })]);
    if (added.code !== 0) {
      if (entry === 'foreign') await restoreClaudeCode(host);
      return failed(host, 'claude-code', 'cli-failed');
    }
  }
  tighten(agentAppPaths(host.places).claudeJson);
  const rules = editLists([{ path: paths.claudeSettings, at: ['permissions', 'allow'] }], CLAUDE_CODE_ALLOW, true);
  if (rules === undefined) return failed(host, 'claude-code', 'unreadable');
  noteRules(host, 'claude-code', rules);
  return done(host, 'claude-code');
}

async function restoreClaudeCode(host: AgentAppHost): Promise<boolean> {
  const replaced = readRecord(host, 'claude-code').replaced;
  if (replaced === undefined || !('json' in replaced)) return true;
  const restored = await host.run('claude', ['mcp', 'add-json', '--scope', 'user', SERVER_NAME, JSON.stringify(replaced.json)]);
  if (restored.code !== 0) return false;
  updateRecord(host, 'claude-code', dropReplaced);
  return true;
}

function restoreCodex(host: AgentAppHost, path: string): void {
  const replaced = readRecord(host, 'codex').replaced;
  if (replaced === undefined || !('toml' in replaced)) return;
  const now = readCodex(path);
  if (!now.ok) throw Object.assign(new Error('codex config unreadable'), { code: 'EIO' });
  if (codexTable(now.text) === undefined) {
    const text = now.text === '' || now.text.endsWith('\n') ? now.text : `${now.text}\n`;
    writeText(path, `${text}${text === '' ? '' : '\n'}${replaced.toml.replace(/\n*$/, '\n')}`, { secret: true });
  }
  updateRecord(host, 'codex', dropReplaced);
}

async function connectCodex(host: AgentAppHost, connection: McpConnectionFile, replace: boolean): Promise<AgentAppResult> {
  const path = agentAppPaths(host.places).codexConfig;
  const before = readCodex(path);
  if (!before.ok) return failed(host, 'codex', 'unreadable');
  const entry = codexEntry(before.text, host);
  if (entry === 'foreign' && !replace) return failed(host, 'codex', 'foreign');
  if (entry === 'current' && hasCodexApproval(before.text)) return done(host, 'codex');
  if (entry !== 'current') {
    const block = entry === 'foreign' ? codexBlock(before.text) : undefined;
    if (block !== undefined) updateRecord(host, 'codex', (record) => ({ ...record, replaced: { toml: block } }));
    if (entry !== 'none' && (await host.run('codex', ['mcp', 'remove', SERVER_NAME])).code !== 0) {
      if (block !== undefined) updateRecord(host, 'codex', dropReplaced);
      return failed(host, 'codex', 'cli-failed');
    }
    if ((await host.run('codex', ['mcp', 'add', SERVER_NAME, '--url', connection.tokenUrl])).code !== 0) {
      if (block !== undefined) restoreCodex(host, path);
      return failed(host, 'codex', 'cli-failed');
    }
  }
  const written = readCodex(path);
  const approved = written.ok ? withCodexApproval(written.text) : undefined;
  if (!written.ok || approved === undefined) return failed(host, 'codex', 'not-kept');
  writeText(path, approved.text, { secret: true });
  if ((await host.run('codex', ['mcp', 'get', SERVER_NAME, '--json'])).code !== 0) {
    const now = readCodex(path);
    if (now.ok) writeText(path, withoutCodexApproval(now.text, approved.previous), { secret: true });
    return failed(host, 'codex', 'cli-failed');
  }
  return done(host, 'codex');
}

function connectClaudeDesktop(host: AgentAppHost, connection: McpConnectionFile, replace: boolean): AgentAppResult {
  const stdio = connection.stdio;
  if (stdio === undefined) return failed(host, 'claude-desktop', 'needs-node');
  const path = agentAppPaths(host.places).desktopConfig;
  const { entry, root, value } = readEntry(path, host);
  if (entry === 'unreadable' || root === undefined) return failed(host, 'claude-desktop', 'unreadable');
  if (entry === 'foreign' && !replace) return failed(host, 'claude-desktop', 'foreign');
  if (entry === 'foreign') updateRecord(host, 'claude-desktop', (record) => ({ ...record, replaced: { json: value } }));
  if (entry !== 'current') editJsonEntry(path, root, { command: stdio.command, args: [...stdio.args] }, false);
  return done(host, 'claude-desktop');
}

function antigravityLists(host: AgentAppHost): ListEdit[] {
  const paths = agentAppPaths(host.places);
  return [
    { path: paths.antigravityApp, at: ['userSettings', 'globalPermissionGrants', 'allow'] },
    { path: paths.antigravityCli, at: ['permissions', 'allow'] },
  ].filter((edit) => existsSync(edit.path));
}

function connectAntigravity(host: AgentAppHost, connection: McpConnectionFile, replace: boolean): AgentAppResult {
  const path = agentAppPaths(host.places).antigravityServers;
  const { entry, root, value } = readEntry(path, host);
  if (entry === 'unreadable' || root === undefined) return failed(host, 'antigravity', 'unreadable');
  if (entry === 'foreign' && !replace) return failed(host, 'antigravity', 'foreign');
  const lists = antigravityLists(host);
  if (lists.some((edit) => !readJsonObject(edit.path).ok)) return failed(host, 'antigravity', 'unreadable');
  if (entry === 'foreign') updateRecord(host, 'antigravity', (record) => ({ ...record, replaced: { json: value } }));
  if (entry !== 'current') editJsonEntry(path, root, { serverUrl: connection.tokenUrl }, true);
  tighten(path);
  noteRules(host, 'antigravity', editLists(lists, ANTIGRAVITY_ALLOW, true) ?? []);
  return done(host, 'antigravity');
}

/** Claude Code and Codex are changed through their CLIs, so they need one; the JSON apps get their entry before they are installed, ready for when they are. */
export async function connectAgentApp(host: AgentAppHost, request: AgentAppConnectRequest): Promise<AgentAppResult> {
  const { id } = request;
  if (!isInstalled(host, id) && (id === 'claude-code' || id === 'codex')) return failed(host, id, 'not-installed');
  const connection = host.connection();
  if (connection === undefined) return failed(host, id, 'no-server');
  const replace = request.replace === true;
  return guarded(host, id, () => {
    switch (id) {
      case 'claude-code':
        return connectClaudeCode(host, connection, replace);
      case 'codex':
        return connectCodex(host, connection, replace);
      case 'claude-desktop':
        return connectClaudeDesktop(host, connection, replace);
      case 'antigravity':
        return connectAntigravity(host, connection, replace);
    }
  });
}

function removed(host: AgentAppHost, id: AgentAppId): AgentAppResult {
  const row = agentAppRow(host, id);
  return isOurs(row.entry) ? { ok: false, failure: 'not-kept', row } : { ok: true, row };
}

function jsonPath(host: AgentAppHost, id: 'claude-desktop' | 'antigravity'): string {
  const paths = agentAppPaths(host.places);
  return id === 'claude-desktop' ? paths.desktopConfig : paths.antigravityServers;
}

/** Takes Onlook's entry out and puts back the one it replaced. */
function removeJsonEntry(host: AgentAppHost, id: 'claude-desktop' | 'antigravity', replaced: AppRecord['replaced']): boolean {
  const path = jsonPath(host, id);
  const { entry, root } = readEntry(path, host);
  if (entry === 'unreadable' || root === undefined) return false;
  const restore = replaced !== undefined && 'json' in replaced ? replaced.json : undefined;
  if (isOurs(entry) || (entry === 'none' && restore !== undefined)) editJsonEntry(path, root, restore, id === 'antigravity');
  return true;
}

function removeRules(host: AgentAppHost, id: AgentAppId, rules: readonly AddedRule[]): boolean {
  for (const rule of rules) {
    if (editLists([rule], rule.item, false) === undefined) return false;
  }
  updateRecord(host, id, dropRules);
  return true;
}

/** Takes out only what Onlook wrote: its own entry and the allow rules it added. The entry it replaced comes back; a foreign `onlook` entry stays. */
export async function removeAgentApp(host: AgentAppHost, id: AgentAppId): Promise<AgentAppResult> {
  const entry = entryFor(host, id);
  if (entry === 'unreadable') return failed(host, id, 'unreadable');
  return guarded(host, id, async () => {
    const record = readRecord(host, id);
    const rules = record.rules ?? [];
    if (entry === 'foreign') return removeRules(host, id, rules) ? { ok: true, row: agentAppRow(host, id) } : failed(host, id, 'unreadable');
    switch (id) {
      case 'claude-code': {
        if (isOurs(entry) || record.replaced !== undefined) {
          if (host.find('claude') === undefined) return failed(host, id, 'not-installed');
          if (isOurs(entry) && (await host.run('claude', ['mcp', 'remove', '--scope', 'user', SERVER_NAME])).code !== 0) return failed(host, id, 'cli-failed');
          if (!(await restoreClaudeCode(host))) return failed(host, id, 'cli-failed');
        }
        break;
      }
      case 'codex': {
        if (isOurs(entry)) {
          if (host.find('codex') === undefined) return failed(host, id, 'not-installed');
          if ((await host.run('codex', ['mcp', 'remove', SERVER_NAME])).code !== 0) return failed(host, id, 'cli-failed');
        }
        restoreCodex(host, agentAppPaths(host.places).codexConfig);
        break;
      }
      case 'claude-desktop':
      case 'antigravity':
        if (!removeJsonEntry(host, id, record.replaced)) return failed(host, id, 'unreadable');
        updateRecord(host, id, dropReplaced);
        break;
    }
    if (!removeRules(host, id, rules)) return failed(host, id, 'unreadable');
    return removed(host, id);
  });
}
