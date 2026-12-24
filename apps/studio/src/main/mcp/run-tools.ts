import { DEFAULT_DEV_PORT, localPort, normalizeDevUrl, type ProjectSetupAction, type ProjectSetupDefinition, type ProjectSetupResult } from '@studio/events';
import { PROJECT_SETUP_RUN_ACTION, stopRefusal } from '../agent-host/project-setup-tools.js';
import type { ProjectSetupService } from '../project-setup/runner.js';
import { projectSetupService } from '../project-setup/service.js';
import { resolveReportedFolder } from '../server/owner.js';
import type { RunningReport } from '../server/report-running.js';
import { SERVER_STOPPED, serverWasStopped } from '../server/user-stop.js';
import { refusal, text, type Opened, type ToolResult } from './blank-projects.js';
import type { ClientKind, Via } from './clients.js';
import type { LocalRunToolName } from './offered.js';

export function offersRunTools(kind: ClientKind, via: Via | undefined): boolean {
  return via === 'local' && kind !== 'claude-desktop';
}

export const RUN_IN_PLACE: ReadonlySet<LocalRunToolName> = new Set(['server_running']);

export const NOT_IN_PLACE =
  "Onlook keeps no setup for a folder shown in place. Run the folder's dev server yourself, tell Onlook its port with server_running so it tracks it, and show it with create_frame by its url.";

const FRAME_URL_TOOLS: ReadonlySet<string> = new Set(['create_frame', 'set_frame_url']);

export interface FrameHintFacts {
  runTools: boolean;
  starterServed: boolean;
  tracked: ReadonlySet<number>;
}

/** Onlook's own server in a Project it serves is retired by server_running, so the hint stays out of those. */
export function withUntrackedServerHint<Result extends { isError?: boolean; content: unknown[] }>(tool: string, result: Result, url: unknown, facts: FrameHintFacts): Result {
  if (!facts.runTools || !FRAME_URL_TOOLS.has(tool) || result.isError === true || facts.starterServed) return result;
  const hint = untrackedServerHint(url, facts.tracked);
  return hint === undefined ? result : ({ ...result, content: [...result.content, { type: 'text', text: hint }] } as Result);
}

export function untrackedServerHint(url: unknown, tracked: ReadonlySet<number>): string | undefined {
  const address = typeof url === 'string' ? normalizeDevUrl(url) : null;
  const port = address === null ? null : localPort(address);
  if (port === null || tracked.has(port)) return undefined;
  return `Onlook doesn't track the server on port ${String(port)}. If you started it, call server_running with port ${String(port)} so Onlook tracks it.`;
}

/** Inside the 60 seconds Codex gives a tool call by default, opening the tab included. */
const CALL_BUDGET_MS = 40_000;

export const GET_SETUP_OUTSIDE =
  "Read a Project's saved setup: the install and server commands Onlook runs for it, as its own Start does, kept outside the repository. " +
  'It gives the saved revision, the revision that last ran successfully (verified), the current state (installing, starting, running or stopping while a run is under way) and the last failure.';

export const SAVE_SETUP_OUTSIDE_TAIL =
  " Changing how a Project installs or runs, such as a different command or package or a flag such as --ignore-scripts, is the person's call: ask them in your chat before you save it.";

export const RUN_SETUP_OUTSIDE_TAIL =
  ` The processes outlive your session and stop when the Project's last tab closes; the person's Start and Stop in Onlook drive the same setup. ` +
  `The reply comes within ${String(CALL_BUDGET_MS / 1000)} seconds, and a run still under way then carries on: get_project_setup reads its state, and run_project_setup again with action start and the same serverIds waits for a start. A restart called again restarts again.`;

export function stillRunning(action: ProjectSetupAction['action']): string {
  if (action === 'start') {
    return 'Onlook is still installing or starting this setup and carries on with it. Call run_project_setup again with action start and the same serverIds to wait for it, or read its state with get_project_setup.';
  }
  if (action === 'restart') {
    return "Onlook is still restarting this setup and carries on with it. Read its progress with get_project_setup, whose state reads running once it is up. Don't call run_project_setup again to wait: that would restart it again.";
  }
  return 'Onlook is still stopping this setup and carries on with it. Read its progress with get_project_setup, whose state reads idle once it has stopped.';
}

const TIMED_OUT = Symbol('timed out');

function within<T>(promise: Promise<T>, limitMs: number): Promise<T | typeof TIMED_OUT> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<typeof TIMED_OUT>((done) => {
    timer = setTimeout(() => done(TIMED_OUT), Math.max(0, limitMs));
  });
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}

export interface RunToolPorts {
  service?: () => Pick<ProjectSetupService, 'read' | 'save' | 'run'>;
  open(cwd: string): Promise<Opened>;
  reportServer(cwd: string, report: { port: number | undefined; cwd: string | undefined }, waitMs: number): Promise<ToolResult>;
  now?: () => number;
  budgetMs?: number;
}

export type RunToolHandler = (cwd: string, args: Record<string, unknown>) => Promise<ToolResult>;

function setupResult(result: ProjectSetupResult, lead = ''): ToolResult {
  const reply = `${lead === '' ? '' : `${lead}\n`}${JSON.stringify(result)}`;
  return result.ok ? text(reply) : refusal(reply, 'setup_failed');
}

function afterOpening(result: ToolResult, opened: boolean): ToolResult {
  return opened ? { ...result, content: [{ type: 'text', text: "(Onlook opened this Project's tab first.)" }, ...result.content] } : result;
}

