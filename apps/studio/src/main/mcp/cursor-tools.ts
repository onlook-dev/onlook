import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { IPC_EMIT, IPC_SEND, OUTSIDE_AGENT_LINE_LIMIT, resolveNodePageId, type CanvasDoc, type CanvasPageId, type EvaluateResult, type OutsideAgentFollowChange, type OutsideAgentGesture, type OutsideAgentName, type OutsideAgentPresence, type OutsideAgentViewAnswer } from '@studio/events';
import { canvasPagedSnapshotFor } from '../canvas/index.js';
import { knownCanvasDocId } from '../canvas/registry.js';
import { on } from '../ipc/bridge.js';
import { log } from '../log/index.js';
import { tabHost } from '../tabs/host.js';
import { observePersonSwitchingTab } from '../tabs/signals.js';
import { views } from '../tabs/views.js';
import { createActivity } from './activity.js';
import { createFollow } from './follow.js';
import { text, type ToolResult } from './blank-projects.js';
import { createPresences, IDLE_PARK_MS, LEAVE_MS, LINE_MS } from './presence.js';
import { elementFound, elementProbeScript, SELECTOR_LIMIT } from './element-point.js';
import { outsideAnnotations, type OfferedToolName } from './offered.js';
import { readPersonView, tabPlaceOf } from './view.js';

const logger = log('mcp');

type Handler = (args: Record<string, unknown>, extra: unknown) => Promise<{ content: unknown[]; isError?: boolean }>;

export interface ProjectAccess {
  projectArg: z.ZodType;
  /** The Project's path, or undefined when Onlook has none there. */
  resolve: (project: string) => string | undefined;
  /** Its tab is open with its canvas loaded, so working there moves nothing on the person's screen. */
  isWarm: (cwd: string) => Promise<boolean>;
  /** Opens the Project's tab, which brings it to the front, or answers why it can't. */
  open: (project: string) => Promise<{ ok: true; cwd: string } | { ok: false; result: ToolResult }>;
  counted: (name: OfferedToolName, handler: Handler) => Handler;
  /** Runs a script in a Frame's page, as evaluate_in_frame does. */
  evaluate: (cwd: string, frameId: string, script: string) => Promise<EvaluateResult>;
  /** The canvas as main holds it, with the page its tab shows. */
  canvas: (cwd: string) => Promise<{ doc: CanvasDoc | null; currentPageId: CanvasPageId | undefined }>;
}

/** The agent session whose cursor each Project shows. */
const seatOn = new Map<string, string>();

let revealTab: ((cwd: string) => void) | undefined;

function frontPath(): string | undefined {
  const tabs = tabHost()?.state();
  return tabs?.tabs.find((tab) => tab.id === tabs.activeId)?.workspacePath;
}

const follow = createFollow({
  frontPath,
  reveal: (cwd) => revealTab?.(cwd),
  changed: (why) => {
    logger.info('follow changed', { why });
    cursors.resend();
  },
});

const followingIn = (cwd: string): boolean => {
  const seat = seatOn.get(cwd);
  return seat !== undefined && follow.isFollowing(seat, cwd);
};

/** The person's last Follow press or stop per canvas, echoed so the tab knows which of main's answers already heard it. */
const intents = new Map<string, number>();

const cursors = createPresences((cwd, presence) => {
  const docId = knownCanvasDocId(cwd);
  if (docId !== undefined) views.routeTo(cwd, IPC_EMIT.outsideAgentPresence, { docId, presence, following: followingIn(cwd), intent: intents.get(docId) ?? 0 });
});

const activity = createActivity({
  band: (state) => tabHost()?.noteOutsideAgent(state),
  tab: (cwd, isWorking) => tabHost()?.noteOutsideWorking(cwd, isWorking),
});

/** Every outside tool call, from its start to its answer; `cwd` when it names a Project. */
export function noteAgentCall(agent: OutsideAgentName | null, cwd: string | undefined): () => void {
  if (cwd !== undefined) cursors.noteCall(cwd);
  return activity.began(agent, cwd);
}

