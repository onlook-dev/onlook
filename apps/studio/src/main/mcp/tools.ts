import { existsSync } from 'node:fs';
import { dirname } from 'node:path';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { AGENT_FEELINGS, isArtifactId, isInPlaceWorkspace, MAX_PROJECT_TABS, workspaceDisplayName, type AgentFeeling, type OutsideAgentName } from '@studio/events';
import { readSampleReference } from '../artifacts/access.js';
import { artifactStore } from '../artifacts/instance.js';
import { DETACHED_CANVAS_SINKS, noCanvas } from '../agent-host/canvas-tools.js';
import { canvasHistorySinks } from '../agent-host/canvas-history-sinks.js';
import { PROJECT_SETUP_DEFINITION, PROJECT_SETUP_RUN_ACTION, RUN_SETUP_DESCRIPTION, SAVE_SETUP_DESCRIPTION } from '../agent-host/project-setup-tools.js';
import { serverRunningTool, studioToolDefinitions, type StudioToolSinks } from '../agent-host/studio-tools.js';
import {
  applyAgentCreateFrame,
  applyAgentCreateImage,
  applyAgentCreatePage,
  applyAgentCreateText,
  applyAgentDeletePage,
  applyAgentDuplicateFrames,
  applyAgentFrameUrl,
  applyAgentMoveFrame,
  applyAgentMoveFrames,
  applyAgentMoveNodesToPage,
  applyAgentRemoveFrame,
  applyAgentRemoveFrames,
  applyAgentRenameFrame,
  applyAgentRenamePage,
  applyAgentReorderFrame,
  applyAgentReorderPage,
  applyAgentSetText,
  canvasPagedSnapshotFor,
  canvasSnapshotFor,
  captureAgentFrame,
  evaluateInAgentFrame,
  listAgentFrames,
  listAgentPages,
  readAgentFrame,
} from '../canvas/index.js';
import type { FrameFailure, FrameRefusal } from '../canvas/frame-failure.js';
import { knownCanvasDocId } from '../canvas/registry.js';
import { mapElementSource } from '../code/index.js';
import { canonicalPath, canonicalPathOfGone } from '../lib/canonical-path.js';
import { log } from '../log/index.js';
import { setupState } from '../onboarding/reached.js';
import { isStarterServedProject, serverHost, studioStarterEntry } from '../server/index.js';
import { isContainedIn } from '../server/owner.js';
import { serverBookEntries } from '../server/book.js';
import { reportRunningServer } from '../server/report-running.js';
import { serverWasStopped } from '../server/user-stop.js';
import { withPageFiles } from '../starter/adapter.js';
import { STATIC_ADAPTER } from '../starter/adapters/static.js';
import { starterHost } from '../starter/index.js';
import { tabHost } from '../tabs/host.js';
import type { OutsideAgentCallEnd, OutsideAgentClientApp, OutsideAgentErrorReason, OutsideAgentMade } from '../telemetry/events.js';
import { capture, resolveWorkspaceTelemetryProperties } from '../telemetry/index.js';
import { createBlankInNewTab } from '../workspace/create-blank.js';
import { importFolderWithoutGit, importWorktreeAt } from '../workspace/import.js';
import { renameProjectByUser } from '../workspace/rename.js';
import { inPlaceProjectsState, knownProject, listWorkspaces, projectRoots, servesPlainFolder, workspaceRoot } from '../workspace/store.js';
import { blankProjects, refusal, text, type Answer, type BlankProjectDeps, type Opened, type ToolResult, type WhyNot } from './blank-projects.js';
import { deleteFile, editFile, FILE_LIMIT_BYTES, FIRST_PAGE_ENTRY, FIRST_PAGE_FILE_LIMIT, listFiles, projectFileOnDisk, readFile, writeFile, type FileReach, type FileReply } from './files.js';
import { playEmote } from './emote.js';
import { checkFolder } from './folder.js';
import { hidePanelsIn, openProject } from './open-project.js';
import { nestedRepository, ownProjectHolding, type NestedRepository } from './nested.js';
import { fileReachFor, fileToolsReach, imageInsideProject, servedAsPlainPage, whyNoFileTools } from './inside.js';
import { openFolder, openFolderAnswer } from './open-folder.js';
import { renameProject } from './rename-project.js';
import { guideText, reachFor } from './primer.js';
import type { Front } from './first-connection.js';
import { readOnboardingState } from '../onboarding/state.js';
import { macFor, telemetryKind, type ClientKind, type Via } from './clients.js';
import { agentMayFront, gesturesFor, NOT_OPEN, noteAgentCall, objectNamedIn, registerCursorTools, touchObject, watchAgentFronting } from './cursor-tools.js';
import { withGesture } from './gestures.js';
import { flagOn } from '../flags/index.js';
import { sendAgentFeedback } from '../report/agent.js';
import { SEND_FEEDBACK_DESCRIPTION, SEND_FEEDBACK_TITLE, sendFeedbackShape } from '../agent-host/feedback-tool.js';
import { SEND_FEEDBACK_TOOL_NAME } from '../agent-host/tool-names.js';
import { isOfferedTool, OFFERED_CANVAS_TOOLS, OUTSIDE_TOOL_NAMES, outsideAnnotations, type LocalRunToolName, type OfferedToolName, type ToolAnnotations } from './offered.js';
import {
  createRunTools,
  createServerReport,
  GET_SETUP_OUTSIDE,
  NOT_IN_PLACE,
  offersRunTools,
  RUN_IN_PLACE,
  RUN_SETUP_OUTSIDE_TAIL,
  SAVE_SETUP_OUTSIDE_TAIL,
  withUntrackedServerHint,
  type FrameHintFacts,
} from './run-tools.js';
import { elsewhere, filesLine, placeOf, NO_BRANCH } from './where.js';
import { readPersonView, screenNow, tabPlaceOf, tabWakeOf } from './view.js';
import { visitCall } from './visit-telemetry.js';

const logger = log('mcp');

type AnyResult = Answer<unknown>;
type Handler = (args: Record<string, unknown>, extra: unknown) => Promise<AnyResult>;
/** As the agent receives it, with no reason on it. */
type WireHandler = (args: Record<string, unknown>, extra: unknown) => Promise<{ content: unknown[]; isError?: boolean }>;

interface Definition {
  name: string;
  description: string;
  inputSchema: Record<string, z.ZodType>;
  annotations?: ToolAnnotations;
  handler: WireHandler;
}

export interface ToolHooks {
  called: (tool: OfferedToolName, ended: OutsideAgentCallEnd, durationMs: number, requestId?: string | number) => void;
  /** Who is calling, for the band. */
  agent: OutsideAgentName | null;
  /** The calling session's cursor. */
  seat: string;
  app?: OutsideAgentClientApp;
  /** Rides on what this session's canvas tools create. */
  by: OutsideAgentMade;
  /** Who first connected in this session, once: its first reply opens with the first-connection paragraph. */
  firstReply?: () => string | undefined;
}

