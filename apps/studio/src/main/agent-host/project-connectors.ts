import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import type { McpServerConfig } from '@anthropic-ai/claude-agent-sdk';
import type { AgentConnector, ConnectorInventory, ProjectConnectorApproval, ProjectConnectorDefinition } from '@studio/events';
import { t } from '@studio/i18n';
import { readStateFile, writeStateFile } from '../state/file.js';
import { stateRoot } from '../state/root.js';

interface ProjectServer {
  id: string;
  name: string;
  fingerprint: string;
  definition?: ProjectConnectorDefinition;
  host?: string;
  config?: McpServerConfig;
}

const digest = (text: string): string => createHash('sha256').update(text).digest('hex');
const object = (value: unknown): Record<string, unknown> | undefined => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  const record = object(value);
  return record === undefined ? value : Object.fromEntries(Object.keys(record).sort().map((key) => [key, canonical(record[key])]));
}

function safeText(value: string): boolean {
  return !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u.test(value) && !value.includes('${');
}

function strings(value: unknown): value is Record<string, string> {
  const record = object(value);
  return record !== undefined && Object.entries(record).every(([key, entry]) => safeText(key) && typeof entry === 'string' && safeText(entry));
}

function serverConfig(value: Record<string, unknown>): McpServerConfig | undefined {
  const type = value['type'] ?? 'stdio';
  if (type === 'stdio' && typeof value['command'] === 'string' && value['command'].trim() && !value['command'].includes('=') && safeText(value['command'])) {
    const args = value['args'];
    const env = value['env'];
    if (args !== undefined && (!Array.isArray(args) || !args.every((arg) => typeof arg === 'string' && safeText(arg)))) return undefined;
    if (env !== undefined && (!strings(env) || !Object.keys(env).every((key) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(key)))) return undefined;
    return { type, command: value['command'], ...(args === undefined ? {} : { args: args as string[] }), ...(env === undefined ? {} : { env: env as Record<string, string> }) };
  }
  if ((type === 'http' || type === 'sse') && typeof value['url'] === 'string') {
    if (!safeText(value['url'])) return undefined;
    try {
      const url = new URL(value['url']);
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return undefined;
    } catch { return undefined; }
    const headers = value['headers'];
    if (headers !== undefined && !strings(headers)) return undefined;
    return { type, url: value['url'], ...(headers === undefined ? {} : { headers: headers as Record<string, string> }) };
  }
  return undefined;
}

function connectorDefinition(config: McpServerConfig | undefined): ProjectConnectorDefinition | undefined {
  if (config === undefined) return undefined;
  if (config.type === 'http' || config.type === 'sse') return { kind: 'url', url: config.url, headers: Object.keys(config.headers ?? {}) };
  if (!('command' in config)) return undefined;
  return { kind: 'command', command: config.command, args: config.args ?? [], environment: Object.entries(config.env ?? {}).map(([name, value]) => ({ name, value })) };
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
      if (record === undefined || !name || name.length > 128 || !safeText(name)) return [];
      const config = serverConfig(record);
      const remote = config?.type === 'http' || config?.type === 'sse' ? config : undefined;
      const definition = connectorDefinition(config);
      return [{ id: `project-${digest(name).slice(0, 24)}`, name, fingerprint: digest(JSON.stringify(canonical(record))), ...(definition === undefined ? {} : { definition }), ...(remote === undefined ? {} : { host: new URL(remote.url).host }), ...(config === undefined ? {} : { config }) }];
    });
  } catch { return []; }
}

function changeSince(answered: Record<string, string> | undefined, server: ProjectServer): 'new' | 'changed' | undefined {
  if (answered === undefined) return undefined;
  const previous = answered[server.id];
  if (previous === undefined) return 'new';
  return previous === server.fingerprint ? undefined : 'changed';
}

type SyncState = { phase: 'idle'; version: number } | { phase: 'failed'; version: number; fingerprint: string; errors: Record<string, string>; unattributed: boolean } | { phase: 'applying'; version: number; done: Promise<void> } | { phase: 'closed'; version: number };
type RuntimeKnowledge = ({ phase: 'confirmed' } | { phase: 'uncertain' }) & { applied: Record<string, McpServerConfig>; possibleDefinitions: Map<string, string | null> };
interface TrustDecision { fingerprint: string; trusted: boolean; servers: Record<string, string> }

