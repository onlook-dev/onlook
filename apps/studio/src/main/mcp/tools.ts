import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { MAX_PROJECT_TABS, workspaceDisplayName } from '@studio/events';
import { DETACHED_CANVAS_SINKS, noCanvas } from '../agent-host/canvas-tools.js';
import { canvasHistorySinks } from '../agent-host/canvas-history-sinks.js';
import { studioToolDefinitions, type StudioToolSinks } from '../agent-host/studio-tools.js';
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
  captureAgentFrame,
  evaluateInAgentFrame,
  listAgentFrames,
  listAgentPages,
  readAgentFrame,
} from '../canvas/index.js';
import { basename } from 'node:path';
import { canonicalPath } from '../lib/canonical-path.js';
import { log } from '../log/index.js';
import { hasReachedProduct } from '../onboarding/reached.js';
import { isStarterServedProject, serverHost, studioStarterEntry } from '../server/index.js';
import { isContainedIn } from '../server/owner.js';
import { withPageFiles } from '../starter/adapter.js';
import { STATIC_ADAPTER } from '../starter/adapters/static.js';
import { starterHost } from '../starter/index.js';
import { STARTER_SERVER_FILE } from '../starter/scaffold.js';
import { tabHost } from '../tabs/host.js';
import { createBlankInNewTab } from '../workspace/create-blank.js';
import { importWorktreeAt } from '../workspace/import.js';
import { slugify } from '../workspace/naming.js';
import { normalizeProjectName } from '../workspace/rename.js';
import { inPlaceProjectsState, knownProject, listWorkspaces, servesPlainFolder } from '../workspace/store.js';
import { checkFirstPage, editFile, FILE_LIMIT_BYTES, FIRST_PAGE_ENTRY, FIRST_PAGE_FILE_LIMIT, listFiles, readFile, writeFile, type FileReply } from './files.js';
import { prepareFolder } from './folder.js';
import { openFolder } from './open-folder.js';
import { imageInsideProject, madeBlank } from './inside.js';
import { guideText, reachFor } from './primer.js';
import type { OutsideAgentClientKind } from '../telemetry/events.js';
import { isOfferedTool, OFFERED_CANVAS_TOOLS, outsideAnnotations, type OfferedToolName, type ToolAnnotations } from './offered.js';

const logger = log('mcp');

type ToolResult = { content: { type: 'text'; text: string }[]; isError?: true };
type AnyResult = { content: unknown[]; isError?: boolean };
type Handler = (args: Record<string, unknown>, extra: unknown) => Promise<AnyResult>;

interface Definition {
  name: string;
  description: string;
  inputSchema: Record<string, z.ZodType>;
  annotations?: ToolAnnotations;
  handler: Handler;
}

type ToolOutcome = 'ok' | 'error';

export interface ToolHooks {
  called: (tool: OfferedToolName, outcome: ToolOutcome) => void;
}

function text(value: string, isError = false): ToolResult {
  return { content: [{ type: 'text', text: value }], ...(isError ? { isError: true as const } : {}) };
}