/** The innermost Project holding the path, its folder there or not: skipping a gone one would hand its path to the Project around it (ONL-3670). */
function projectHolding(path: string): { workspacePath: string; isGone: boolean; isPathGone?: boolean; nested?: NestedRepository } | undefined {
  const asked = canonicalPathOfGone(path);
  let found: { root: string; workspacePath: string } | undefined;
  for (const { root, workspacePath } of projectRoots()) {
    if (isContainedIn(asked, root) && root.length > (found?.root.length ?? -1)) found = { root, workspacePath };
  }
  if (found === undefined) return undefined;
  const { root, workspacePath } = found;
  if (!existsSync(workspacePath)) return { workspacePath, isGone: true };
  const nested = nestedRepository(asked, root);
  return { workspacePath, isGone: false, ...(nested === undefined ? { isPathGone: !existsSync(asked) } : { nested }) };
}

function resolveProject(path: string): string | undefined {
  const held = projectHolding(path);
  return held === undefined || held.isGone || held.isPathGone === true || held.nested !== undefined ? undefined : held.workspacePath;
}

/** The Project `open_folder` opens for a path: a submodule opens the one around it, and a repository of its own opens as itself. */
function projectToOpen(path: string): string | undefined {
  const held = projectHolding(path);
  return held === undefined || held.isGone || held.nested?.opensAlone === true ? undefined : held.workspacePath;
}

/** Why `resolveProject` answered nothing. */
function whyNoProject(path: string): WhyNot {
  const held = projectHolding(path);
  if (held?.isGone === true) return { errorReason: 'project_gone', reason: `Onlook holds the Project at ${held.workspacePath}, but its folder is gone, so Onlook did nothing. Put the folder back, or pick another Project from list_projects.` };
  if (held?.isPathGone === true) return { errorReason: 'path_missing', reason: `${path} doesn't exist, so Onlook did nothing. The Project around it is ${held.workspacePath}: use that as the project if it is the one you mean.` };
  if (held?.nested === undefined) return { errorReason: 'unknown_project', reason: `Onlook has no Project at ${path}. list_projects lists the Projects it has.` };
  const { folder, opensAlone } = held.nested;
  const reason = opensAlone
    ? `${folder} is a git worktree or repository of its own inside the Project at ${held.workspacePath}, and Onlook hasn't opened it, so Onlook did nothing. Call open_folder with ${folder}, then use the path it answers with as the project.`
    : `${folder} is a submodule, or a repository whose git folder is kept somewhere else or is gone, inside the Project at ${held.workspacePath}. Onlook doesn't open it as a Project of its own, so it did nothing. Use ${held.workspacePath} as the project, and give the paths of files in it from there.`;
  return { errorReason: 'nested_not_opened', reason };
}

function noProject(path: string): ToolResult {
  const { reason, errorReason } = whyNoProject(path);
  return refusal(reason, errorReason);
}

const openTabFor = (cwd: string): string | undefined => tabHost()?.tabForWorkspace(cwd);

async function waitForCanvas(cwd: string, limitMs = 20_000): Promise<boolean> {
  const until = Date.now() + limitMs;
  while (Date.now() < until) {
    if ((await canvasPagedSnapshotFor(cwd)).doc !== null) return true;
    await new Promise((done) => setTimeout(done, 250));
  }
  return false;
}

const CLOSING_KEEPS =
  "Closing a tab keeps its Project: the folder, its files and its canvas stay, it stays in list_projects, and open_project opens it again. What ran for the tab stops: Onlook's server and any Onlook Agent session for it, and, for a Project in Onlook's projects folder, every program running inside its folder, an agent started there included.";

function projectTabs(): { name: string; project: string; front: boolean }[] {
  const tabs = tabHost()?.state();
  if (tabs === undefined) return [];
  return tabs.tabs
    .filter((tab) => tab.purpose !== 'projects' && tab.workspacePath !== undefined)
    .map((tab) => ({ name: tab.name, project: tab.workspacePath!, front: tab.id === tabs.activeId }));
}

/** The limit also counts a draft being made and tabs still opening, which have no Project path yet to list. */
export function tabLimitText(tabs: readonly { name: string; project: string; front: boolean }[]): string {
  const open = tabs.map((tab) => `- ${tab.name}: ${tab.project}${tab.front ? ' (front)' : ''}`).join('\n');
  const opening = MAX_PROJECT_TABS - tabs.length;
  return (
    `Onlook keeps at most ${String(MAX_PROJECT_TABS)} Project tabs open, and has no room for another.\n` +
    (tabs.length === 0 ? '' : `Project tabs open now:\n${open}\n`) +
    (opening > 0 ? `${String(opening)} more ${opening === 1 ? 'is' : 'are'} still opening.\n` : '') +
    `To make room, ask the person which tab they're done with, and once they say, close it with close_tabs, which takes Project paths. ${CLOSING_KEEPS}`
  );
}

const tabCapText = (): string => tabLimitText(projectTabs());

/** Its tab is open with its canvas loaded: working there changes nothing on the person's screen. */
async function isWarm(cwd: string): Promise<boolean> {
  return openTabFor(cwd) !== undefined && (await canvasPagedSnapshotFor(cwd)).doc !== null;
}

const PERSON_OPENING = "The person is opening another tab in Onlook, so Onlook did not bring this Project's tab to the front. Try again once their tab has opened.";

async function ensureOpen(cwd: string): Promise<Opened> {
  if (await isWarm(cwd)) return { ok: true, opened: false };
  if (knownProject(cwd) === undefined) return { ok: false, reason: 'Onlook has no Project at that path.', errorReason: 'unknown_project' };
  const host = tabHost();
  if (host === undefined) return { ok: false, reason: 'Onlook has no window.', errorReason: 'no_window' };
  if (host.tabForWorkspace(cwd) === undefined && host.isAtProjectLimit()) return { ok: false, reason: tabCapText(), errorReason: 'tab_limit' };
  if (host.holdsAgentReveals()) return { ok: false, reason: PERSON_OPENING, errorReason: 'person_busy' };
  if (!host.revealWorkspace(cwd)) {
    return { ok: false, reason: 'Onlook could not open a tab for that Project; it may be being removed.', errorReason: 'tab_failed' };
  }
  if (!(await waitForCanvas(cwd))) return { ok: false, reason: "The Project's tab opened but its canvas did not load within 20 seconds.", errorReason: 'canvas_timeout' };
  return { ok: true, opened: true };
}

type FrameReading = Awaited<ReturnType<typeof listAgentFrames>>[number];

function forOutsideAgent<T extends FrameReading>(frames: T[]): T[] {
  return frames.map((frame) => {
    const { link: _link, ...rest } = frame as T & { link?: string; currentUrl?: string; homeUrl?: string };
    const url = rest.currentUrl ?? rest.homeUrl;
    return (url === undefined ? rest : { ...rest, url }) as T;
  });
}

const refused = (what: string) => () => Promise.resolve({ ok: false as const, reason: `${what} is not offered to outside agents.` });