let gestures = 0;

/** Where a Project's canvas gestures go; one count for every Project, so a newer gesture always has the larger seq. */
export function gesturesFor(cwd: string): { next: () => number; send: (gesture: OutsideAgentGesture) => void } {
  return {
    next: () => (gestures += 1),
    send: (gesture) => {
      const docId = knownCanvasDocId(cwd);
      if (docId !== undefined) views.routeTo(cwd, IPC_EMIT.outsideAgentGesture, { docId, gesture });
    },
  };
}

/** Puts this session's cursor on a Project. A cursor that appears in the tab in front starts following; the followed one carries the person to its Project, from the followed tab only. */
function place(seat: string, cwd: string, agent: OutsideAgentName | null, change: Parameters<typeof cursors.update>[2]): OutsideAgentPresence {
  const appears = cursors.presenceOf(cwd) === undefined || seatOn.get(cwd) !== seat;
  seatOn.set(cwd, seat);
  follow.touched(seat, cwd);
  if (appears) follow.appeared(seat, cwd);
  return cursors.update(cwd, agent, change);
}

/** Whether this session may open a Project whose tab is closed or asleep: only the followed one, while the person watches it, since opening brings the tab to the front. */
export function agentMayFront(seat: string): boolean {
  return follow.mayFront(seat);
}

const docPath = (docId: string): string | undefined => [...seatOn.keys()].find((cwd) => knownCanvasDocId(cwd) === docId);

/** `reveal` brings a Project's tab to the front inside Onlook, never the window. */
export function hearFollowChanges(reveal: (cwd: string) => void): void {
  revealTab = reveal;
  observePersonSwitchingTab(() => follow.personSwitched());
  on(IPC_SEND.outsideAgentFollow, (_event, change: OutsideAgentFollowChange | undefined) => {
    if (change !== undefined) intents.set(change.docId, Math.max(intents.get(change.docId) ?? 0, change.intent));
    const cwd = change === undefined ? undefined : docPath(change.docId);
    const seat = cwd === undefined ? undefined : seatOn.get(cwd);
    if (change === undefined || cwd === undefined || seat === undefined) return;
    if (change.following) follow.start(seat, cwd, 'pill');
    else if (follow.isFollowing(seat, cwd)) follow.stop(change.why);
    cursors.resend();
  });
  on(IPC_SEND.outsideAgentShow, () => {
    const cwd = activity.lastProject();
    if (cwd === undefined) return;
    reveal(cwd);
    const seat = seatOn.get(cwd);
    if (seat !== undefined) follow.start(seat, cwd, 'band');
  });
}

const OBJECT_ARGS = ['frame_id', 'text_id', 'frame_ids', 'object_ids'] as const;

export function objectNamedIn(args: Record<string, unknown>): string | undefined {
  for (const key of OBJECT_ARGS) {
    const value = args[key];
    if (typeof value === 'string' && value !== '') return value;
    if (Array.isArray(value) && typeof value[0] === 'string') return value[0];
  }
  return undefined;
}

export function touchObject(seat: string, cwd: string, agent: OutsideAgentName | null, nodeId: string | undefined): void {
  if (nodeId === undefined) {
    cursors.noteCall(cwd);
    return;
  }
  place(seat, cwd, agent, { nodeId });
}

function objectName(doc: CanvasDoc | null, nodeId: string): string | undefined {
  const node = doc?.nodes[nodeId];
  if (node === undefined) return undefined;
  return node.name.trim() === '' ? nodeId : node.name;
}

const PAGE_TURN_LIMIT_MS = 4_000;
const PAGE_TURN_POLL_MS = 100;

/** The page a Frame sits on when it is not the one the person's tab shows; null when it is. */
function otherPage(doc: CanvasDoc, currentPageId: CanvasPageId | undefined, nodeId: string): { pageId: CanvasPageId; name: string; current: string } | null {
  const node = doc.nodes[nodeId];
  if (node === undefined) return null;
  const pageId = resolveNodePageId(doc, node);
  if (pageId === currentPageId) return null;
  return { pageId, name: doc.pages[pageId]?.name ?? pageId, current: currentPageId === undefined ? 'another page' : `"${doc.pages[currentPageId]?.name ?? currentPageId}"` };
}