function resolveProject(path: string): string | undefined {
  const asked = canonicalPath(path);
  for (const workspace of listWorkspaces()) {
    for (const project of workspace.projects) {
      if (project.missing) continue;
      if (isContainedIn(asked, canonicalPath(project.workspacePath))) return project.workspacePath;
    }
  }
  return undefined;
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

function tabCapText(): string {
  const open = projectTabs()
    .map((tab) => `- ${tab.name}: ${tab.project}${tab.front ? ' (front)' : ''}`)
    .join('\n');
  return (
    `Onlook keeps at most ${String(MAX_PROJECT_TABS)} Project tabs open, and ${String(MAX_PROJECT_TABS)} are open:\n${open}\n` +
    `close_tabs closes tabs by Project path. ${CLOSING_KEEPS}`
  );
}

async function ensureOpen(cwd: string): Promise<{ ok: true; opened: boolean } | { ok: false; reason: string }> {
  if (openTabFor(cwd) !== undefined && (await canvasPagedSnapshotFor(cwd)).doc !== null) return { ok: true, opened: false };
  const record = knownProject(cwd);
  if (record === undefined) return { ok: false, reason: 'Onlook has no Project at that path.' };
  const host = tabHost();
  if (host === undefined) return { ok: false, reason: 'Onlook has no window.' };
  if (host.tabForWorkspace(cwd) === undefined && host.isAtProjectLimit()) return { ok: false, reason: tabCapText() };
  if (!host.revealWorkspace({ repoIdentity: record.repoIdentity, workspaceName: record.workspaceName })) {
    return { ok: false, reason: 'Onlook could not open a tab for that Project; it may be being removed.' };
  }
  if (!(await waitForCanvas(cwd))) return { ok: false, reason: "The Project's tab opened but its canvas did not load within 20 seconds." };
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

function sinksFor(cwd: string): StudioToolSinks {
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
    onCreatePage: (request) => applyAgentCreatePage(cwd, request),
    onRenamePage: (request) => applyAgentRenamePage(cwd, request),
    onReorderPage: (request) => applyAgentReorderPage(cwd, request),
    onDeletePage: (request) => applyAgentDeletePage(cwd, request),
    onMoveNodesToPage: (request) => applyAgentMoveNodesToPage(cwd, request, repoIdentity),
    onCreateFrame: ({ words: _words, quote: _quote, ...request }) => applyAgentCreateFrame(cwd, request),
    onClearFrameQuote: noCanvas,
    onMoveFrame: ({ quote: _quote, ...request }) => applyAgentMoveFrame(cwd, request),
    onMoveFrames: (request) => applyAgentMoveFrames(cwd, request),
    onDuplicateFrames: ({ words: _words, ...request }) => applyAgentDuplicateFrames(cwd, request),
    onRenameFrame: (request) => applyAgentRenameFrame(cwd, request),
    onReorderFrame: (request) => applyAgentReorderFrame(cwd, request),
    onCreateText: (request) => applyAgentCreateText(cwd, request),
    onSetText: (request) => applyAgentSetText(cwd, request),
    onCreateImage: (request) => {
      const inside = imageInsideProject(cwd, request.path);
      if (inside === undefined) {
        return Promise.resolve({
          ok: false as const,
          reason: `Onlook puts a picture on the canvas only from a file inside this Project (${cwd}). Copy the image into the Project's folder first, then pass that path.`,
        });
      }
      return applyAgentCreateImage(cwd, { ...request, path: inside });
    },
    onRemoveFrame: async (request) => {
      const outcome = await applyAgentRemoveFrame(cwd, request);
      return outcome.ok ? { ...outcome, frames: await framesNow() } : outcome;
    },
    onRemoveFrames: async (request) => {
      const outcome = await applyAgentRemoveFrames(cwd, request);
      return outcome.ok ? { ...outcome, frames: await framesNow() } : outcome;
    },
    onEvaluateInFrame: ({ frameId, script }) => evaluateInAgentFrame(cwd, frameId, script),
    onCaptureFrame: ({ frameId }) => captureAgentFrame(cwd, frameId),
    onReadFrame: ({ frameId, scope }) => readAgentFrame(cwd, frameId, scope),
    ...canvasHistorySinks(cwd),
  };
}

function canvasToolsFor(cwd: string): Definition[] {
  const offered = new Set<string>(OFFERED_CANVAS_TOOLS);
  return (studioToolDefinitions(sinksFor(cwd), false) as unknown as Definition[]).filter((tool) => offered.has(tool.name));
}

const PROJECT_ARG = z.string().min(1).describe("The Project's path, as list_projects gives it (a path inside it also works).");

function counted(name: OfferedToolName, hooks: ToolHooks, handler: Handler): Handler {
  return async (args, extra) => {
    let outcome: ToolOutcome = 'error';
    try {
      const result = await handler(args, extra);
      outcome = result.isError === true ? 'error' : 'ok';
      return result;
    } finally {
      logger.info('mcp tool called', { tool: name, outcome });
      hooks.called(name, outcome);
    }
  };
}

function registerCanvasTools(server: McpServer, hooks: ToolHooks): void {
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
        const { project, ...rest } = args as { project: string } & Record<string, unknown>;
        const cwd = resolveProject(project);
        if (cwd === undefined) return text(`Onlook has no Project at ${project}. list_projects lists the Projects it has.`, true);
        const open = await ensureOpen(cwd);
        if (!open.ok) return text(open.reason, true);
        const tool = canvasToolsFor(cwd).find((candidate) => candidate.name === name);
        if (tool === undefined) return text(`${name} is not available in this Project.`, true);
        const result = await tool.handler(rest, extra);
        return open.opened ? { ...result, content: [{ type: 'text', text: "(Onlook opened this Project's tab first.)" }, ...result.content] } : result;
      }) as never,
    );
  }
}