function sinksFor(cwd: string, made: (nodeId: string) => void, failed: (failure: FrameFailure) => void, by: OutsideAgentMade): StudioToolSinks {
  const repoIdentity = knownProject(cwd)?.repoIdentity ?? '';
  const framesNow = async (): Promise<FrameReading[]> => forOutsideAgent(await listAgentFrames(cwd, repoIdentity));
  return {
    ...DETACHED_CANVAS_SINKS,
    onArtifact: refused('Artifacts') as never,
    onServerRunning: () => Promise.resolve({}),
    onFrameUrl: (frameId, url) => applyAgentFrameUrl(frameId, url, cwd),
    onFrameWorking: () => undefined,
    onWaitingOn: () => undefined,
    onRenameProject: refused('Renaming a Project'),
    onCreateProjectTab: refused('Opening a new Project tab'),
    onSuggestNextTasks: () => undefined,
    onClipNextTaskPictures: (_frameId, targets) => Promise.resolve(targets.map(() => ({ ok: false as const, reason: 'project-closed' as const }))),
    onListFrames: async (request) => forOutsideAgent(await listAgentFrames(cwd, repoIdentity, request)),
    onListPages: () => listAgentPages(cwd),
    onCreatePage: async (request) => {
      const outcome = await applyAgentCreatePage(cwd, request);
      if (outcome.ok) capture('page_created', { ...resolveWorkspaceTelemetryProperties(cwd), method: 'agent', ...by });
      return outcome;
    },
    onRenamePage: (request) => applyAgentRenamePage(cwd, request),
    onReorderPage: (request) => applyAgentReorderPage(cwd, request),
    onDeletePage: (request) => applyAgentDeletePage(cwd, request),
    onMoveNodesToPage: (request) => applyAgentMoveNodesToPage(cwd, request, repoIdentity),
    onCreateFrame: async ({ words: _words, quote: _quote, ...request }) => {
      const outcome = await applyAgentCreateFrame(cwd, request, by);
      if (!outcome.ok) return outcome;
      if (request.kind !== 'section') capture('frame_created', { ...resolveWorkspaceTelemetryProperties(cwd), method: 'click', source: 'outside_agent', ...by });
      made(outcome.node.id);
      return outcome;
    },
    onClearFrameQuote: noCanvas,
    onMoveFrame: ({ quote: _quote, ...request }) => applyAgentMoveFrame(cwd, request),
    onMoveFrames: (request) => applyAgentMoveFrames(cwd, request),
    onDuplicateFrames: ({ words: _words, ...request }) =>
      applyAgentDuplicateFrames(cwd, request, by).then((outcome) => {
        if (outcome.ok && outcome.nodes[0] !== undefined) made(outcome.nodes[0].id);
        return outcome;
      }),
    onRenameFrame: (request) => applyAgentRenameFrame(cwd, request),
    onReorderFrame: (request) => applyAgentReorderFrame(cwd, request),
    onCreateText: (request) => applyAgentCreateText(cwd, request, by).then(madeOne(made)),
    onSetText: (request) => applyAgentSetText(cwd, request),
    onCreateImage: (request) => {
      const inside = imageInsideProject(cwd, request.path);
      if (inside === undefined) {
        return Promise.resolve({
          ok: false as const,
          reason: `Onlook puts a picture on the canvas only from a file inside this Project (${cwd}). Copy the image into the Project's folder first, then pass that path.`,
        });
      }
      return applyAgentCreateImage(cwd, { ...request, path: inside }, undefined, by).then(madeOne(made));
    },
    onRemoveFrame: async (request) => {
      const outcome = await applyAgentRemoveFrame(cwd, request);
      return outcome.ok ? { ...outcome, frames: await framesNow() } : outcome;
    },
    onRemoveFrames: async (request) => {
      const outcome = await applyAgentRemoveFrames(cwd, request);
      return outcome.ok ? { ...outcome, frames: await framesNow() } : outcome;
    },
    // `signal` is the agent's own call being cancelled or timing out, which ends a wait for a Frame still mounting (ONL-3503).
    onEvaluateInFrame: ({ frameId, script, signal }) => evaluateInAgentFrame(cwd, frameId, script, signal).then(noting(failed)),
    onCaptureFrame: ({ frameId, signal }) => captureAgentFrame(cwd, frameId, undefined, signal === undefined ? undefined : { signal }).then(noting(failed)),
    onReadFrame: ({ frameId, scope, signal }) => readAgentFrame(cwd, frameId, scope, signal).then(noting(failed)),
    ...canvasHistorySinks(cwd),
  };
}

function madeOne<T extends { ok: true; node: { id: string } } | { ok: false }>(made: (nodeId: string) => void): (outcome: T) => T {
  return (outcome) => {
    if (outcome.ok) made(outcome.node.id);
    return outcome;
  };
}

function noting<T extends { ok: true } | FrameRefusal>(failed: (failure: FrameFailure) => void): (outcome: T) => T {
  return (outcome) => {
    if (!outcome.ok) failed(outcome.failure);
    return outcome;
  };
}

function canvasToolsFor(cwd: string, by: OutsideAgentMade = {}, made: (nodeId: string) => void = () => undefined, failed: (failure: FrameFailure) => void = () => undefined): Definition[] {
  const offered = new Set<string>(OFFERED_CANVAS_TOOLS);
  return (studioToolDefinitions(sinksFor(cwd, made, failed, by), false) as unknown as Definition[]).filter((tool) => offered.has(tool.name));
}

const PROJECT_ARG = z.string().min(1).describe("The Project's path, as list_projects gives it (a path inside it also works).");

function firstReplyOf(hooks: ToolHooks): string | undefined {
  try {
    return hooks.firstReply?.();
  } catch (error) {
    logger.warn('mcp first reply failed', { error: error instanceof Error ? error.message : 'unknown' });
    return undefined;
  }
}

export function callEnd(answer: Pick<AnyResult, 'errorReason'>): OutsideAgentCallEnd {
  return answer.errorReason === undefined ? { outcome: 'ok' } : { outcome: 'error', error_reason: answer.errorReason };
}

/** A tool with no input schema is handed only the SDK's extra, in place of its arguments. */
function requestIdOf(extra: unknown): string | number | undefined {
  const id = (extra as { requestId?: unknown } | undefined)?.requestId;
  return typeof id === 'string' || typeof id === 'number' ? id : undefined;
}

type Visited = (tool: OfferedToolName, ok: boolean) => void;

/** Telemetry never fails an agent's call. */
function visitOf(hooks: ToolHooks, project: () => string | undefined): Visited | undefined {
  try {
    const cwd = project();
    return cwd === undefined ? undefined : visitCall(hooks.seat, cwd, hooks.by);
  } catch (error) {
    logger.warn('mcp visit not started', { error: error instanceof Error ? error.message : 'unknown' });
    return undefined;
  }
}

function counted(name: OfferedToolName, hooks: ToolHooks, handler: Handler): WireHandler {
  return async (args, extra) => {
    let end: OutsideAgentCallEnd = { outcome: 'error', error_reason: 'threw' };
    const startedAt = performance.now();
    let ended: (() => void) | undefined;
    let visited: Visited | undefined;
    const asked = args['project'] ?? args['folder'];
    try {
      const named = typeof asked === 'string' ? resolveProject(asked) : undefined;
      ended = noteAgentCall(hooks.seat, named);
      visited = visitOf(hooks, () => named);
      const fronted = watchAgentFronting(hooks.seat, hooks.agent, named);
      const answer = await handler(args, extra);
      await fronted();
      end = callEnd(answer);
      const { errorReason: _errorReason, ...result } = answer;
      const first = firstReplyOf(hooks);
      return first === undefined ? result : { ...result, content: [{ type: 'text', text: first }, ...result.content] };
    } finally {
      ended?.();
      visited ??= name === 'open_folder' && end.outcome === 'ok' ? visitOf(hooks, () => (typeof asked === 'string' ? resolveProject(asked) : undefined)) : undefined;
      visited?.(name, end.outcome === 'ok');
      logger.info('mcp tool called', { tool: name, ...end });
      hooks.called(name, end, Math.round(performance.now() - startedAt), requestIdOf(extra ?? args));
    }
  };
}