function lineText(presence: OutsideAgentPresence): string {
  if (presence.say === null) return 'No line shows beside it.';
  return `Beside it: "${presence.say}"${presence.working ? ', shimmering while you work' : ''}.`;
}

const LEFT_ALONE =
  'The person is not following you, so Onlook leaves their view where they put it. Your cursor still moves where they can see it; they can press Follow to watch you.';

export const NOT_OPEN =
  "This Project's tab is not open in Onlook, and the person is not following you, so Onlook leaves their screen as it is. open_project opens the tab, which brings it to the front.";

function sightOf(view: OutsideAgentViewAnswer, nodeId: string, name: string): string {
  const shown = view.inView.find((entry) => entry.id === nodeId);
  if (shown === undefined) return `does not show ${name}`;
  return shown.whole ? `shows all of ${name}` : `shows part of ${name}`;
}

async function whatThePersonSees(seat: string, cwd: string, nodeId: string, name: string): Promise<string> {
  if (tabPlaceOf(cwd) !== 'front') return "This Project's tab is behind another tab in Onlook, so the person sees your cursor only when they switch to it.";
  const view = await readPersonView(cwd, true);
  if (view === null) return "Onlook could not read the person's view.";
  if (!view.windowShown) return `${OFF_SCREEN} Once it is back, their view ${sightOf(view, nodeId, name)}.`;
  return follow.isFollowing(seat, cwd) ? `The person is following you: their view ${sightOf(view, nodeId, name)}.` : `${LEFT_ALONE} Their view ${sightOf(view, nodeId, name)}.`;
}

const OFF_SCREEN = "Onlook's window is not on the person's screen right now (hidden, minimized or behind another window), so they see none of this until they bring it back.";

const round = (value: number): number => Math.round(value);

async function viewReport(seat: string, cwd: string): Promise<ToolResult> {
  const place = tabPlaceOf(cwd);
  const view = await readPersonView(cwd, false);
  if (view === null) return text("Onlook could not read the person's view of this Project.", true);
  const { doc } = await canvasPagedSnapshotFor(cwd);
  const nameOf = (id: string): string => {
    const node = doc?.nodes[id];
    return node === undefined || node.name.trim() === '' ? id : node.name;
  };
  const presence = cursors.presenceOf(cwd);
  const target = presence?.target?.nodeId ?? null;
  return text(
    JSON.stringify(
      {
        tab: place === 'front' ? "Onlook's front tab: the person sees this canvas when Onlook is on their screen" : 'open behind another tab: the person does not see this canvas',
        window_on_screen: view.windowShown,
        following: follow.isFollowing(seat, cwd),
        page: view.pageId === null ? null : { page_id: view.pageId, name: doc?.pages[view.pageId]?.name ?? view.pageId },
        zoom: Math.round(view.zoom * 100) / 100,
        visible: { x: round(view.visible.x), y: round(view.visible.y), width: round(view.visible.width), height: round(view.visible.height) },
        in_view: view.inView.map((entry) => ({ frame_id: entry.id, name: nameOf(entry.id), whole: entry.whole })),
        cursor:
          presence === undefined
            ? null
            : {
                on: target === null ? null : { frame_id: target, name: nameOf(target) },
                line: presence.say,
                working: presence.working,
                parked: presence.parked,
                arrived: view.cursor?.arrived ?? false,
                on_screen: view.cursor?.onScreen ?? false,
              },
      },
      null,
      2,
    ),
  );
}

const SAY = z
  .string()
  .max(OUTSIDE_AGENT_LINE_LIMIT)
  .nullable()
  .optional()
  .describe(
    'One short line beside your cursor, in your own words, saying what you are doing or thinking, as you would think aloud on a call. null clears it; left out, the line stays as it is.',
  );