function servesPort(homeUrl: string | undefined, port: number): boolean {
  if (homeUrl === undefined) return false;
  try {
    const url = new URL(homeUrl);
    return url.port === String(port) && (url.hostname === 'localhost' || url.hostname === '127.0.0.1');
  } catch {
    return false;
  }
}

const NO_FRAME = 'It has no Frame yet: run its dev server and show it with create_frame by url.';

async function showBlankPage(cwd: string): Promise<string> {
  const starter = starterHost();
  const server = serverHost();
  const record = knownProject(cwd);
  if (starter === undefined || server === undefined || record === undefined) return '';
  let port = starter.portFor(cwd);
  if (port === undefined) {
    if (!starter.isPresent(cwd)) return `Onlook does not serve this folder: its ${STARTER_SERVER_FILE} is no longer Onlook's.`;
    await server.startStarter(cwd, studioStarterEntry(cwd)?.ports.at(-1)?.port).catch(() => undefined);
    port = starter.portFor(cwd);
    if (port === undefined) return 'Onlook could not start its server for this folder.';
  }
  const url = `http://localhost:${String(port)}`;
  const shown = (await listAgentFrames(cwd, record.repoIdentity)).find((frame) => servesPort(frame.homeUrl, port));
  if (shown !== undefined) return `Onlook serves this folder at ${url}, and Frame ${shown.id} shows it, reloading on every save in the folder.`;
  const made = await applyAgentCreateFrame(cwd, { url, name: workspaceDisplayName(record) });
  if (!made.ok) return `Onlook serves this folder at ${url}, but no Frame shows it: ${made.reason}`;
  return `Onlook serves this folder at ${url} and put Frame ${made.node.id} on the canvas to show it, reloading on every save in the folder.`;
}

const MADE_NOTHING = 'Onlook made nothing.';

async function createProject(name: string, files: Record<string, string>, kind: OutsideAgentClientKind): Promise<ToolResult> {
  const page = checkFirstPage(files);
  if (!page.ok) return text(`${MADE_NOTHING} ${page.reason}`, true);
  const displayName = normalizeProjectName(name);
  const workspaceName = slugify(displayName);
  if (workspaceName === '') return text(`${MADE_NOTHING} Give the Project a name with letters or digits in it.`, true);
  const host = tabHost();
  if (host === undefined) return text(`${MADE_NOTHING} Onlook has no window.`, true);
  if (!hasReachedProduct()) {
    return text(`${MADE_NOTHING} Onlook is not set up yet: the person finishes setting it up in its window, which includes choosing where new Projects go. After that, create_project works.`, true);
  }
  if (host.isAtProjectLimit()) return text(`${MADE_NOTHING} A new Project opens in a tab of its own. ${tabCapText()}`, true);
  const created = await createBlankInNewTab(
    { entryPoint: 'outside-agent', workspaceName, displayName },
    withPageFiles(STATIC_ADAPTER, page.files),
  );
  if ('busy' in created) return text(`${MADE_NOTHING} Onlook is already making a Project; call create_project again once it is done.`, true);
  if (!created.ok) {
    const why = created.cause === 'git_not_found' ? 'Onlook needs git on this Mac to make a Project.' : (created.explanation ?? created.detail ?? 'It did not start.');
    return text(`Onlook could not make the Project, and nothing of it is left. ${why}`, true);
  }
  const cwd = created.workspace.workspacePath;
  const others = Object.keys(page.files).filter((path) => path !== FIRST_PAGE_ENTRY);
  return text(
    `Project: ${cwd}\n` +
      `Onlook made this folder in its projects folder with your ${[FIRST_PAGE_ENTRY, ...others].join(', ')} and opened it in a tab of its own. ` +
      `${await showBlankPage(cwd)} The Frame opens ${FIRST_PAGE_ENTRY}. ${STARTER_SERVER_FILE} beside your files is Onlook's server for the folder; leave it as it is.\n` +
      reachFor(kind, cwd),
  );
}