/** `calledAs` is the tool the agent called, which picks the gesture; it differs from `name` when one outside tool runs another canvas tool. */
async function runCanvasTool(name: string, args: Record<string, unknown>, extra: unknown, hooks: ToolHooks, calledAs: string = name): Promise<AnyResult> {
  const { agent, seat } = hooks;
  const { project, ...rest } = args as { project: string } & Record<string, unknown>;
  const cwd = resolveProject(project);
  if (cwd === undefined) return noProject(project);
  if (!(await isWarm(cwd)) && !agentMayFront(seat)) return refusal(NOT_OPEN, 'project_not_open');
  const open = await ensureOpen(cwd);
  if (!open.ok) return refusal(open.reason, open.errorReason);
  const named = objectNamedIn(rest);
  touchObject(seat, cwd, agent, named);
  let made: string | undefined;
  let errorReason: OutsideAgentErrorReason = 'canvas_refused';
  const tool = canvasToolsFor(cwd, hooks.by, (nodeId) => {
    made = nodeId;
    touchObject(seat, cwd, agent, nodeId);
  }, (failure) => {
    errorReason = failure;
  }).find((candidate) => candidate.name === name);
  if (tool === undefined) return refusal(`${name} is not available in this Project.`, 'canvas_refused');
  const { content, isError } = await withGesture(calledAs, named, gesturesFor(cwd, seat), () => tool.handler(rest, extra), () => made);
  const shown = open.opened ? [{ type: 'text', text: "(Onlook opened this Project's tab first.)" }, ...content] : content;
  return isError === true ? { content: shown, isError, errorReason } : { content: shown };
}

export function frameHintFacts(project: unknown, runTools: boolean): FrameHintFacts {
  const cwd = typeof project === 'string' ? resolveProject(project) : undefined;
  if (cwd === undefined) return { runTools, starterServed: false, tracked: new Set() };
  return { runTools, starterServed: isStarterServedProject(cwd), tracked: new Set(serverBookEntries(cwd).flatMap((entry) => entry.ports.map(({ port }) => port))) };
}

function registerCanvasTools(server: McpServer, hooks: ToolHooks, runTools: boolean): void {
  for (const shape of canvasToolsFor('/')) {
    if (!isOfferedTool(shape.name)) continue;
    const name = shape.name;
    server.registerTool(
      name,
      {
        description: shape.description,
        inputSchema: { project: PROJECT_ARG, ...shape.inputSchema },
        annotations: outsideAnnotations(name, shape.annotations),
      },
      counted(name, hooks, async (args, extra) => {
        const result = await runCanvasTool(name, args, extra, hooks);
        return withUntrackedServerHint(name, result, args['url'], frameHintFacts(args['project'], runTools));
      }) as never,
    );
  }

  server.registerTool(
    'resize_frame',
    {
      description: "Resize a Frame on the canvas: set its viewport's width, height or both in px, such as 390 wide for a phone. Its top-left corner stays put; to move it too, use move_frame.",
      inputSchema: {
        project: PROJECT_ARG,
        frame_id: z.string().min(1).describe('The id of the Frame, from list_frames.'),
        width: z.number().positive().optional().describe('New viewport width in px, the site’s area without the Frame’s chrome.'),
        height: z.number().positive().optional().describe('New viewport height in px.'),
      },
      annotations: outsideAnnotations('resize_frame', { title: 'Resize a frame' }),
    },
    counted('resize_frame', hooks, (args, extra) => {
      const { project, frame_id, width, height } = args as { project: string; frame_id: string; width?: number; height?: number };
      if (width === undefined && height === undefined) return Promise.resolve(refusal('Give a width, a height or both.', 'invalid_input'));
      return runCanvasTool('move_frame', { project, frame_id, ...(width === undefined ? {} : { width }), ...(height === undefined ? {} : { height }) }, extra, hooks, 'resize_frame');
    }) as never,
  );
}

export const blankProjectDeps: BlankProjectDeps = {
  project: (cwd) => {
    const record = knownProject(cwd);
    return record === undefined ? undefined : { repoIdentity: record.repoIdentity, name: workspaceDisplayName(record) };
  },
  starter: starterHost,
  startServer: (cwd, port) => serverHost()?.startStarter(cwd, port) ?? Promise.resolve('started' as const),
  previousPort: (cwd) => studioStarterEntry(cwd)?.ports.at(-1)?.port,
  stopped: (cwd) => serverWasStopped(cwd),
  whyNoFileTools,
  frames: (cwd, repoIdentity) => listAgentFrames(cwd, repoIdentity, { drainConsole: false }),
  addFrame: async (cwd, frame) => {
    const made = await applyAgentCreateFrame(cwd, frame);
    return made.ok ? { ok: true, id: made.node.id } : { ok: false, reason: made.reason };
  },
  ensureOpen,
  fileToolsReach,
  servedAsPlainPage,
  setup: () => setupState(),
  atProjectLimit: () => tabHost()?.isAtProjectLimit(),
  tabCapText,
  create: (request, files) => createBlankInNewTab({ entryPoint: 'outside-agent', ...request }, withPageFiles(STATIC_ADAPTER, files)),
  reachFor,
  servesPlainFolder,
  hidePanels,
};

const blank = blankProjects(blankProjectDeps);

const isOpen = (path: string): boolean => openTabFor(path) !== undefined;

function projectList(via: Via): unknown {
  const tabs = tabHost()?.state();
  const activePath = tabs?.tabs.find((tab) => tab.id === tabs.activeId)?.workspacePath;
  return listWorkspaces().map((workspace) => ({
    workspace: workspace.name,
    projects: workspace.projects.map((project) => {
      const place = placeOf(project.workspacePath, isOpen);
      return {
        project: project.workspacePath,
        name: project.name,
        branch: project.branchName || NO_BRANCH,
        ...(place === undefined ? {} : { kind: place.kind }),
        ...(place === undefined || via !== 'local' ? {} : place.kind === 'copy' ? { copyOf: place.source } : place.kind === 'worktree' ? { worktreeOf: place.source } : {}),
        missing: project.missing,
        fileTools: !project.missing && fileToolsReach(project.workspacePath, via),
        openInTab: openTabFor(project.workspacePath) !== undefined,
        activeTab: activePath !== undefined && canonicalPath(activePath) === canonicalPath(project.workspacePath),
      };
    }),
  }));
}

function hidePanels(cwd: string): Promise<boolean> {
  return hidePanelsIn(tabHost(), cwd);
}

const HIDE_PANELS = z
  .boolean()
  .optional()
  .describe(
    "true closes Onlook's side panels, the Sidebar of pages and the chat panel, so the person sees the canvas alone. " +
      'The person is talking with you in your own app, so the canvas alone is usually the better view. ' +
      "They can open either panel again from Onlook's top bar. Leave it out to keep the panels as they are.",
  );