const WORKING = z
  .boolean()
  .optional()
  .describe('Your choice: true writes the line with a shimmer, which tells the person you are thinking or working on something ("Trying a warmer palette"); leave it out when you are just stating something ("That reads better now").');

export function registerCursorTools(server: McpServer, agent: OutsideAgentName | null, seat: string, access: ProjectAccess): void {
  /** Looks for the element. While the person follows, their view may still be reaching the Frame's page, or its page still loading after a follow, so it waits for both, within a bound. */
  const probe = async (cwd: string, nodeId: string, selector: string, pageId: CanvasPageId | undefined): Promise<EvaluateResult> => {
    const script = elementProbeScript(selector);
    if (!follow.isFollowing(seat, cwd)) return access.evaluate(cwd, nodeId, script);
    const until = Date.now() + PAGE_TURN_LIMIT_MS;
    let result: EvaluateResult = { ok: false, reason: "the person's view did not reach that page in time" };
    while (Date.now() < until) {
      if (pageId === undefined || (await access.canvas(cwd)).currentPageId === pageId) {
        result = await access.evaluate(cwd, nodeId, script);
        if (result.ok) return result;
      }
      await new Promise((done) => setTimeout(done, PAGE_TURN_POLL_MS));
    }
    return result;
  };
  const reach = async (project: string): Promise<{ ok: true; cwd: string } | { ok: false; result: ToolResult }> => {
    const cwd = access.resolve(project);
    if (cwd === undefined) return access.open(project);
    if (await access.isWarm(cwd)) return { ok: true, cwd };
    return agentMayFront(seat) ? access.open(project) : { ok: false, result: text(NOT_OPEN) };
  };

  server.registerTool(
    'point_at',
    {
      description:
        "Move your cursor on Onlook's canvas to a Frame or other object, so the person watching sees where you are about to work, with an optional line beside it. " +
        'Your other canvas calls move the cursor to the object they touch on their own; point_at shows where you work with your own tools, such as editing the files a Frame shows, and what you are thinking between calls. ' +
        `A plain line clears itself after ${String(LINE_MS / 1_000)} s; a working line stays until you change it. After ${String(IDLE_PARK_MS / 1_000)} s with no Onlook call, Onlook parks your cursor beside your last object, unless a working line shows, and after ${String(LEAVE_MS / 1_000)} s it fades your cursor away.`,
      inputSchema: {
        project: access.projectArg,
        frame_id: z.string().min(1).describe('The Frame or other object, by the id list_frames gives.'),
        selector: z
          .string()
          .min(1)
          .max(SELECTOR_LIMIT)
          .optional()
          .describe("A CSS selector for one element in the Frame's page. Once your cursor arrives, Onlook outlines that element for the person until your cursor moves on or parks."),
        say: SAY,
        working: WORKING,
      },
      annotations: outsideAnnotations('point_at', { title: 'Point at an object', readOnlyHint: true }),
    },
    access.counted('point_at', async (args) => {
      const opened = await reach(args['project'] as string);
      if (!opened.ok) return opened.result;
      const { cwd } = opened;
      const nodeId = args['frame_id'] as string;
      const { doc, currentPageId } = await access.canvas(cwd);
      const name = objectName(doc, nodeId);
      if (doc === null || name === undefined) return text(`This Project's canvas has no object ${nodeId}. list_frames lists them.`, true);
      const selector = args['selector'] as string | undefined;
      const line = {
        ...(args['say'] === undefined ? {} : { say: args['say'] as string | null }),
        ...(args['working'] === undefined ? {} : { working: args['working'] as boolean }),
      };
      const away = selector === undefined ? null : otherPage(doc, currentPageId, nodeId);
      if (away !== null && !follow.isFollowing(seat, cwd)) {
        return text(
          `${name} is on the page "${away.name}", and the person is looking at ${away.current} without following you, so Onlook cannot look inside it to find the element. point_at it without a selector; if they follow you, their view goes to that page and a selector works.`,
          true,
        );
      }
      if (away !== null) place(seat, cwd, agent, { nodeId, ...line });
      const element = selector === undefined ? undefined : elementFound(await probe(cwd, nodeId, selector, away?.pageId));
      if (element !== undefined && !element.found) return text(`${element.why} ${away === null ? 'Onlook did not move your cursor.' : `Your cursor is on ${name}, with nothing outlined.`}`, true);
      const presence = away === null ? place(seat, cwd, agent, { nodeId, ...(selector === undefined ? {} : { selector }), ...line }) : place(seat, cwd, agent, { selector: selector! });
      const outlined = element === undefined ? '' : ` Onlook outlines ${element.label} for the person.`;
      return text(`Your cursor is on ${name}.${outlined} ${lineText(presence)} ${await whatThePersonSees(seat, cwd, nodeId, name)}`);
    }) as never,
  );

  server.registerTool(
    'park_cursor',
    {
      description:
        'Move your cursor just off the object you last worked on and hold it still. The person reads a moving cursor as you working, a still one as you paused, and a parked one as you done or waiting on them, ' +
        'so park it when you finish or stop to ask them something. Your next point_at or canvas call brings it back.',
      inputSchema: { project: access.projectArg, say: SAY },
      annotations: outsideAnnotations('park_cursor', { title: 'Park the cursor', readOnlyHint: true }),
    },
    access.counted('park_cursor', async (args) => {
      const opened = await reach(args['project'] as string);
      if (!opened.ok) return opened.result;
      const { cwd } = opened;
      if (!cursors.hasCursor(cwd)) {
        return text('Your cursor is not on this canvas yet, so there is nothing to park. point_at puts it on an object.');
      }
      const presence = place(seat, cwd, agent, { parked: true, ...(args['say'] === undefined ? {} : { say: args['say'] as string | null }) });
      return text(`Your cursor is parked beside your last object. ${lineText(presence)}`);
    }) as never,
  );

  server.registerTool(
    'show_frame',
    {
      description:
        "Fill the person's view with one Frame or other object: Onlook centres it and zooms until it fills the view, with your cursor on it. This is the call for \"focus on this Frame\". " +
        'It moves their view only while they follow you; if they stopped following to look around on their own, it moves your cursor and leaves their view alone. It never brings Onlook\'s window forward.',
      inputSchema: { project: access.projectArg, frame_id: z.string().min(1).describe('The Frame or other object, by the id list_frames gives.') },
      annotations: outsideAnnotations('show_frame', { title: 'Show a Frame', readOnlyHint: true }),
    },
    access.counted('show_frame', async (args) => {
      const opened = await reach(args['project'] as string);
      if (!opened.ok) return opened.result;
      const { cwd } = opened;
      const nodeId = args['frame_id'] as string;
      const name = objectName((await access.canvas(cwd)).doc, nodeId);
      if (name === undefined) return text(`This Project's canvas has no object ${nodeId}. list_frames lists them.`, true);
      place(seat, cwd, agent, { nodeId, fit: true });
      return text(await whatThePersonSees(seat, cwd, nodeId, name));
    }) as never,
  );

  server.registerTool(
    'get_view',
    {
      description:
        "See what the person sees of a Project's canvas in Onlook: whether its tab is in front, whether they follow your cursor, the page, the zoom, the canvas area in view (in the x/y list_frames uses), which objects are in view, and your cursor: where it is, its line, and whether it has arrived and shows on screen.",
      inputSchema: { project: access.projectArg },
      annotations: outsideAnnotations('get_view', { title: "Read the person's view", readOnlyHint: true }),
    },
    access.counted('get_view', async (args) => {
      const project = args['project'] as string;
      const cwd = access.resolve(project);
      if (cwd === undefined) return text(`Onlook has no Project at ${project}. list_projects lists the Projects it has.`, true);
      if (!(await access.isWarm(cwd))) return text("This Project's tab is not open in Onlook, so the person sees none of its canvas. open_project opens the tab, which brings it to the front.");
      cursors.noteCall(cwd);
      return viewReport(seat, cwd);
    }) as never,
  );
}
