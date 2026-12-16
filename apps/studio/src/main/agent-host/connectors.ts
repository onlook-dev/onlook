import type { AgentConnector, ConnectorInventory, ConnectorState, FeaturedConnector } from '@studio/events';

interface ClaudeServer {
  name: string;
  status: 'connected' | 'failed' | 'needs-auth' | 'pending' | 'disabled';
  source?: string;
  scope?: string;
  config?: unknown;
  error?: string;
}

export interface CodexServer {
  name: string;
  authStatus: string;
  pluginId?: string | null;
  httpOrigin?: string | null;
  runtimeStatus?: string | null;
  toolsError?: string | null;
}

export function connectorForTool(name: string, servers: readonly AgentConnector[]): AgentConnector | undefined {
  let match: AgentConnector | undefined;
  for (const server of servers) {
    if ((match === undefined || server.id.length > match.id.length) && name.startsWith(`mcp__${server.id}__`)) match = server;
  }
  return match;
}

export function featuredConnector(endpoint: unknown, name: string): FeaturedConnector | undefined {
  if (typeof endpoint === 'string') {
    try {
      const url = new URL(endpoint);
      if (url.hostname === 'mcp.figma.com' || ((url.hostname === '127.0.0.1' || url.hostname === 'localhost') && url.port === '3845')) return 'figma';
      if (url.hostname === 'api.mobbin.com') return 'mobbin';
    } catch {}
  }
  const canonical = name.replace(/^claude\.ai\s+/i, '').toLowerCase();
  return canonical === 'figma' || canonical === 'mobbin' ? canonical : undefined;
}

export function claudeConnectors(servers: readonly ClaudeServer[], isOnlook: (url: unknown) => boolean = () => false): AgentConnector[] {
  const states: Record<ClaudeServer['status'], ConnectorState> = {
    connected: 'connected', failed: 'failed', 'needs-auth': 'needs-sign-in', pending: 'starting', disabled: 'off',
  };
  return servers.filter((server) => server.source !== 'sdk' && !(server.source === undefined && server.name === 'studio') && !isOnlook((server.config as { url?: unknown } | undefined)?.url)).map((server) => {
    const config = server.config as { url?: unknown } | undefined;
    const featured = featuredConnector(config?.url, server.name);
    const error = server.status === 'failed' ? server.error?.split('\n')[0]?.slice(0, 240) : undefined;
    const managedExternally = server.source === 'claudeai' || server.scope === 'claudeai' || config !== undefined && (config as { type?: string }).type === 'claudeai-proxy' || (server.source === undefined && /^claude\.ai\s+/i.test(server.name));
    return { id: server.name, name: server.name, state: states[server.status], ...(featured === undefined ? {} : { featured }), ...(error ? { error } : {}), ...(managedExternally ? { managedExternally: true } : {}) };
  });
}

const CODEX_INTERNAL_SERVERS = new Set(['studio', 'onlook', 'codex_app', 'codex_apps', 'cua_repl', 'node_repl']);

export function codexInternalServer(name: string, pluginId?: string | null): boolean {
  return CODEX_INTERNAL_SERVERS.has(name) || pluginId === 'openai-bundled' || pluginId?.startsWith('openai-bundled/') === true || pluginId?.endsWith('@openai-bundled') === true;
}

export function codexConnectors(servers: readonly CodexServer[]): AgentConnector[] {
  return servers.filter((server) => !codexInternalServer(server.name, server.pluginId)).map((server) => {
    let state: ConnectorState;
    if (server.runtimeStatus === 'disabled') state = 'off';
    else if (server.authStatus === 'notLoggedIn' || server.runtimeStatus === 'authenticationRequired') state = 'needs-sign-in';
    else if (server.runtimeStatus === 'starting' || server.runtimeStatus === 'notStarted') state = 'starting';
    else if (server.runtimeStatus === 'failed' || server.runtimeStatus === 'cancelled' || server.toolsError) state = 'failed';
    else state = server.runtimeStatus === 'connected' ? 'connected' : 'starting';
    const featured = featuredConnector(server.httpOrigin, server.name);
    return { id: server.name, name: server.name, state, ...(featured === undefined ? {} : { featured }) };
  });
}

const CONNECTOR_RETRY_DELAYS_MS: readonly number[] = [3_000, 10_000, 30_000];

export interface StartingRecheck {
  everyMs: number;
  limit: number;
}

export const CLAUDE_STARTING_RECHECK: StartingRecheck = { everyMs: 1_000, limit: 60 };
export const CODEX_STARTING_RECHECK: StartingRecheck = { everyMs: 2_000, limit: 15 };

interface ConnectorMonitorOptions {
  retryDelaysMs?: readonly number[];
  startingRecheck?: StartingRecheck;
  readOne?: (id: string) => Promise<AgentConnector | undefined>;
}

interface Recheck {
  timer?: ReturnType<typeof setTimeout>;
  count: number;
}

/** Reads only when asked: on Codex every full read reconnects every server the person has (ONL-3718). */
export class ConnectorMonitor {
  private stopped = false;
  private retryTimer?: ReturnType<typeof setTimeout>;
  private failures = 0;
  private fingerprint?: string;
  private servers?: AgentConnector[];
  private active?: Promise<void>;
  private ticket = 0;
  private readonly answeredAt = new Map<string, number>();
  private readonly fullRecheck: Recheck = { count: 0 };
  private readonly serverRechecks = new Map<string, Recheck>();
  private readonly read: () => Promise<AgentConnector[]>;
  private readonly publish: (inventory: ConnectorInventory) => void;
  private readonly retryDelaysMs: readonly number[];
  private readonly startingRecheck: StartingRecheck | undefined;
  private readonly readOne: ((id: string) => Promise<AgentConnector | undefined>) | undefined;