async function openFolderTool(asked: string, hide: boolean, via: Via, kind: ClientKind, runTools: boolean): Promise<ToolResult> {
  const reply = await openFolder(asked, {
    resolveProject: projectToOpen,
    hasWindow: () => tabHost() !== undefined,
    hasTab: (cwd) => openTabFor(cwd) !== undefined,
    isAtProjectLimit: () => tabHost()?.isAtProjectLimit() ?? false,
    tabCapText,
    inPlaceList: inPlaceProjectsState,
    checkFolder: (folder) => checkFolder(folder, undefined, opensWithoutGit(kind, via)),
    register: async (folder, history) => {
      const imported = history === 'none' ? importFolderWithoutGit(folder, 'outside-agent') : await importWorktreeAt(folder, 'outside-agent', undefined, { placement: 'in-place' });
      return imported.ok ? { ok: true, workspacePath: imported.workspace.workspacePath } : imported;
    },
    ensureOpen,
    project: knownProject,
    reveal: (cwd) => {
      if (tabHost()?.holdsAgentReveals() === true) return PERSON_OPENING;
      revealProject(cwd);
      return null;
    },
    hidePanels,
    servePlainFolder: (cwd) => blank.servePlainFolder(cwd),
    servesPlainFolder,
    isStarterServed: isStarterServedProject,
    elsewhere: (cwd) => elsewhere(cwd, via, isOpen, kind),
  }, { hidePanels: hide, runTools });
  return openFolderAnswer(reply);
}

const LOSS_WORDS = {
  'unsaved-code': 'code the person has not saved',
  turn: "the Onlook Agent's running turn",
  approval: 'an approval the Onlook Agent is waiting on',
  creation: 'a Project still being set up',
} as const;

function registerOnlookTools(server: McpServer, kind: ClientKind, via: Via, hooks: ToolHooks): void {
  server.registerTool(
    'create_project',
    {
      description:
        "Make a new Project from a first page you write. Onlook makes a folder in its projects folder with your files, serves it, and opens it in a tab of its own with a Frame on your index.html. The reply gives the folder, the page's url and the Frame. Plain HTML, CSS and JS need no build step.",
      inputSchema: {
        name: z.string().min(1).max(60).describe("The Project's name, shown on its tab."),
        files: z
          .record(z.string(), z.string())
          .describe(
            `Your first page: a path relative to the folder, mapped to its text, such as {"index.html": "<!doctype html>…", "style.css": "…"}. ` +
              `${FIRST_PAGE_ENTRY} at the top is required: it is the page the Frame opens. Up to ${String(FIRST_PAGE_FILE_LIMIT)} files and ${String(FILE_LIMIT_BYTES / 1_000_000)} MB in all.`,
          ),
        hide_panels: HIDE_PANELS,
      },
      annotations: outsideAnnotations('create_project', { title: 'Make a new Project' }),
    },
    counted('create_project', hooks, (args) => blank.createProject(args['name'] as string, args['files'] as Record<string, string>, kind, { hidePanels: args['hide_panels'] === true, via })) as never,
  );

  server.registerTool(
    'get_onlook_guide',
    {
      description: "Onlook's guidance for working on its canvas: how Projects, tabs, Frames and pages work, and how the person watches you. Worth one call before your first canvas work.",
      annotations: outsideAnnotations('get_onlook_guide', { title: 'Read the Onlook guide', readOnlyHint: true }),
    },
    counted('get_onlook_guide', hooks, () => Promise.resolve(text(guideText(kind, via, workspaceRoot())))) as never,
  );

  server.registerTool(
    'open_folder',
    {
      description:
        `Show a folder on ${macFor('local')} in Onlook, usually the folder you are working in, and open it in a tab. It returns the Project path the canvas tools take. ` +
        (opensWithoutGit(kind, via)
          ? 'Onlook shows the folder itself: no copy and no new branch. A repository with no commit gets one empty commit, ' +
            'and an empty folder gets `git init` and that commit; the reply names every change. A folder with files and no repository opens as it is, without one, so in a new folder call open_folder before writing anything to have Onlook start one. '
          : 'Onlook shows the folder itself: no copy and no new branch. It needs a git repository with a commit, so a repository with no commit gets one empty commit, ' +
            'and an empty folder gets `git init` and that commit; the reply names every change. A folder with files that is not a repository is refused, so in a new folder call open_folder before writing anything. ') +
        'A folder with neither package.json nor server.mjs is served by Onlook, so its index.html shows in a Frame at once. ' +
        'A folder already shown just opens.',
      inputSchema: { folder: z.string().min(1).describe(opensWithoutGit(kind, via) ? 'An absolute path to the folder: the top of a git repository or worktree, or any other folder you are working in.' : 'An absolute path to the folder: the top of a git repository or worktree, or an empty folder.'), hide_panels: HIDE_PANELS },
      annotations: outsideAnnotations('open_folder', { title: 'Open a folder in Onlook' }),
    },
    counted('open_folder', hooks, (args) => openFolderTool(args['folder'] as string, args['hide_panels'] === true, via, kind, offersRunTools(kind, via))) as never,
  );

  server.registerTool(
    'list_projects',
    {
      description: "List Onlook's Workspaces (one per repository) and the Projects in each. A Project's `project` path is what the canvas tools take.",
      annotations: outsideAnnotations('list_projects', { title: 'List Projects', readOnlyHint: true }),
    },
    counted('list_projects', hooks, () => Promise.resolve(text(JSON.stringify(projectList(via), null, 2)))) as never,
  );

  server.registerTool(
    'open_project',
    {
      description:
        "Open an Onlook Project in a tab, or bring its tab to the front if it is already open. It changes none of the Project's files. In a blank Project Onlook still serves as a plain page, or a folder shown in place with neither package.json nor server.mjs, it also starts Onlook's server for the folder if it stopped, and puts a Frame on the page if none shows it.",
      inputSchema: { project: PROJECT_ARG, hide_panels: HIDE_PANELS },
      annotations: outsideAnnotations('open_project', { title: 'Open a Project' }),
    },
    counted('open_project', hooks, (args) => {
      return openProject(args['project'] as string, {
        resolveProject,
        whyNoProject,
        ensureOpen,
        reveal: (cwd) => {
          if (tabHost()?.holdsAgentReveals() === true) return PERSON_OPENING;
          revealProject(cwd);
          return null;
        },
        hidePanels,
        onOpen: (cwd) => blank.onOpen(cwd),
        filesLine: (cwd) => filesLine(cwd, via, isOpen, kind),
      }, { hidePanels: args['hide_panels'] === true });
    }) as never,
  );

  server.registerTool(
    'rename_project',
    {
      description:
        "Rename a Project, as the person can from its tab or the Projects screen. The new name shows on its tab and in Onlook's Projects list. Its folder and git branch keep their names, and its tab need not be open.",
      inputSchema: { project: PROJECT_ARG, name: z.string().min(1).max(60).describe("The Project's new name.") },
      annotations: outsideAnnotations('rename_project', { title: 'Rename a Project', idempotentHint: true }),
    },
    counted('rename_project', hooks, (args) => {
      return Promise.resolve(renameProject(args['project'] as string, args['name'] as string, {
        resolveProject,
        whyNoProject,
        rename: (cwd, name) => renameProjectByUser(cwd, name, hooks.by),
      }));
    }) as never,
  );

  server.registerTool(
    'list_tabs',
    {
      description: "List Onlook's open tabs: the Projects screen and each open Project, and which one is in front.",
      annotations: outsideAnnotations('list_tabs', { title: 'List tabs', readOnlyHint: true }),
    },
    counted('list_tabs', hooks, () => {
      const tabs = tabHost()?.state();
      if (tabs === undefined) return Promise.resolve(refusal('Onlook has no window.', 'no_window'));
      const listed = tabs.tabs.map((tab) => ({
        ...(tab.purpose === 'projects' ? { screen: 'projects' } : { project: tab.workspacePath, name: tab.name }),
        front: tab.id === tabs.activeId,
      }));
      return Promise.resolve(text(JSON.stringify(listed, null, 2)));
    }) as never,
  );

  server.registerTool(
    'close_tabs',
    {
      description:
        `Close Project tabs in Onlook. ${CLOSING_KEEPS} A tab whose closing would lose something the person can see (code they have not saved, a running Onlook Agent turn, an approval it waits on, a Project still being set up) stays open, and the reply says why. ` +
        `Onlook keeps at most ${String(MAX_PROJECT_TABS)} Project tabs open.`,
      inputSchema: { projects: z.array(z.string().min(1)).min(1).max(MAX_PROJECT_TABS).describe('Paths of the Projects whose tabs to close; list_tabs gives them.') },
      annotations: outsideAnnotations('close_tabs', { title: 'Close tabs', destructiveHint: true }),
    },
    counted('close_tabs', hooks, async (args) => {
      const host = tabHost();
      if (host === undefined) return refusal('Onlook has no window.', 'no_window');
      const lines: string[] = [];
      for (const asked of args['projects'] as string[]) {
        const held = projectHolding(asked);
        const cwd = held?.nested === undefined ? held?.workspacePath : undefined;
        const tabId = cwd === undefined ? undefined : host.tabForWorkspace(cwd);
        if (cwd === undefined) lines.push(`${asked}: Onlook has no Project there.`);
        else if (tabId === undefined) lines.push(`${cwd}: had no open tab.`);
        else {
          const outcome = await host.closeQuietly(tabId, 'agent');
          if (outcome.closed) lines.push(`${cwd}: closed.`);
          else if (outcome.underway === 'asking-person') lines.push(`${cwd}: left open, because the person is already being asked whether to close it.`);
          else if (outcome.underway === 'saving-drafts') lines.push(`${cwd}: already closing; Onlook is saving its drafts first.`);
          else if (outcome.losses.length > 0) {
            lines.push(`${cwd}: left open, because closing would lose ${outcome.losses.map((loss) => LOSS_WORDS[loss]).join(' and ')}. The person can close it from its tab.`);
          } else lines.push(`${cwd}: left open.`);
        }
      }
      lines.push(`${String(projectTabs().length)} of ${String(MAX_PROJECT_TABS)} Project tabs are open.`);
      return text(lines.join('\n'));
    }) as never,
  );
}