export class ProjectConnectors {
  private state: SyncState = { phase: 'idle', version: 0 };
  private servers: ProjectServer[] = [];
  private readonly ids = new Set<string>();
  private approvals: Record<string, string> = {};
  private decision?: TrustDecision;
  private readonly runtime: RuntimeKnowledge = { phase: 'confirmed', applied: {}, possibleDefinitions: new Map() };
  private readonly retained = new Map<string, ProjectServer>();
  private persistence: 'saved' | 'pending' = 'saved';
  private readonly approvalPath: string;
  private readonly cwd: string;
  private readonly apply?: (servers: Record<string, McpServerConfig>) => Promise<void | Record<string, string>>;
  private readonly changed: () => void;
  private readonly supports: (config: McpServerConfig) => boolean;
  private readonly discovered: boolean;

  constructor(cwd: string, apply?: (servers: Record<string, McpServerConfig>) => Promise<void | Record<string, string>>, root = stateRoot(), options: { changed?: () => void; supports?: (config: McpServerConfig) => boolean } = {}) {
    this.cwd = cwd;
    this.discovered = existsSync(join(cwd, '.mcp.json'));
    this.apply = apply;
    this.changed = options.changed ?? (() => {});
    this.supports = options.supports ?? (() => true);
    this.approvalPath = join(root, 'connector-approvals', `${digest(cwd)}.json`);
    try {
      const saved = readStateFile(this.approvalPath, 1);
      if (saved.kind !== 'data') return;
      const record = object(saved.data);
      const approvals = record?.['approvals'] ?? saved.data;
      if (strings(approvals)) this.approvals = approvals;
      const decision = object(record?.['decision']);
      const servers = decision?.['servers'];
      if (decision !== undefined && typeof decision['fingerprint'] === 'string' && typeof decision['trusted'] === 'boolean' && strings(servers)) {
        this.decision = { fingerprint: decision['fingerprint'], trusted: decision['trusted'], servers };
      }
    } catch {}
  }

  private save(approvals = this.approvals, decision = this.decision): boolean {
    return writeStateFile(this.approvalPath, 1, { approvals, ...(decision === undefined ? {} : { decision }) });
  }

  private get fileFingerprint(): string {
    return digest(JSON.stringify(this.servers.map((server) => [server.id, server.fingerprint])));
  }

  /** What the person last answered for this project, against the version of the file they read (ONL-3563). */
  get trust(): ConnectorInventory['projectTrust'] {
    if (this.apply === undefined || !this.servers.some((server) => server.config !== undefined && this.supports(server.config))) return undefined;
    const fingerprint = this.fileFingerprint;
    if (this.decision?.fingerprint === fingerprint) return { fingerprint, decided: true, trusted: this.decision.trusted, changedSince: false };
    // A project whose tools were approved one by one keeps them, and is never asked about that version of the file.
    if (this.decision === undefined && Object.keys(this.approvals).length > 0) return { fingerprint, decided: true, trusted: true, changedSince: false };
    return { fingerprint, decided: false, trusted: false, changedSince: this.decision !== undefined };
  }

  /** Answers for every server at once: trusting turns them all on, refusing turns them all off. */
  decide(fingerprint: string, trusted: boolean): boolean {
    if (this.state.phase === 'closed' || this.apply === undefined || typeof trusted !== 'boolean') return false;
    try {
      this.read();
      if (this.servers.length === 0 || this.fileFingerprint !== fingerprint) return false;
      const decision: TrustDecision = { fingerprint, trusted, servers: Object.fromEntries(this.servers.map((server) => [server.id, server.fingerprint])) };
      const approvals: Record<string, string> = {};
      if (trusted) {
        for (const server of this.servers) if (server.config !== undefined && this.supports(server.config)) approvals[server.id] = server.fingerprint;
        if (!this.save(approvals, decision)) return false;
        this.persistence = 'saved';
      } else {
        // Taken even when the write fails, as turning one server off is: a refusal must stop them now, not next launch.
        try {
          if (!this.save(approvals, decision)) this.persistence = 'pending';
        } catch { this.persistence = 'pending'; }
      }
      this.approvals = approvals;
      this.decision = decision;
      this.changed();
      return true;
    } catch { return false; }
  }

