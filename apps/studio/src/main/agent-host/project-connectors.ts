import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import type { McpServerConfig } from '@anthropic-ai/claude-agent-sdk';
import type { AgentConnector, ProjectConnectorApproval } from '@studio/events';
import { t } from '@studio/i18n';
import { readStateFile, writeStateFile } from '../state/file.js';
import { stateRoot } from '../state/root.js';

interface ProjectServer {
  id: string;
  name: string;
  fingerprint: string;
  definition: string;
  config?: McpServerConfig;
}

const digest = (text: string): string => createHash('sha256').update(text).digest('hex');
const object = (value: unknown): Record<string, unknown> | undefined => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  const record = object(value);
  return record === undefined ? value : Object.fromEntries(Object.keys(record).sort().map((key) => [key, canonical(record[key])]));
}

function strings(value: unknown): value is Record<string, string> {
  const record = object(value);
  return record !== undefined && Object.values(record).every((entry) => typeof entry === 'string' && !entry.includes('\0'));
}

function serverConfig(value: Record<string, unknown>): McpServerConfig | undefined {
  const type = value['type'] ?? 'stdio';
  if (type === 'stdio' && typeof value['command'] === 'string' && value['command'].trim() && !value['command'].includes('\0')) {
    const args = value['args'];
    const env = value['env'];
    if (args !== undefined && (!Array.isArray(args) || !args.every((arg) => typeof arg === 'string' && !arg.includes('\0')))) return undefined;
    if (env !== undefined && !strings(env)) return undefined;
    return { type, command: value['command'], ...(args === undefined ? {} : { args: args as string[] }), ...(env === undefined ? {} : { env: env as Record<string, string> }) };
  }
  if ((type === 'http' || type === 'sse') && typeof value['url'] === 'string') {
    try { if (!['http:', 'https:'].includes(new URL(value['url']).protocol)) return undefined; } catch { return undefined; }
    const headers = value['headers'];
    if (headers !== undefined && !strings(headers)) return undefined;
    return { type, url: value['url'], ...(headers === undefined ? {} : { headers: headers as Record<string, string> }) };
  }
  return undefined;
}

export function readProjectConnectors(cwd: string): ProjectServer[] {
  try {
    const root = realpathSync(cwd);
    const path = realpathSync(join(root, '.mcp.json'));
    const part = relative(root, path);
    if (isAbsolute(part) || part === '..' || part.startsWith(`..${sep}`)) return [];
    const info = statSync(path);
    if (!info.isFile() || info.size > 256 * 1024) return [];
    const source = readFileSync(path, 'utf8');
    if (Buffer.byteLength(source) > 256 * 1024) return [];
    const servers = object(object(JSON.parse(source))?.['mcpServers']);
    return Object.entries(servers ?? {}).slice(0, 128).flatMap(([name, value]) => {
      const record = object(value);
      if (record === undefined || !name || name.length > 128 || /[\u0000-\u001f\u007f]/u.test(name)) return [];
      const config = serverConfig(record);
      const definition = config === undefined ? '' : config.type === 'http' || config.type === 'sse' ? config.url : 'command' in config ? [config.command, ...(config.args ?? [])].map((arg) => JSON.stringify(arg)).join(' ') : '';
      return [{ id: `project-${digest(name).slice(0, 24)}`, name, fingerprint: digest(JSON.stringify(canonical(record))), definition, ...(config === undefined ? {} : { config }) }];
    });
  } catch { return []; }
}

type SyncState = { phase: 'idle' | 'failed'; version: number } | { phase: 'applying'; version: number; done: Promise<void> } | { phase: 'closed'; version: number };

export class ProjectConnectors {
  private state: SyncState = { phase: 'idle', version: 0 };
  private servers: ProjectServer[] = [];
  private readonly ids = new Set<string>();
  private approvals: Record<string, string> = {};
  private applied: Record<string, McpServerConfig> = {};
  private readonly approvalPath: string;
  private readonly cwd: string;
  private readonly apply?: (servers: Record<string, McpServerConfig>) => Promise<void>;
  private readonly changed: () => void;
  private readonly supports: (config: McpServerConfig) => boolean;