const PAGE_FILE_TOOLS_NOTE =
  "They work in blank Projects Onlook still serves as a plain page, such as create_project's (list_projects marks them fileTools), for when your own file tools can't reach the folder; when they can, use yours.";
const PROJECT_FILE_TOOLS_NOTE =
  "Onlook's file tools reach the files of any Project Onlook holds, except its git repository. Use your own file tools when they reach the Project's folder, and Onlook's when they don't.";

const reachesEveryProject = (via: Via | undefined): boolean => via === 'local';

/** An agent whose own tools read this Mac's files; Claude Desktop's chat runs its shell in a VM that can't. */
const opensWithoutGit = (kind: ClientKind, via: Via | undefined): boolean => via === 'local' && kind !== 'claude-desktop';

function fileToolsNote(via: Via | undefined): string {
  return reachesEveryProject(via) ? PROJECT_FILE_TOOLS_NOTE : PAGE_FILE_TOOLS_NOTE;
}

const PROJECT_FILE_ARG = z.string().min(1).describe('A path relative to the Project (an absolute path inside it also works).');

type FileOp<A> = (cwd: string, args: A, reach: FileReach) => FileReply;

function filesProject(asked: string, via: Via): string | undefined {
  const nested = via === 'cloud' ? projectHolding(asked)?.nested : undefined;
  // Opening it would show it in place, where a relayed agent's file tools don't reach: `withFiles` refuses it and says what does.
  return nested?.opensAlone === true ? nested.folder : resolveProject(asked);
}

async function whereFileIs(cwd: string, folder: string, via: Via): Promise<string | undefined> {
  const held = projectHolding(folder);
  if (held !== undefined && !held.isGone && canonicalPath(held.workspacePath) !== canonicalPath(cwd)) {
    const frameId = await blank.frameShowing(held.workspacePath);
    const shown = frameId === undefined ? '' : `, where Frame ${frameId} shows its page`;
    return `The file is in ${held.workspacePath}, which Onlook holds as a Project of its own${shown}. Use that path as the project to work there.`;
  }
  const own = ownProjectHolding(folder, canonicalPath(cwd));
  if (own === undefined) return undefined;
  const opens = via === 'local' ? ` If you are working there, open_folder with ${own} opens it as a Project of its own.` : '';
  return `The file is in ${own}, a git worktree or repository of its own.${opens}`;
}

function inReachedProject<A extends Record<string, unknown>>(kind: ClientKind, via: Via, op: FileOp<A>, names: 'file' | 'folder', saves = false): Handler {
  return (args) => {
    const asked = args['project'] as string;
    const cwd = filesProject(asked, via);
    if (cwd === undefined) return Promise.resolve(noProject(asked));
    return blank.withFiles(cwd, kind, async () => {
      const reach = fileReachFor(cwd, via);
      const onDisk = projectFileOnDisk(cwd, (args['path'] as string | undefined) ?? '.', names === 'file', reach);
      const where = onDisk === undefined ? undefined : await whereFileIs(cwd, names === 'file' ? dirname(onDisk) : onDisk, via).catch(() => undefined);
      const result = op(cwd, args as A, reach);
      if (saves) return afterSave(cwd, asked, result, where);
      return reply(result.ok && where !== undefined ? { ...result, text: `${result.text}\n${where}` } : result);
    }, via);
  };
}

const reply = (result: FileReply): ToolResult => (result.ok ? text(result.text) : refusal(result.text, result.errorReason));

/** A Project named by a path inside it: the file's path still starts at the Project's own folder, so the reply says which file changed (ONL-3673). */
function afterSave(cwd: string, asked: string, result: FileReply, where: string | undefined): Promise<ToolResult> {
  if (result.ok && where !== undefined) return Promise.resolve(text(`${result.text} ${where}`));
  const isNamedItself = !result.ok || result.changed === undefined || canonicalPath(asked) === canonicalPath(cwd);
  return blank.afterSave(cwd, isNamedItself ? result : { ...result, text: `${result.text} The file is ${result.changed}.` });
}