function projectList(): unknown {
  const tabs = tabHost()?.state();
  const activePath = tabs?.tabs.find((tab) => tab.id === tabs.activeId)?.workspacePath;
  return listWorkspaces().map((workspace) => ({
    workspace: workspace.name,
    projects: workspace.projects.map((project) => ({
      project: project.workspacePath,
      name: project.name,
      branch: project.branchName,
      missing: project.missing,
      fileTools: madeBlank(project.workspacePath),
      openInTab: openTabFor(project.workspacePath) !== undefined,
      activeTab: activePath !== undefined && canonicalPath(activePath) === canonicalPath(project.workspacePath),
    })),
  }));
}

/** Onlook's own static server for a plain folder, started if it is not running, and a Frame on it unless one shows it already. */
async function servePlainFolder(cwd: string): Promise<{ url: string; frameId: string; made: boolean } | undefined> {
  if (!servesPlainFolder(cwd)) return undefined;
  if (starterHost()?.portFor(cwd) === undefined) await serverHost()?.startStarter(cwd);
  const port = starterHost()?.portFor(cwd);
  if (port === undefined) return undefined;
  const url = `http://localhost:${String(port)}/`;
  const frames = await listAgentFrames(cwd, knownProject(cwd)?.repoIdentity ?? '');
  const origin = new URL(url).origin;
  const shown = frames.find((frame) => URL.parse((frame as { homeUrl?: string }).homeUrl ?? '')?.origin === origin);
  if (shown !== undefined) return { url, frameId: shown.id, made: false };
  const frame = await applyAgentCreateFrame(cwd, { url, name: basename(cwd) });
  return frame.ok ? { url, frameId: frame.node.id, made: true } : undefined;
}

async function openFolderTool(asked: string): Promise<ToolResult> {
  const reply = await openFolder(asked, {
    resolveProject,
    hasWindow: () => tabHost() !== undefined,
    hasTab: (cwd) => openTabFor(cwd) !== undefined,
    isAtProjectLimit: () => tabHost()?.isAtProjectLimit() ?? false,
    tabCapText,
    inPlaceList: inPlaceProjectsState,
    prepareFolder: (folder) => prepareFolder(folder),
    register: async (folder) => {
      const imported = await importWorktreeAt(folder, 'outside-agent', undefined, { placement: 'in-place' });
      return imported.ok ? { ok: true, workspacePath: imported.workspace.workspacePath } : imported;
    },
    ensureOpen,
    project: knownProject,
    reveal: (cwd) => {
      const record = knownProject(cwd);
      if (record !== undefined) tabHost()?.revealWorkspace({ repoIdentity: record.repoIdentity, workspaceName: record.workspaceName });
    },
    servePlainFolder,
    servesPlainFolder,
    isStarterServed: isStarterServedProject,
  });
  return text(reply.text, reply.isError);
}

const LOSS_WORDS = {
  'unsaved-code': 'code the person has not saved',
  turn: "the Onlook Agent's running turn",
  approval: 'an approval the Onlook Agent is waiting on',
  creation: 'a Project still being set up',
} as const;