  private read(): void {
    const previous = JSON.stringify([this.servers, this.approvals]);
    this.servers = this.discovered ? readProjectConnectors(this.cwd) : [];
    for (const server of this.servers) this.ids.add(server.id);
    const approvals = Object.fromEntries(this.servers.filter((server) => server.config !== undefined && this.approvals[server.id] === server.fingerprint).map((server) => [server.id, server.fingerprint]));
    if (JSON.stringify(approvals) !== JSON.stringify(this.approvals)) {
      this.approvals = approvals;
      this.persistence = 'pending';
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
      if (!approval.enabled) {
        this.approvals = approvals;
        this.persistence = 'pending';
        try {
          if (this.save(approvals)) this.persistence = 'saved';
        } catch {}
        this.changed();
        return true;
      }
      if (!this.save(approvals)) return false;
      this.approvals = approvals;
      this.persistence = 'saved';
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
    const approved = this.servers.filter((server) => server.config !== undefined && this.supports(server.config) && this.approvals[server.id] === server.fingerprint);
    const configs = Object.fromEntries(approved.map((server) => [server.id, server.config!]));
    const fingerprint = digest(JSON.stringify(configs));
    if (this.state.phase === 'failed' && this.state.fingerprint === fingerprint) return;
    const needsApply = this.apply !== undefined && (this.runtime.phase === 'uncertain' || fingerprint !== digest(JSON.stringify(this.runtime.applied)));
    if (!needsApply && this.persistence === 'saved') {
      if (this.state.phase === 'failed') { this.state = { phase: 'idle', version: this.state.version + 1 }; this.changed(); }
      return;
    }
    const version = this.state.version + 1;
    const changedIds = [...new Set([...Object.keys(this.runtime.applied), ...Object.keys(configs)])].filter((id) => JSON.stringify(this.runtime.applied[id]) !== JSON.stringify(configs[id]));
    let errors: Record<string, string> = {};
    let unattributed = false;
    const done = Promise.resolve().then(async () => {
      if (!this.current(version)) return;
      let persistenceError: unknown;
      try {
        if (this.persistence === 'pending') {
          if (!this.save()) throw new Error(t('chat.error.sendFailed'));
          this.persistence = 'saved';
        }
      } catch (error) {
        persistenceError = error;
        for (const server of this.retained.values()) if (this.approvals[server.id] !== server.fingerprint) errors[server.id] = t('chat.connectors.project.syncFailed');
        if (Object.keys(errors).length === 0) unattributed = true;
      }
      if (needsApply) {
        for (const server of approved) {
          if (!this.retained.has(server.id)) this.retained.set(server.id, server);
          const previous = this.runtime.possibleDefinitions.get(server.id);
          this.runtime.possibleDefinitions.set(server.id, previous === undefined || previous === server.fingerprint ? server.fingerprint : null);
        }
        this.runtime.phase = 'uncertain';
        const failures = await this.apply!(configs);
        if (!this.current(version)) return;
        if (failures !== undefined && Object.keys(failures).length > 0) {
          errors = { ...errors, ...Object.fromEntries(Object.entries(failures).filter(([id]) => this.ids.has(id))) };
          if (Object.keys(failures).some((id) => !this.ids.has(id))) unattributed = true;
          this.runtime.applied = { ...Object.fromEntries(Object.entries(this.runtime.applied).filter(([id]) => failures[id] !== undefined)), ...Object.fromEntries(Object.entries(configs).filter(([id]) => failures[id] === undefined)) };
          throw new Error(t('chat.connectors.project.applyFailed'));
        }
        this.runtime.applied = configs;
        this.runtime.phase = 'confirmed';
        this.runtime.possibleDefinitions.clear();
        for (const server of approved) this.runtime.possibleDefinitions.set(server.id, server.fingerprint);
      }
      if (persistenceError !== undefined) throw persistenceError;
    });
    this.state = { phase: 'applying', version, done };
    this.changed();
    try {
      await done;
      if (this.state.phase !== 'applying' || this.state.version !== version) return;
      this.retained.clear();
      for (const server of approved) this.retained.set(server.id, server);
    } catch (error) {
      if (this.current(version)) {
        if (Object.keys(errors).length === 0 && !unattributed) {
          if (changedIds.length === 1) errors[changedIds[0]!] = t('chat.connectors.project.applyFailed');
          else unattributed = true;
        }
        this.state = { phase: 'failed', version, fingerprint, errors, unattributed };
        this.changed();
      }
      throw error;
    } finally {
      if (this.current(version)) { this.state = { phase: 'idle', version }; this.changed(); }
    }
    await this.synchronize();
  }

  get notes(): Pick<ConnectorInventory, 'projectError' | 'projectTrust'> {
    const trust = this.trust;
    return { ...(this.failure === undefined ? {} : { projectError: this.failure }), ...(trust === undefined ? {} : { projectTrust: trust }) };
  }

  /** The servers the last answer covered, only while the file has changed since that answer (ONL-3563). */
  private get answeredServers(): Record<string, string> | undefined {
    return this.decision === undefined || this.decision.fingerprint === this.fileFingerprint ? undefined : this.decision.servers;
  }

  inventory(runtime: readonly AgentConnector[]): AgentConnector[] {
    const retired = [...this.retained.values()].filter((server) => !this.servers.some((current) => current.id === server.id));
    const answered = this.answeredServers;
    return [...this.servers, ...retired].map((server) => {
      const present = this.servers.includes(server);
      const supported = present && this.apply !== undefined && server.config !== undefined && this.supports(server.config);
      const enabled = supported && this.approvals[server.id] === server.fingerprint;
      const current = JSON.stringify(this.runtime.applied[server.id]) === JSON.stringify(server.config) ? runtime.find((candidate) => candidate.id === server.id) : undefined;
      const error = (this.state.phase === 'failed' ? this.state.errors[server.id] : undefined) ?? (enabled && current?.state === 'failed' ? t('chat.connectors.project.applyFailed') : undefined);
      const change = changeSince(answered, server);
      return { id: server.id, name: server.name, state: error !== undefined ? 'failed' : !present ? 'starting' : enabled ? current?.state ?? 'starting' : 'off', ...(error === undefined ? {} : { error }), project: { fingerprint: server.fingerprint, ...(server.definition === undefined ? {} : { definition: server.definition }), ...(server.host === undefined ? {} : { host: server.host }), enabled, supported, ...(change === undefined ? {} : { change }) } };
    });
  }

  merge(runtime: readonly AgentConnector[], projectRuntime: readonly AgentConnector[] = runtime): AgentConnector[] {
    return [...runtime.filter((server) => !this.ids.has(server.id)), ...this.inventory(projectRuntime)];
  }

  close(): void {
    if (this.state.phase === 'closed') return;
    this.state = { phase: 'closed', version: this.state.version + 1 };
    if (this.persistence === 'pending') {
      try {
        if (this.save()) this.persistence = 'saved';
      } catch {}
    }
  }

  owns(id: string): boolean { return this.ids.has(id); }

  get unavailable(): boolean { return this.state.phase === 'failed' && this.state.unattributed; }

  get failure(): ConnectorInventory['projectError'] {
    if (!this.unavailable) return undefined;
    const retryId = this.ids.values().next().value;
    return { message: t('chat.connectors.project.syncFailed'), ...(retryId === undefined ? {} : { retryId }) };
  }

  allowsTool(toolName: string): boolean {
    const id = [...this.ids].find((candidate) => toolName.startsWith(`mcp__${candidate}__`));
    if (id === undefined) return true;
    if (this.state.phase === 'closed') return false;
    try {
      this.read();
      if (this.state.phase === 'applying' || this.persistence === 'pending' || toolName === `mcp__${id}__`) return false;
      const server = this.servers.find((candidate) => candidate.id === id);
      return server?.config !== undefined && this.supports(server.config) && this.approvals[id] === server.fingerprint && this.runtime.possibleDefinitions.get(id) === server.fingerprint;
    } catch { return false; }
  }

  retry(id: string): boolean {
    if (!this.owns(id) || this.state.phase !== 'failed') return false;
    this.state = { phase: 'idle', version: this.state.version + 1 };
    return true;
  }

  private current(version: number): boolean { return this.state.phase === 'applying' && this.state.version === version; }
}