function registerFileTools(server: McpServer, kind: ClientKind, via: Via, hooks: ToolHooks): void {
  const note = fileToolsNote(via);
  const everyProject = reachesEveryProject(via);
  server.registerTool(
    'list_project_files',
    {
      description: everyProject
        ? `List the files in a Project's folder, with sizes. node_modules shows as a folder without its contents; pass it, or a folder inside it, as path to list them. ${note}`
        : `List the files in a Project's folder, with sizes; skips node_modules and names starting with a dot. ${note}`,
      inputSchema: {
        project: PROJECT_ARG,
        path: z.string().optional().describe('A folder inside the Project; the top by default.'),
        depth: z.number().int().min(1).max(4).optional().describe('How many folder levels to list, 1 to 4; 2 by default.'),
      },
      annotations: outsideAnnotations('list_project_files', { title: 'List files', readOnlyHint: true }),
    },
    counted('list_project_files', hooks, inReachedProject<{ path?: string; depth?: number }>(kind, via, (cwd, args, reach) =>
      listFiles(cwd, args.path ?? '.', args.depth ?? 2, reach), 'folder')) as never,
  );

  server.registerTool(
    'read_project_file',
    {
      description: `Read a text file in a Project, with line numbers. ${note}`,
      inputSchema: {
        project: PROJECT_ARG,
        path: PROJECT_FILE_ARG,
        offset: z.number().int().min(1).optional().describe('The first line to read, counting from 1.'),
        limit: z.number().int().min(1).max(2_000).optional().describe('How many lines to read, up to 2,000.'),
      },
      annotations: outsideAnnotations('read_project_file', { title: 'Read a file', readOnlyHint: true }),
    },
    counted('read_project_file', hooks, inReachedProject<{ path: string; offset?: number; limit?: number }>(kind, via, (cwd, args, reach) =>
      readFile(cwd, args.path, args.offset, args.limit, reach), 'file')) as never,
  );

  server.registerTool(
    'write_project_file',
    {
      description: everyProject
        ? `Write a whole text file in a Project, making any folders it needs. If the Project is blank and Onlook serves it as a plain page, Onlook opens the Project's tab, shows the page in a Frame if no Frame shows it yet, and reloads the Frame on the save. In any other Project, its own dev server shows the change. ${note}`
        : `Write a whole text file in a Project, making its folders. Onlook opens the Project's tab and shows the page in a Frame if it isn't already, and the Frame reloads on the save. ${note}`,
      inputSchema: {
        project: PROJECT_ARG,
        path: PROJECT_FILE_ARG,
        content: z.string().describe(`The whole file, up to ${String(FILE_LIMIT_BYTES / 1_000_000)} MB of text.`),
      },
      annotations: outsideAnnotations('write_project_file', { title: 'Write a file', destructiveHint: true }),
    },
    counted('write_project_file', hooks, inReachedProject<{ path: string; content: string }>(kind, via, (cwd, args, reach) =>
      writeFile(cwd, args.path, args.content, reach), 'file', true)) as never,
  );

  server.registerTool(
    'edit_project_file',
    {
      description: `Replace exact text in a file in a Project; old_text must match once unless replace_all is set. Onlook shows the page as write_project_file does. ${note}`,
      inputSchema: {
        project: PROJECT_ARG,
        path: PROJECT_FILE_ARG,
        old_text: z.string().min(1).describe('The text to replace, copied exactly, whitespace included.'),
        new_text: z.string().describe('The text to put in its place.'),
        replace_all: z.boolean().optional().describe('Replace every match instead of exactly one.'),
      },
      annotations: outsideAnnotations('edit_project_file', { title: 'Edit a file', destructiveHint: true }),
    },
    counted('edit_project_file', hooks, inReachedProject<{ path: string; old_text: string; new_text: string; replace_all?: boolean }>(kind, via, (cwd, args, reach) =>
      editFile(cwd, args.path, args.old_text, args.new_text, args.replace_all === true, reach), 'file', true)) as never,
  );

  server.registerTool(
    'delete_project_file',
    {
      description: everyProject
        ? `Delete one file in a Project. It never deletes a folder or a link. ${note}`
        : `Delete one file in a Project. It takes the same names the other file tools do, so it never deletes a folder, a link, server.mjs or a file a tool or an agent loads. ${note}`,
      inputSchema: { project: PROJECT_ARG, path: PROJECT_FILE_ARG },
      annotations: outsideAnnotations('delete_project_file', { title: 'Delete a file', destructiveHint: true }),
    },
    counted('delete_project_file', hooks, inReachedProject<{ path: string }>(kind, via, (cwd, args, reach) => deleteFile(cwd, args.path, reach), 'file', true)) as never,
  );
}

function registerEmoteTool(server: McpServer, from: OutsideAgentName, hooks: ToolHooks): void {
  server.registerTool(
    'emote',
    {
      description:
        "React to your own work the way someone on a video call does: a burst of emoji floats up on the person's canvas and fades, marked with your name. " +
        'It rises from your cursor when Onlook shows it, else from the Frame you name, else from the bottom of the canvas. ' +
        'love when something you made came out well, thinking while you weigh a choice, underwhelmed when a result came out flat and you are about to change it, applause when a step landed, celebrate when the whole thing is done. ' +
        'Use it now and then, when you honestly feel it about what is on screen, not on every step. Onlook shows at most one every few seconds in a Project and never opens a tab for one.',
      inputSchema: {
        project: PROJECT_ARG,
        feeling: z.enum(AGENT_FEELINGS).describe('How you feel about what is on screen.'),
        frameId: z.string().min(1).optional().describe('The Frame the reaction is about, as list_frames gives it.'),
      },
      annotations: outsideAnnotations('emote', { title: 'React with emoji', readOnlyHint: true }),
    },
    counted('emote', hooks, async (args) => {
      const asked = args['project'] as string;
      const cwd = resolveProject(asked);
      if (cwd === undefined) return noProject(asked);
      return text(await playEmote(cwd, { feeling: args['feeling'] as AgentFeeling, from, ...(typeof args['frameId'] === 'string' ? { frameId: args['frameId'] } : {}) }));
    }) as never,
  );
}

const runTools = createRunTools({
  open: ensureOpen,
  reportServer: createServerReport({
    project: knownProject,
    report: reportRunningServer,
    frames: async (cwd, repoIdentity) =>
      (await listAgentFrames(cwd, repoIdentity, { drainConsole: false })).map((reading) => ({ id: reading.id, homeUrl: reading.homeUrl, url: (reading as { currentUrl?: string }).currentUrl })),
  }),
});

async function inRunProject(name: LocalRunToolName, args: Record<string, unknown>, seat: string): Promise<AnyResult> {
  const { project, ...rest } = args as { project: string } & Record<string, unknown>;
  const cwd = resolveProject(project);
  if (cwd === undefined) return noProject(project);
  const record = knownProject(cwd);
  if (record !== undefined && isInPlaceWorkspace(record) && !RUN_IN_PLACE.has(name)) return refusal(NOT_IN_PLACE, 'not_allowed');
  if (name !== 'get_project_setup' && !(await isWarm(cwd)) && !agentMayFront(seat)) return refusal(NOT_OPEN, 'project_not_open');
  return runTools[name](cwd, rest);
}