function runningLine(result: ProjectSetupResult): string {
  if (!result.ok || result.snapshot.state !== 'running') return '';
  const servers = result.snapshot.saved?.definition.servers ?? [];
  return servers.length === 0 ? '' : `Running: ${servers.map((server) => `${server.id} at http://localhost:${String(server.port)}`).join(', ')}.`;
}

/** No prompt in Onlook: the person started this agent on their own Mac, where it can run the same commands itself. */
export function createRunTools(ports: RunToolPorts): Record<LocalRunToolName, RunToolHandler> {
  const now = ports.now ?? Date.now;
  const service = ports.service ?? projectSetupService;
  const budget = ports.budgetMs ?? CALL_BUDGET_MS;

  return {
    get_project_setup: (cwd) => Promise.resolve(text(JSON.stringify(service().read(cwd)))),

    save_project_setup: async (cwd, args) => {
      const opened = await ports.open(cwd);
      if (!opened.ok) return refusal(opened.reason, opened.errorReason);
      const result = service().save(cwd, args['definition'] as ProjectSetupDefinition, args['expectedRevision'] as string | null);
      return afterOpening(setupResult(result), opened.opened);
    },

    run_project_setup: async (cwd, args) => {
      const deadline = now() + budget;
      const action = PROJECT_SETUP_RUN_ACTION.parse(args);
      const opened = await ports.open(cwd);
      if (!opened.ok) return refusal(opened.reason, opened.errorReason);
      const setup = service();
      const stopped = stopRefusal(cwd, action, setup.read(cwd));
      if (stopped !== undefined) return afterOpening(refusal(JSON.stringify(stopped), 'server_stopped'), opened.opened);
      const result = await within(setup.run(cwd, action), deadline - now());
      if (result === TIMED_OUT) return afterOpening(text(stillRunning(action.action)), opened.opened);
      return afterOpening(setupResult(result, runningLine(result)), opened.opened);
    },

    server_running: async (cwd, args) => {
      const deadline = now() + budget;
      const port = typeof args['port'] === 'number' ? args['port'] : undefined;
      const reportedCwd = typeof args['cwd'] === 'string' ? args['cwd'] : undefined;
      if (serverWasStopped(cwd, [{ folder: resolveReportedFolder(cwd, reportedCwd), port: port ?? DEFAULT_DEV_PORT }])) return refusal(SERVER_STOPPED, 'server_stopped');
      const opened = await ports.open(cwd);
      if (!opened.ok) return refusal(opened.reason, opened.errorReason);
      return afterOpening(await ports.reportServer(cwd, { port, cwd: reportedCwd }, deadline - now()), opened.opened);
    },
  };
}

const LOOPBACK_NAMES = new Set(['localhost', '127.0.0.1', '[::1]', '0.0.0.0']);

export function frameOnPort<T extends { id: string; url?: string; homeUrl?: string }>(frames: readonly T[], port: number): T | undefined {
  return frames.find((frame) =>
    [frame.url, frame.homeUrl].some((url) => {
      if (url === undefined) return false;
      try {
        const parsed = new URL(url);
        return parsed.port === String(port) && LOOPBACK_NAMES.has(parsed.hostname);
      } catch {
        return false;
      }
    }),
  );
}

function serverRunningReply(facts: { port: number; retiringStarterPort?: number; frame: { id: string } | null | 'unread' }): string {
  const retiring = facts.retiringStarterPort === undefined ? '' : `, is retiring its starter page on port ${String(facts.retiringStarterPort)},`;
  const shown =
    facts.frame === 'unread'
      ? `list_frames shows whether a Frame shows port ${String(facts.port)}.`
      : facts.frame === null
        ? `No Frame shows port ${String(facts.port)} yet: create_frame with its url shows it.`
        : `Frame ${facts.frame.id} shows http://localhost:${String(facts.port)}.`;
  return `Onlook noted the report${retiring} and is checking port ${String(facts.port)}, tracking that server for this Project. ${shown}`;
}

interface FrameAt {
  id: string;
  url?: string;
  homeUrl?: string;
}

export function createServerReport(deps: {
  project(cwd: string): { repoIdentity: string } | undefined;
  report(cwd: string, repoIdentity: string, port: number | undefined, reportedCwd: string | undefined): RunningReport;
  frames(cwd: string, repoIdentity: string): Promise<FrameAt[]>;
  now?: () => number;
}): RunToolPorts['reportServer'] {
  const now = deps.now ?? Date.now;
  return async (cwd, report, waitMs) => {
    const deadline = now() + waitMs;
    const record = deps.project(cwd);
    if (record === undefined) return refusal('Onlook has no Project at that path. list_projects lists the Projects it has.', 'unknown_project');
    const { seated, starterPortAtReport } = deps.report(cwd, record.repoIdentity, report.port, report.cwd);
    const port = report.port ?? DEFAULT_DEV_PORT;
    const retiring = starterPortAtReport !== undefined && starterPortAtReport !== report.port ? { retiringStarterPort: starterPortAtReport } : {};
    if ((await within(seated, deadline - now())) === TIMED_OUT) return text(serverRunningReply({ port, ...retiring, frame: 'unread' }));
    const frames = await within(deps.frames(cwd, record.repoIdentity), deadline - now());
    const frame = frames === TIMED_OUT ? 'unread' : (frameOnPort(frames, port) ?? null);
    return text(serverRunningReply({ port, ...retiring, frame: frame === 'unread' || frame === null ? frame : { id: frame.id } }));
  };
}
