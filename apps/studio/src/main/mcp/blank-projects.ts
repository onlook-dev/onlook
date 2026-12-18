import { basename } from 'node:path';
import type { OutsideAgentErrorReason } from '../telemetry/events.js';
import { canonicalPath } from '../lib/canonical-path.js';
import { SERVER_STOPPED } from '../agent-host/project-setup-tools.js';
import type { StarterStart } from '../server/index.js';
import { STARTER_SERVER_FILE } from '../starter/scaffold.js';
import { macFor, type ClientKind, type Via } from './clients.js';
import type { SetupState } from '../onboarding/reached.js';
import type { BlankInNewTabResult } from '../workspace/create-blank.js';
import { slugify } from '../workspace/naming.js';
import { normalizeProjectName } from '../workspace/rename.js';
import { checkFirstPage, FIRST_PAGE_ENTRY, type FileReply } from './files.js';
import { PANELS_HIDDEN, servingWords, type Served } from './folder.js';
import type { FileToolsRefusal } from './inside.js';

/** `errorReason` is for telemetry: `counted` takes it off before the reply leaves. At the tab limit the agent gets no error, so it can sort it out with the person. */
export type Answer<Content> = { content: Content[]; isError?: false; errorReason?: 'tab_limit' } | { content: Content[]; isError: true; errorReason: OutsideAgentErrorReason };

export type ToolResult = Answer<{ type: 'text'; text: string }>;

/** Why Onlook did not do something: the words for the agent, and the reason telemetry counts. */
export interface WhyNot {
  reason: string;
  errorReason: OutsideAgentErrorReason;
}

export function text(value: string): ToolResult {
  return { content: [{ type: 'text', text: value }] };
}

export function refusal(value: string, errorReason: OutsideAgentErrorReason): ToolResult {
  return { content: [{ type: 'text', text: value }], isError: true, errorReason };
}

export function atTabLimit(value: string): ToolResult {
  return { content: [{ type: 'text', text: value }], errorReason: 'tab_limit' };
}

export interface BlankFrame {
  id: string;
  homeUrl?: string;
  health?: string;
}

export type Opened = { ok: true; opened: boolean } | ({ ok: false } & WhyNot);

export interface BlankProjectDeps {
  project(cwd: string): { repoIdentity: string; name: string } | undefined;
  starter(): { portFor(cwd: string): number | undefined } | undefined;
  startServer(cwd: string, port: number | undefined): Promise<StarterStart>;
  previousPort(cwd: string): number | undefined;
  stopped(cwd: string): boolean;
  whyNoFileTools(cwd: string, via: Via): FileToolsRefusal | undefined;
  frames(cwd: string, repoIdentity: string): Promise<BlankFrame[]>;
  addFrame(cwd: string, frame: { url: string; name: string }): Promise<{ ok: true; id: string } | { ok: false; reason: string }>;
  ensureOpen(cwd: string): Promise<Opened>;
  hidePanels(cwd: string): Promise<boolean>;
  fileToolsReach(cwd: string, via: Via): boolean;
  servedAsPlainPage(cwd: string): boolean;
  setup(): SetupState;
  atProjectLimit(): boolean | undefined;
  tabCapText(): string;
  create(request: { workspaceName: string; displayName: string }, files: Record<string, string>): Promise<BlankInNewTabResult>;
  reachFor(kind: ClientKind, cwd: string, via: Via): string;
  servesPlainFolder(cwd: string): boolean;
  firstPaintLimitMs?: number;
  sessionLimitMs?: number;
  turnLimitMs?: number;
}

interface ShownPage {
  text: string;
  frameId?: string;
}

const REFUSED: Record<FileToolsRefusal, string> = {
  unknown: 'Onlook has no Project there',
  'in-place': 'it is a folder shown in place',
  copy: "it is a copy of the person's own work",
  'package-json': 'it has a package.json now',
  setup: 'it has a saved setup now',
  'not-plain': 'Onlook no longer serves it as a plain page',
};

const NO_FRAME = 'It has no Frame yet: run its dev server and show it with create_frame by url.';
const MADE_NOTHING = 'Onlook made nothing.';

const LETTER_OR_DIGIT = /[\p{L}\p{N}]/u;
const SUBTITLE_DASH = /\s+[–—]\s+/u;

/** An agent's title often carries a subtitle after a spaced dash; the title before it names the Project. */
function titleOf(name: string): string {
  return normalizeProjectName(name.split(SUBTITLE_DASH).find((part) => part.trim() !== '') ?? '');
}

const LOOPBACK_NAMES = new Set(['localhost', '127.0.0.1', '[::1]', '0.0.0.0']);

function servesPort(homeUrl: string | undefined, port: number): boolean {
  if (homeUrl === undefined) return false;
  try {
    const url = new URL(homeUrl);
    return url.port === String(port) && LOOPBACK_NAMES.has(url.hostname);
  } catch {
    return false;
  }
}

function bounded(step: Promise<unknown>, limitMs: number): Promise<unknown> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise((done) => {
    timer = setTimeout(done, limitMs);
  });
  return Promise.race([step, limit]).finally(() => clearTimeout(timer));
}