  constructor(cwd: string, apply?: (servers: Record<string, McpServerConfig>) => Promise<void>, root = stateRoot(), options: { changed?: () => void; supports?: (config: McpServerConfig) => boolean } = {}) {
    this.cwd = cwd;
    this.apply = apply;
    this.changed = options.changed ?? (() => {});
    this.supports = options.supports ?? (() => true);
    this.approvalPath = join(root, 'connector-approvals', `${digest(cwd)}.json`);
    try {
      const saved = readStateFile(this.approvalPath, 1);
      if (saved.kind === 'data' && strings(saved.data)) this.approvals = saved.data;
    } catch {}
  }

  private read(): void {
    const previous = JSON.stringify([this.servers, this.approvals]);
    this.servers = readProjectConnectors(this.cwd);
    for (const server of this.servers) this.ids.add(server.id);
    const approvals = Object.fromEntries(this.servers.filter((server) => server.config !== undefined && this.approvals[server.id] === server.fingerprint).map((server) => [server.id, server.fingerprint]));
    if (JSON.stringify(approvals) !== JSON.stringify(this.approvals)) {
      this.approvals = approvals;
      if (!writeStateFile(this.approvalPath, 1, approvals)) throw new Error(t('chat.error.sendFailed'));
    }
    if (previous !== JSON.stringify([this.servers, this.approvals])) this.changed();
  }

  approve(id: string, approval: ProjectConnectorApproval): boolean {
    if (this.state.phase === 'closed' || this.apply === undefined) return false;
    try {
      this.read();
      const server = this.servers.find((candidate) => candidate.id === id);
      if (server?.config === undefined || !this.supports(server.config) || server.fingerprint !== approval.fingerprint || typeof approval.enabled !== 'boolean') return false;
      const approvals = { ...this.approvals };
      if (approval.enabled) approvals[id] = server.fingerprint;
      else delete approvals[id];
      if (!writeStateFile(this.approvalPath, 1, approvals)) return false;
      this.approvals = approvals;
      this.changed();
      return true;
    } catch { return false; }
  }

  async synchronize(): Promise<void> {
    if (this.state.phase === 'closed') return;
    this.read();
    if (this.state.phase === 'applying') {
      await this.state.done;
      return this.synchronize();
    }
    const configs = Object.fromEntries(this.servers.flatMap((server) => server.config !== undefined && this.supports(server.config) && this.approvals[server.id] === server.fingerprint ? [[server.id, server.config]] : []));
    const fingerprint = JSON.stringify(configs);
    if (this.apply === undefined || fingerprint === JSON.stringify(this.applied)) return;
    const version = this.state.version + 1;
    const done = Promise.resolve().then(() => this.apply!(configs));
    this.state = { phase: 'applying', version, done };
    this.changed();
    try {
      await done;
      if (this.state.phase !== 'applying' || this.state.version !== version) return;
      this.applied = configs;
    } catch (error) {
      if (this.current(version)) { this.state = { phase: 'failed', version }; this.changed(); }
      throw error;
    } finally {
      if (this.current(version)) { this.state = { phase: 'idle', version }; this.changed(); }
    }
    await this.synchronize();
  }

  inventory(runtime: readonly AgentConnector[]): AgentConnector[] {
    return this.servers.map((server) => {
      const supported = this.apply !== undefined && server.config !== undefined && this.supports(server.config);
      const enabled = supported && this.approvals[server.id] === server.fingerprint;
      const current = JSON.stringify(this.applied[server.id]) === JSON.stringify(server.config) ? runtime.find((candidate) => candidate.id === server.id) : undefined;
      return { id: server.id, name: server.name, state: enabled ? this.state.phase === 'failed' ? 'failed' : current?.state ?? 'starting' : 'off', project: { fingerprint: server.fingerprint, definition: server.definition, enabled, supported } };
    });
  }

  merge(runtime: readonly AgentConnector[], projectRuntime: readonly AgentConnector[] = runtime): AgentConnector[] {
    return [...runtime.filter((server) => !this.ids.has(server.id)), ...this.inventory(projectRuntime)];
  }

  close(): void { this.state = { phase: 'closed', version: this.state.version + 1 }; }

  private current(version: number): boolean { return this.state.phase === 'applying' && this.state.version === version; }
}