function registerOnlookTools(server: McpServer, kind: OutsideAgentClientKind, hooks: ToolHooks): void {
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
      },
      annotations: outsideAnnotations('create_project', { title: 'Make a new Project' }),
    },
    counted('create_project', hooks, (args) => createProject(args['name'] as string, args['files'] as Record<string, string>, kind)) as never,
  );

  server.registerTool(
    'get_onlook_guide',
    {
      description: "Onlook's guidance for working on its canvas: how Projects, tabs, Frames and pages work, and how the person watches you. Worth one call before your first canvas work.",
      annotations: outsideAnnotations('get_onlook_guide', { title: 'Read the Onlook guide', readOnlyHint: true }),
    },
    counted('get_onlook_guide', hooks, () => Promise.resolve(text(guideText(kind)))) as never,
  );

  server.registerTool(
    'open_folder',
    {
      description:
        'Show a folder on this Mac in Onlook, usually the folder you are working in, and open it in a tab. It returns the Project path the canvas tools take. ' +
        'Onlook shows the folder itself: no copy and no new branch. It needs a git repository with a commit, so a repository with no commit gets one empty commit, ' +
        'and an empty folder gets `git init` and that commit; the reply names every change. A folder with files that is not a repository is refused, so in a new folder call open_folder before writing anything. ' +
        'A folder with neither package.json nor server.mjs is served by Onlook, so its index.html shows in a Frame at once. ' +
        'A folder already shown just opens.',
      inputSchema: { folder: z.string().min(1).describe('An absolute path to the folder: the top of a git repository or worktree, or an empty folder.') },
      annotations: outsideAnnotations('open_folder', { title: 'Open a folder in Onlook' }),
    },
    counted('open_folder', hooks, (args) => openFolderTool(args['folder'] as string)) as never,
  );

  server.registerTool(
    'list_projects',
    {
      description: "List Onlook's Workspaces (one per repository) and the Projects in each. A Project's `project` path is what the canvas tools take.",
      annotations: outsideAnnotations('list_projects', { title: 'List Projects', readOnlyHint: true }),
    },
    counted('list_projects', hooks, () => Promise.resolve(text(JSON.stringify(projectList(), null, 2)))) as never,
  );

  server.registerTool(
    'open_project',
    {
      description:
        "Open an Onlook Project in a tab, or bring its tab to the front if it is already open. It changes none of the Project's files. In a Project Onlook made blank, it also starts Onlook's server for the folder if it stopped, and puts a Frame on the page if none shows it.",
      inputSchema: { project: PROJECT_ARG },
      annotations: outsideAnnotations('open_project', { title: 'Open a Project' }),
    },
    counted('open_project', hooks, async (args) => {
      const project = args['project'] as string;
      const cwd = resolveProject(project);
      if (cwd === undefined) return text(`Onlook has no Project at ${project}. list_projects lists the Projects it has.`, true);
      const open = await ensureOpen(cwd);
      if (!open.ok) return text(open.reason, true);
      const record = knownProject(cwd)!;
      tabHost()?.revealWorkspace({ repoIdentity: record.repoIdentity, workspaceName: record.workspaceName });
      const page = madeBlank(cwd) ? await showBlankPage(cwd) : (await listAgentFrames(cwd, record.repoIdentity)).length === 0 ? NO_FRAME : '';
      return text(`Project ${cwd} is open in the front tab.${page === '' ? '' : ` ${page}`}`);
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
      if (tabs === undefined) return Promise.resolve(text('Onlook has no window.', true));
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
      if (host === undefined) return text('Onlook has no window.', true);
      const lines: string[] = [];
      for (const asked of args['projects'] as string[]) {
        const cwd = resolveProject(asked);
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

const FILE_TOOLS_NOTE =
  "They work in Projects Onlook made blank, such as create_project's (list_projects marks them fileTools), for when your own file tools can't reach the folder; when they can, use yours.";
const PROJECT_FILE_ARG = z.string().min(1).describe('A path relative to the Project (an absolute path inside it also works).');

type FileHandler<A> = (cwd: string, args: A) => Promise<ToolResult>;

function inBlankProject<A extends Record<string, unknown>>(run: FileHandler<A>): Handler {
  return (args) => {
    const asked = args['project'] as string;
    const cwd = resolveProject(asked);
    if (cwd === undefined) return Promise.resolve(text(`Onlook has no Project at ${asked}. list_projects lists the Projects it has.`, true));
    if (!madeBlank(cwd)) {
      return Promise.resolve(text(`Onlook's file tools work only in Projects Onlook made blank, and ${cwd} holds a copy of the person's own work. Use your own file tools there, or ask the person.`, true));
    }
    return run(cwd, args as A);
  };
}

const reply = (result: FileReply): ToolResult => text(result.text, !result.ok);

async function afterSave(cwd: string, result: FileReply): Promise<ToolResult> {
  if (!result.ok) return reply(result);
  const open = await ensureOpen(cwd);
  if (!open.ok) return text(`${result.text} Onlook could not show it: ${open.reason}`);
  const page = await showBlankPage(cwd);
  return text(`${result.text}${open.opened ? " Onlook opened this Project's tab." : ''}${page === '' ? '' : ` ${page}`}`);
}

function registerFileTools(server: McpServer, hooks: ToolHooks): void {
  server.registerTool(
    'list_project_files',
    {
      description: `List the files in a Project's folder, with sizes; skips node_modules and names starting with a dot. ${FILE_TOOLS_NOTE}`,
      inputSchema: {
        project: PROJECT_ARG,
        path: z.string().optional().describe('A folder inside the Project; the top by default.'),
        depth: z.number().int().min(1).max(4).optional().describe('How many folder levels to list, 1 to 4; 2 by default.'),
      },
      annotations: outsideAnnotations('list_project_files', { title: 'List files', readOnlyHint: true }),
    },
    counted('list_project_files', hooks, inBlankProject<{ path?: string; depth?: number }>((cwd, args) =>
      Promise.resolve(reply(listFiles(cwd, args.path ?? '.', args.depth ?? 2))))) as never,
  );

  server.registerTool(
    'read_project_file',
    {
      description: `Read a text file in a Project, with line numbers. ${FILE_TOOLS_NOTE}`,
      inputSchema: {
        project: PROJECT_ARG,
        path: PROJECT_FILE_ARG,
        offset: z.number().int().min(1).optional().describe('The first line to read, counting from 1.'),
        limit: z.number().int().min(1).max(2_000).optional().describe('How many lines to read, up to 2,000.'),
      },
      annotations: outsideAnnotations('read_project_file', { title: 'Read a file', readOnlyHint: true }),
    },
    counted('read_project_file', hooks, inBlankProject<{ path: string; offset?: number; limit?: number }>((cwd, args) =>
      Promise.resolve(reply(readFile(cwd, args.path, args.offset, args.limit))))) as never,
  );

  server.registerTool(
    'write_project_file',
    {
      description: `Write a whole text file in a Project, making its folders. Onlook opens the Project's tab and shows the page in a Frame if it isn't already, and the Frame reloads on the save. ${FILE_TOOLS_NOTE}`,
      inputSchema: {
        project: PROJECT_ARG,
        path: PROJECT_FILE_ARG,
        content: z.string().describe(`The whole file, up to ${String(FILE_LIMIT_BYTES / 1_000_000)} MB of text.`),
      },
      annotations: outsideAnnotations('write_project_file', { title: 'Write a file', destructiveHint: true }),
    },
    counted('write_project_file', hooks, inBlankProject<{ path: string; content: string }>((cwd, args) =>
      afterSave(cwd, writeFile(cwd, args.path, args.content)))) as never,
  );

  server.registerTool(
    'edit_project_file',
    {
      description: `Replace exact text in a file in a Project; old_text must match once unless replace_all is set. Onlook shows the page as write_project_file does. ${FILE_TOOLS_NOTE}`,
      inputSchema: {
        project: PROJECT_ARG,
        path: PROJECT_FILE_ARG,
        old_text: z.string().min(1).describe('The text to replace, copied exactly, whitespace included.'),
        new_text: z.string().describe('The text to put in its place.'),
        replace_all: z.boolean().optional().describe('Replace every match instead of exactly one.'),
      },
      annotations: outsideAnnotations('edit_project_file', { title: 'Edit a file', destructiveHint: true }),
    },
    counted('edit_project_file', hooks, inBlankProject<{ path: string; old_text: string; new_text: string; replace_all?: boolean }>((cwd, args) =>
      afterSave(cwd, editFile(cwd, args.path, args.old_text, args.new_text, args.replace_all === true)))) as never,
  );
}

export function registerTools(server: McpServer, kind: OutsideAgentClientKind, hooks: ToolHooks): void {
  registerOnlookTools(server, kind, hooks);
  registerFileTools(server, hooks);
  registerCanvasTools(server, hooks);
}