  constructor(read: () => Promise<AgentConnector[]>, publish: (inventory: ConnectorInventory) => void, options: ConnectorMonitorOptions = {}) {
    this.read = read;
    this.publish = publish;
    this.retryDelaysMs = options.retryDelaysMs ?? CONNECTOR_RETRY_DELAYS_MS;
    this.startingRecheck = options.startingRecheck;
    this.readOne = options.readOne;
  }

  /** A person asking again: the retry and Starting follow-up budgets start over. */
  refresh(): Promise<void> {
    this.failures = 0;
    this.fullRecheck.count = 0;
    for (const held of this.serverRechecks.values()) held.count = 0;
    return this.readAll();
  }

  /** A read already in flight began before the caller's reason for asking, so it cannot answer for it (ONL-3181). */
  revalidate(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    const inFlight = this.active;
    return inFlight === undefined ? this.refresh() : inFlight.then(() => this.refresh());
  }

  refreshServer(id: string): Promise<void> {
    const readOne = this.readOne;
    if (this.stopped || readOne === undefined) return Promise.resolve();
    return (this.active ?? Promise.resolve()).then(async () => {
      if (this.stopped || this.servers === undefined) return;
      const ticket = ++this.ticket;
      let server: AgentConnector | undefined;
      try {
        server = await readOne(id);
      } catch {
        this.recheckServer(id);
        return;
      }
      if (server === undefined || this.stopped || this.servers === undefined || (this.answeredAt.get(id) ?? 0) > ticket) return;
      this.answeredAt.set(id, ticket);
      this.apply(server);
    }).catch(() => {});
  }

  /** What a finished sign-in, add or retry learned, so the next publish keeps it. */
  settle(server: AgentConnector): void {
    if (this.stopped || this.servers === undefined) return;
    this.answeredAt.set(server.id, ++this.ticket);
    this.apply(server);
  }

  close(): void {
    this.stopped = true;
    clearTimeout(this.retryTimer);
    clearTimeout(this.fullRecheck.timer);
    for (const recheck of this.serverRechecks.values()) clearTimeout(recheck.timer);
  }

  private readAll(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (this.active !== undefined) return this.active;
    clearTimeout(this.retryTimer);
    clearTimeout(this.fullRecheck.timer);
    this.fullRecheck.timer = undefined;
    const ticket = ++this.ticket;
    this.active = this.read().then((read) => {
      this.failures = 0;
      const servers = read.map((server) => (this.answeredAt.get(server.id) ?? 0) > ticket ? this.servers?.find((held) => held.id === server.id) ?? server : server);
      for (const server of servers) if ((this.answeredAt.get(server.id) ?? 0) < ticket) this.answeredAt.set(server.id, ticket);
      this.servers = servers;
      this.emit({ servers });
      this.followStarting();
    }).catch(() => {
      this.servers = undefined;
      this.emit({ servers: [], unavailable: true });
      const delay = this.retryDelaysMs[this.failures];
      this.failures += 1;
      if (delay !== undefined && !this.stopped) this.retryTimer = unrefTimer(() => { void this.readAll(); }, delay);
    }).finally(() => {
      this.active = undefined;
    });
    return this.active;
  }

  private apply(server: AgentConnector): void {
    const servers = this.servers ?? [];
    const at = servers.findIndex((candidate) => candidate.id === server.id);
    this.servers = at === -1 ? [...servers, server] : servers.map((candidate, index) => index === at ? server : candidate);
    this.emit({ servers: this.servers });
    this.followStarting();
  }

  private followStarting(): void {
    const recheck = this.startingRecheck;
    if (recheck === undefined || this.stopped || this.servers === undefined) return;
    const starting = this.servers.filter((server) => server.state === 'starting').map((server) => server.id);
    if (this.readOne === undefined) {
      if (starting.length === 0) this.fullRecheck.count = 0;
      else if (this.fullRecheck.timer === undefined && this.fullRecheck.count < recheck.limit) {
        this.fullRecheck.count += 1;
        this.fullRecheck.timer = unrefTimer(() => { this.fullRecheck.timer = undefined; void this.readAll(); }, recheck.everyMs);
      }
      return;
    }
    for (const [id, held] of this.serverRechecks) {
      if (!starting.includes(id) && held.timer === undefined) this.serverRechecks.delete(id);
    }
    for (const id of starting) this.recheckServer(id);
  }

  private recheckServer(id: string): void {
    const recheck = this.startingRecheck;
    if (recheck === undefined || this.stopped) return;
    const held = this.serverRechecks.get(id) ?? { count: 0 };
    this.serverRechecks.set(id, held);
    if (held.timer !== undefined || held.count >= recheck.limit) return;
    held.count += 1;
    held.timer = unrefTimer(() => { held.timer = undefined; void this.refreshServer(id); }, recheck.everyMs);
  }

  private emit(inventory: ConnectorInventory): void {
    if (this.stopped) return;
    const fingerprint = JSON.stringify(inventory);
    if (fingerprint === this.fingerprint) return;
    this.fingerprint = fingerprint;
    this.publish(inventory);
  }
}

function unrefTimer(run: () => void, delay: number): ReturnType<typeof setTimeout> {
  const timer = setTimeout(run, delay);
  timer.unref();
  return timer;
}