export function blankProjects(deps: BlankProjectDeps) {
  const queues = new Map<string, Promise<unknown>>();
  const sitesNotServedYet = new Set<string>();

  function inTurn<T>(cwd: string, run: () => Promise<T>): Promise<T> {
    const key = canonicalPath(cwd);
    const next = bounded(queues.get(key) ?? Promise.resolve(), deps.turnLimitMs ?? 30_000).then(run, run);
    queues.set(key, next);
    const clear = (): void => {
      if (queues.get(key) === next) queues.delete(key);
    };
    void next.then(clear, clear);
    return next;
  }

  async function show(cwd: string): Promise<ShownPage> {
    const starter = deps.starter();
    const record = deps.project(cwd);
    if (starter === undefined || record === undefined || !deps.servedAsPlainPage(cwd)) return { text: '' };
    let port = starter.portFor(cwd);
    if (port === undefined) {
      const started = await deps.startServer(cwd, deps.previousPort(cwd)).catch((): undefined => undefined);
      if (started === 'stopped') return { text: SERVER_STOPPED };
      port = starter.portFor(cwd);
      if (port === undefined) return { text: 'Onlook could not start its server for this folder.' };
    }
    const url = `http://localhost:${String(port)}`;
    const shown = (await deps.frames(cwd, record.repoIdentity)).find((frame) => servesPort(frame.homeUrl, port));
    if (shown !== undefined) return { text: `Onlook serves this folder at ${url}, and Frame ${shown.id} shows it, reloading on every save in the folder.`, frameId: shown.id };
    const made = await deps.addFrame(cwd, { url, name: record.name });
    if (!made.ok) return { text: `Onlook serves this folder at ${url}, but no Frame shows it: ${made.reason}` };
    return { text: `Onlook serves this folder at ${url} and put Frame ${made.id} on the canvas to show it, reloading on every save in the folder.`, frameId: made.id };
  }

  async function servePlain(cwd: string): Promise<Served | 'stopped' | undefined> {
    const starter = deps.starter();
    if (starter === undefined || !deps.servesPlainFolder(cwd)) return undefined;
    if (starter.portFor(cwd) === undefined) {
      const started = await deps.startServer(cwd, deps.previousPort(cwd)).catch((): undefined => undefined);
      if (started === 'stopped') return 'stopped';
    }
    const port = starter.portFor(cwd);
    if (port === undefined) return undefined;
    sitesNotServedYet.delete(canonicalPath(cwd));
    const url = `http://localhost:${String(port)}/`;
    const shown = (await deps.frames(cwd, deps.project(cwd)?.repoIdentity ?? '')).find((frame) => servesPort(frame.homeUrl, port));
    if (shown !== undefined) return { url, frameId: shown.id, made: false };
    const made = await deps.addFrame(cwd, { url, name: basename(cwd) });
    return made.ok ? { url, frameId: made.id, made: true } : undefined;
  }

  async function withoutFrame(cwd: string, repoIdentity: string): Promise<string> {
    return (await deps.frames(cwd, repoIdentity)).length === 0 ? NO_FRAME : '';
  }

  async function untilLive(cwd: string, frameId: string): Promise<boolean> {
    const until = Date.now() + (deps.firstPaintLimitMs ?? 5_000);
    const repoIdentity = deps.project(cwd)?.repoIdentity ?? '';
    while (Date.now() < until) {
      const frame = (await deps.frames(cwd, repoIdentity)).find((candidate) => candidate.id === frameId);
      if (frame?.health === 'live') return true;
      await new Promise((done) => setTimeout(done, 100));
    }
    return false;
  }

  async function settledSetup(): Promise<SetupState> {
    const until = Date.now() + (deps.sessionLimitMs ?? 10_000);
    while (deps.setup() === 'session-pending' && Date.now() < until) await new Promise((done) => setTimeout(done, 100));
    return deps.setup();
  }

  return {
    withFiles(cwd: string, kind: ClientKind, run: () => Promise<ToolResult>, via: Via): Promise<ToolResult> {
      if (deps.fileToolsReach(cwd, via)) return run();
      const instead = via === 'cloud'
        ? `If your own tools reach ${macFor(via)}, write its files with them; if not, ask the person to make the change, or to open the folder with an agent that can.`
        : kind === 'claude-desktop'
          ? `Your own tools can't reach ${macFor(via)} either, so ask the person to make the change, or to open the folder with an agent that can.`
          : 'Write its files with your own tools.';
      return Promise.resolve(refusal(`Onlook's file tools don't reach ${cwd}: ${REFUSED[deps.whyNoFileTools(cwd, via) ?? 'not-plain']}. ${instead}`, 'files_out_of_reach'));
    },

    onOpen(cwd: string): Promise<string> {
      if (deps.servedAsPlainPage(cwd)) return inTurn(cwd, async () => (await show(cwd)).text);
      const record = deps.project(cwd);
      if (record === undefined) return Promise.resolve('');
      if (deps.servesPlainFolder(cwd)) {
        return inTurn(cwd, async () => {
          const isSite = deps.previousPort(cwd) !== undefined || sitesNotServedYet.has(canonicalPath(cwd));
          if (!isSite) return withoutFrame(cwd, record.repoIdentity);
          const served = await servePlain(cwd);
          const [serving] = servingWords({ kind: 'in-place', isPlain: true, ...(served === undefined ? {} : { served }) });
          return serving ?? '';
        });
      }
      if (deps.stopped(cwd)) return Promise.resolve(SERVER_STOPPED);
      return withoutFrame(cwd, record.repoIdentity);
    },

    servePlainFolder(cwd: string): Promise<Served | 'stopped' | undefined> {
      if (deps.servesPlainFolder(cwd)) sitesNotServedYet.add(canonicalPath(cwd));
      return inTurn(cwd, () => servePlain(cwd));
    },

    /** The Frame that shows the page Onlook serves for this Project, without starting a server or adding a Frame. */
    async frameShowing(cwd: string): Promise<string | undefined> {
      const port = deps.servedAsPlainPage(cwd) || deps.servesPlainFolder(cwd) ? deps.starter()?.portFor(cwd) : undefined;
      if (port === undefined) return undefined;
      return (await deps.frames(cwd, deps.project(cwd)?.repoIdentity ?? '')).find((frame) => servesPort(frame.homeUrl, port))?.id;
    },

    afterSave(cwd: string, result: FileReply): Promise<ToolResult> {
      if (!result.ok) return Promise.resolve(refusal(result.text, result.errorReason));
      if (!deps.servedAsPlainPage(cwd)) return Promise.resolve(text(result.text));
      return inTurn(cwd, async () => {
        const open = await deps.ensureOpen(cwd);
        if (!open.ok) return text(`${result.text} Onlook could not show it: ${open.reason}`);
        const page = (await show(cwd)).text;
        return text(`${result.text}${open.opened ? " Onlook opened this Project's tab." : ''}${page === '' ? '' : ` ${page}`}`);
      });
    },

    async createProject(name: string, files: Record<string, string>, kind: ClientKind, options: { hidePanels?: boolean; via?: Via } = {}): Promise<ToolResult> {
      const via = options.via ?? 'local';
      const page = checkFirstPage(files, macFor(via));
      if (!page.ok) return refusal(`${MADE_NOTHING} ${page.reason}`, page.errorReason);
      const displayName = titleOf(name);
      if (!LETTER_OR_DIGIT.test(displayName)) return refusal(`${MADE_NOTHING} Give the Project a name with letters or digits in it.`, 'invalid_input');
      if (deps.atProjectLimit() === undefined) return refusal(`${MADE_NOTHING} Onlook has no window.`, 'no_window');
      const setup = await settledSetup();
      if (setup === 'not-set-up') {
        return refusal(`${MADE_NOTHING} Onlook is not set up yet: the person finishes setting it up in its window, which includes choosing where new Projects go. After that, create_project works.`, 'not_set_up');
      }
      if (setup !== 'ready') return refusal(`${MADE_NOTHING} Onlook is not signed in. Ask the person to sign in, in Onlook's window, then call create_project again.`, 'signed_out');
      if (deps.atProjectLimit() === true) return atTabLimit(`${MADE_NOTHING} A new Project opens in a tab of its own. ${deps.tabCapText()}`);
      const created = await deps.create({ workspaceName: slugify(displayName), displayName }, page.files);
      if ('busy' in created) return refusal(`${MADE_NOTHING} Onlook is already making a Project; call create_project again once it is done.`, 'busy');
      if (!created.ok) {
        const why = created.cause === 'git_not_found' ? `Onlook needs git on ${macFor(via)} to make a Project.` : (created.explanation ?? created.detail ?? 'It did not start.');
        return refusal(`Onlook could not make the Project, and nothing of it is left. ${why}`, created.cause === 'git_not_found' ? 'git_missing' : 'create_failed');
      }
      const cwd = created.workspace.workspacePath;
      const panels = options.hidePanels === true && (await deps.hidePanels(cwd)) ? ` ${PANELS_HIDDEN}` : '';
      const others = Object.keys(page.files).filter((path) => path !== FIRST_PAGE_ENTRY);
      const shown = await inTurn(cwd, () => show(cwd));
      const frame = shown.frameId === undefined
        ? `${shown.text === '' ? '' : `${shown.text} `}No Frame shows the page yet.`
        : `${shown.text} The Frame opens ${FIRST_PAGE_ENTRY}${(await untilLive(cwd, shown.frameId)) ? ' and has painted it' : ' and is still loading it'}.`;
      return text(
        `Project: ${cwd}\n` +
          `Onlook made this folder in its projects folder with your files (${[FIRST_PAGE_ENTRY, ...others].join(', ')}) and opened it in a tab of its own. ` +
          `${frame} ${STARTER_SERVER_FILE} beside your files is Onlook's server for the folder; leave it as it is.${panels}\n` +
          deps.reachFor(kind, cwd, via),
      );
    },
  };
}