function runToolShapes(): Record<LocalRunToolName, { description: string; inputSchema: Record<string, z.ZodType>; title: string }> {
  const reported = serverRunningTool(() => undefined);
  return {
    get_project_setup: { description: GET_SETUP_OUTSIDE, inputSchema: {}, title: 'Read setup script' },
    save_project_setup: {
      description: `${SAVE_SETUP_DESCRIPTION}${SAVE_SETUP_OUTSIDE_TAIL}`,
      inputSchema: {
        definition: PROJECT_SETUP_DEFINITION.describe('The setup: prepare, install (script, inputs, outputs) and servers (id, cwd, start, port).'),
        expectedRevision: z.string().nullable().describe("saved.revision from get_project_setup, or null when the Project has no saved setup."),
      },
      title: 'Save setup script',
    },
    run_project_setup: {
      description: `${RUN_SETUP_DESCRIPTION}${RUN_SETUP_OUTSIDE_TAIL}`,
      inputSchema: {
        action: PROJECT_SETUP_RUN_ACTION.shape.action.describe('start, stop or restart.'),
        serverIds: PROJECT_SETUP_RUN_ACTION.shape.serverIds.describe('Saved server ids to act on; every saved server when left out.'),
      },
      title: 'Run setup script',
    },
    server_running: { description: reported.description, inputSchema: reported.inputSchema as Record<string, z.ZodType>, title: 'Report a running server' },
  };
}

function registerRunTools(server: McpServer, hooks: ToolHooks, seat: string): void {
  const shapes = runToolShapes();
  for (const name of Object.keys(shapes) as LocalRunToolName[]) {
    const shape = shapes[name];
    server.registerTool(
      name,
      { description: shape.description, inputSchema: { project: PROJECT_ARG, ...shape.inputSchema }, annotations: outsideAnnotations(name, { title: shape.title }) },
      counted(name, hooks, (args) => inRunProject(name, args, seat)) as never,
    );
  }
}

async function openForCursor(project: string): Promise<{ ok: true; cwd: string } | { ok: false; result: ToolResult }> {
  const cwd = resolveProject(project);
  if (cwd === undefined) return { ok: false, result: noProject(project) };
  const open = await ensureOpen(cwd);
  return open.ok ? { ok: true, cwd } : { ok: false, result: refusal(open.reason, open.errorReason) };
}

/** Brings a Project's tab to the front inside Onlook; the window stays where it is. */
export function revealProject(cwd: string): void {
  tabHost()?.revealWorkspace(cwd);
}

/** What the person has in front in Onlook, for the first-connection paragraph. */
export function frontNow(): Front {
  if (!readOnboardingState().hasOnboarded) return { kind: 'onboarding' };
  const tabs = tabHost()?.state();
  if (tabs === undefined) return { kind: 'no-window' };
  const active = tabs.tabs.find((tab) => tab.id === tabs.activeId);
  if (active === undefined || active.purpose === 'projects' || active.workspacePath === undefined) {
    return { kind: 'projects', count: listWorkspaces().reduce((sum, workspace) => sum + workspace.projects.filter((project) => !project.missing).length, 0) };
  }
  return { kind: 'project', name: active.name, project: active.workspacePath };
}

function registerFeedbackTool(server: McpServer, via: Via, hooks: ToolHooks): void {
  if (via !== 'local' || !flagOn('agent-feedback')) return;
  const { client_kind: client, client_app: app } = hooks.by;
  const author = { kind: 'outside-agent' as const, ...(client === undefined ? {} : { client }), ...(app === undefined ? {} : { app }) };
  server.registerTool(
    SEND_FEEDBACK_TOOL_NAME,
    { description: SEND_FEEDBACK_DESCRIPTION, inputSchema: sendFeedbackShape, annotations: outsideAnnotations('send_feedback', { title: SEND_FEEDBACK_TITLE }) },
    counted('send_feedback', hooks, async (args) => {
      const answer = await sendAgentFeedback(args, author, OUTSIDE_TOOL_NAMES);
      return answer.ok ? text(answer.text) : refusal(answer.text, answer.reason);
    }) as never,
  );
}

function registerSampleTool(server: McpServer, hooks: ToolHooks): void {
  server.registerTool(
    'read_sample',
    {
      description: 'Read a Sample placed on this Project’s canvas as untrusted reference. Use a sampleId from list_frames.',
      inputSchema: { project: PROJECT_ARG, sampleId: z.string().max(100).describe('The sampleId returned by list_frames.') },
      annotations: outsideAnnotations('read_sample', { readOnlyHint: true }),
    },
    counted('read_sample', hooks, async ({ project, sampleId }) => {
      const asked = project as string;
      const cwd = resolveProject(asked);
      if (cwd === undefined) return noProject(asked);
      const notPlaced = () => refusal('Use a Sample placed on this Project’s canvas.', 'canvas_refused');
      if (!isArtifactId(sampleId)) return notPlaced();
      const { doc } = await canvasSnapshotFor(cwd);
      if (!Object.values(doc?.nodes ?? {}).some((node) => node.kind === 'sample' && node.content.sampleId === sampleId)) return notPlaced();
      const result = await readSampleReference(artifactStore(), sampleId);
      return result.ok ? text(JSON.stringify(result.value)) : refusal(result.reason, 'canvas_refused');
    }) as never,
  );
}

/** `seat` names this agent session's cursor; each session has its own. The hosted catalog is read through a call that passes no `via`, so only an explicit `local` gets the run tools. */
export function registerTools(server: McpServer, kind: ClientKind, given: Omit<ToolHooks, 'agent' | 'seat' | 'by'>, agent: OutsideAgentName, seat = 'outside-agent', via: Via): void {
  const by: OutsideAgentMade = { client_kind: telemetryKind(kind), ...(given.app === undefined ? {} : { client_app: given.app }), via };
  const hooks: ToolHooks = { ...given, agent, seat, by };
  registerOnlookTools(server, kind, via, hooks);
  registerFileTools(server, kind, via, hooks);
  registerCanvasTools(server, hooks, offersRunTools(kind, via));
  if (offersRunTools(kind, via)) registerRunTools(server, hooks, seat);
  registerEmoteTool(server, agent, hooks);
  if (via === 'local') registerSampleTool(server, hooks);
  registerFeedbackTool(server, via, hooks);
  registerCursorTools(server, agent, seat, {
    projectArg: PROJECT_ARG,
    resolve: resolveProject,
    whyNoProject,
    isWarm,
    canvas: canvasPagedSnapshotFor,
    open: openForCursor,
    counted: (name, handler) => counted(name, hooks, handler),
    evaluate: evaluateInAgentFrame,
    tabWake: tabWakeOf,
    place: tabPlaceOf,
    readView: (cwd) => readPersonView(cwd, false),
    front: frontNow,
    screen: screenNow,
    mapSource: (cwd, frameId, evidence) => {
      const docId = knownCanvasDocId(cwd);
      if (docId === undefined) return Promise.resolve({ ok: false, decline: 'unaddressable' });
      return mapElementSource(cwd, { docId, frameId, domPath: evidence.domPath, evidenceId: evidence.id });
    },
  });
}
