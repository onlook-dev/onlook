import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { IPC_EMIT, IPC_SEND, OUTSIDE_AGENT_LINE_LIMIT, resolveNodePageId, type CanvasDoc, type CodeMapResult, type ElementEvidence, type CanvasPageId, type OutsideAgentFollowChange, type OutsideAgentGesture, type OutsideAgentName, type OutsideAgentPresence, type OutsideAgentViewAnswer } from '@studio/events';
import { canvasPagedSnapshotFor } from '../canvas/index.js';
import { frameRefusal, type FrameEvaluation } from '../canvas/frame-failure.js';
import { knownCanvasDocId } from '../canvas/registry.js';
import { flagOn } from '../flags/index.js';
import { on } from '../ipc/bridge.js';
import { log } from '../log/index.js';
import { tabHost } from '../tabs/host.js';
import { settingsShownIn } from '../tabs/settings-shown.js';
import { observeAgentBringingTab, observePersonSwitchingTab } from '../tabs/signals.js';
import { views } from '../tabs/views.js';
import { createActivity } from './activity.js';
import { refusal, text, type Answer, type ToolResult, type WhyNot } from './blank-projects.js';
import { IDLE_PARK_MS, LEAVE_MS, LINE_MS } from './presence.js';
import { createSeats, type Seats } from './seats.js';
import { withoutCursor } from './gestures.js';
import { frontProjectPath } from './follow.js';
import { elementFound, elementProbeScript, SELECTOR_LIMIT } from './element-point.js';
import { outsideAnnotations, type OfferedToolName } from './offered.js';
import { readPersonView, tabPlaceOf, type ScreenNow, type TabPlace, type TabWake } from './view.js';
import { describeSelection, SOURCE_BUDGET_MS } from './selection.js';
import type { Front } from './first-connection.js';

const logger = log('mcp');

type Handler = (args: Record<string, unknown>, extra: unknown) => Promise<Answer<unknown>>;

export interface ProjectAccess {
  projectArg: z.ZodType;
  /** The Project's path, or undefined when Onlook has none there or its folder is gone. */
  resolve: (project: string) => string | undefined;
  whyNoProject: (project: string) => WhyNot;
  /** Its tab is open with its canvas loaded, so working there moves nothing on the person's screen. */
  isWarm: (cwd: string) => Promise<boolean>;
  /** Opens the Project's tab, which brings it to the front, or answers why it can't. */
  open: (project: string) => Promise<{ ok: true; cwd: string } | { ok: false; result: ToolResult }>;
  counted: (name: OfferedToolName, handler: Handler) => (...call: Parameters<Handler>) => Promise<{ content: unknown[]; isError?: boolean }>;
  /** Runs a script in a Frame's page, as evaluate_in_frame does. */
  evaluate: (cwd: string, frameId: string, script: string) => Promise<FrameEvaluation>;
  /** The canvas as main holds it, with the page its tab shows. */
  canvas: (cwd: string) => Promise<{ doc: CanvasDoc | null; currentPageId: CanvasPageId | undefined }>;
  tabWake: (cwd: string) => TabWake;
  place: (cwd: string) => TabPlace;
  /** The person's view and selection, read from the tab; null when it did not answer in time. */
  readView: (cwd: string) => Promise<OutsideAgentViewAnswer | null>;
  front: () => Front;
  screen: () => ScreenNow;
  /** Where a picked element is written in the Project's files. */
  mapSource: (cwd: string, frameId: string, evidence: ElementEvidence) => Promise<CodeMapResult>;
}

let revealTab: ((cwd: string) => void) | undefined;

function frontPath(): string | undefined {
  const host = tabHost();
  return frontProjectPath(host?.state(), host?.activeContents()?.id, settingsShownIn);
}

const seats = createSeats({
  frontPath,
  reveal: (cwd) => revealTab?.(cwd),
  docIdOf: knownCanvasDocId,
  emit: (cwd, event) => views.routeTo(cwd, IPC_EMIT.outsideAgentPresence, event),
  followChanged: (why) => logger.info('follow changed', { why }),
  acrossTabs: () => flagOn('follow-across-tabs'),
});

const activity = createActivity((cwd, isWorking) => tabHost()?.noteOutsideWorking(cwd, isWorking));

/** Every outside tool call, from its start to its answer; `cwd` when it names a Project. */
export function noteAgentCall(seat: string, cwd: string | undefined): () => void {
  if (cwd === undefined) return () => undefined;
  seats.noteCall(seat, cwd);
  return activity.began(cwd);
}

let gestures = 0;

/** Where a Project's canvas gestures go; one count for every Project, so a newer gesture always has the larger seq. */
export function gesturesFor(cwd: string, seat: string): { next: () => number; send: (gesture: OutsideAgentGesture) => void } {
  return {
    next: () => (gestures += 1),
    send: (gesture) => {
      const docId = knownCanvasDocId(cwd);
      const sent = seats.heldByOther(seat, cwd) ? withoutCursor(gesture) : gesture;
      if (docId !== undefined && sent !== null) views.routeTo(cwd, IPC_EMIT.outsideAgentGesture, { docId, gesture: sent });
    },
  };
}

/** Whether this session may open a Project whose tab is closed or asleep: only the followed one, while the person watches it, since opening brings the tab to the front. */
export function agentMayFront(seat: string): boolean {
  return seats.follow.mayFront(seat);
}

/** Call the answer once the call has run: a tab the followed agent brought forward itself takes following with it, and a Project in front that the call made, opened or named shows the agent's cursor. */
export function watchAgentFronting(seat: string, agent: OutsideAgentName | null, named: string | undefined): () => Promise<void> {
  const shown = seats.watchFronting(seat, agent, named);
  return () => seats.arrive(seat, shown(), agent, () => firstObjectIn(shown()));
}

async function firstObjectIn(cwd: string | undefined): Promise<string | undefined> {
  if (cwd === undefined) return undefined;
  const { doc, currentPageId } = await canvasPagedSnapshotFor(cwd);
  if (doc === null) return undefined;
  const onPage = Object.values(doc.nodes).filter((node) => resolveNodePageId(doc, node) === currentPageId);
  return (onPage.find((node) => node.kind === 'browser') ?? onPage.find((node) => node.kind !== 'section'))?.id;
}

/** An agent session closed. */
export function endAgentSession(seat: string): void {
  seats.end(seat);
}

/** `reveal` brings a Project's tab to the front inside Onlook, never the window. */
export function hearFollowChanges(reveal: (cwd: string) => void): void {
  revealTab = reveal;
  observePersonSwitchingTab(() => seats.personSwitched());
  observeAgentBringingTab(() => seats.agentBroughtTab());
  on(IPC_SEND.outsideAgentFollow, (_event, change: OutsideAgentFollowChange | undefined) => {
    if (change !== undefined) seats.personFollow(change);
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
    seats.noteCall(seat, cwd);
    return;
  }
  seats.place(seat, cwd, agent, { nodeId });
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

async function whatThePersonSees(desk: Seats, seat: string, cwd: string, nodeId: string, name: string): Promise<string> {
  if (tabPlaceOf(cwd) !== 'front') return "This Project's tab is behind another tab in Onlook, so the person sees your cursor only when they switch to it.";
  const view = await readPersonView(cwd, true);
  if (view === null) return "Onlook could not read the person's view.";
  if (!view.windowShown) return `${OFF_SCREEN} Once it is back, their view ${sightOf(view, nodeId, name)}.`;
  return desk.follow.isFollowing(seat, cwd) ? `The person is following you: their view ${sightOf(view, nodeId, name)}.` : `${LEFT_ALONE} Their view ${sightOf(view, nodeId, name)}.`;
}

const ANOTHER_FOLLOWED =
  'The person is following another agent in this Project, so Onlook shows that agent\'s cursor here, not yours, and leaves their view to it. Your calls still work.';

const OFF_SCREEN = "Onlook's window is not on the person's screen right now (hidden, minimized or behind another window), so they see none of this until they bring it back.";

const round = (value: number): number => Math.round(value);

const NOT_OPEN_VIEW =
  "This Project's tab is not open in Onlook, so the person sees none of its canvas and has nothing selected in it. open_project opens the tab, which brings it to the front.";
const ASLEEP_VIEW = "This Project's tab is open in Onlook but asleep in the background, so Onlook can't read its view or selection.";
const LOADING_VIEW = "This Project's tab is in front, but Onlook is still loading it, so there is no view or selection to read yet.";
const FAILED_VIEW = "This Project's tab failed to load in Onlook, so there is no view or selection to read.";
const STILL_OPENING = "This Project's tab is still opening in Onlook, so its canvas isn't there to read yet.";
const UNREAD = "Onlook could not read the person's view of this Project.";

type ProjectView = { ok: true; fields: Record<string, unknown>; screen: ScreenNow } | { ok: false; result: ToolResult; line: string };

const unread = (line: string): ProjectView => ({ ok: false, result: text(line), line });

function tabLine(place: TabPlace, settingsOpen: boolean): string {
  if (place !== 'front') return 'open behind another tab: the person does not see this canvas';
  if (settingsOpen) return "Onlook's front tab, with Settings open over it: the person sees Settings, not this canvas";
  return "Onlook's front tab: the person sees this canvas when Onlook is on their screen";
}

async function projectView(desk: Seats, seat: string, access: ProjectAccess, cwd: string, withSource: boolean): Promise<ProjectView> {
  const wake = access.tabWake(cwd);
  if (wake === 'closed') return unread(NOT_OPEN_VIEW);
  if (wake === 'failed') return unread(FAILED_VIEW);
  if (wake === 'asleep') return unread(access.place(cwd) === 'front' ? LOADING_VIEW : ASLEEP_VIEW);
  if (!(await access.isWarm(cwd))) return unread(STILL_OPENING);
  const view = await access.readView(cwd);
  if (view === null) return { ok: false, result: refusal(UNREAD, 'onlook_failed'), line: UNREAD };
  const place = access.place(cwd);
  const screen = access.screen();
  const { doc } = await access.canvas(cwd);
  const nameOf = (id: string): string => {
    const node = doc?.nodes[id];
    return node === undefined || node.name.trim() === '' ? id : node.name;
  };
  const presence = desk.heldByOther(seat, cwd) ? undefined : desk.cursors.presenceOf(cwd);
  const target = presence?.target?.nodeId ?? null;
  const fields = {
    tab: tabLine(place, screen.settingsOpen),
    window_on_screen: view.windowShown,
    following: desk.follow.isFollowing(seat, cwd),
    following_another_agent: desk.heldByOther(seat, cwd),
    page: view.pageId === null ? null : { page_id: view.pageId, name: doc?.pages[view.pageId]?.name ?? view.pageId },
    zoom: Math.round(view.zoom * 100) / 100,
    visible: { x: round(view.visible.x), y: round(view.visible.y), width: round(view.visible.width), height: round(view.visible.height) },
    in_view: view.inView.map((entry) => ({ frame_id: entry.id, name: nameOf(entry.id), whole: entry.whole })),
    selected: await describeSelection(doc, view.selected, withSource ? { map: (frameId, evidence) => access.mapSource(cwd, frameId, evidence), totalMs: SOURCE_BUDGET_MS } : undefined),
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
  };
  return { ok: true, fields, screen };
}

const json = (value: unknown): ToolResult => text(JSON.stringify(value, null, 2));

async function whereThePersonIs(desk: Seats, seat: string, access: ProjectAccess, withSource: boolean): Promise<ToolResult> {
  const front = access.front();
  if (front.kind === 'no-window') return refusal('Onlook has no window.', 'no_window');
  if (front.kind !== 'project') {
    const screen = access.screen();
    return json({ front: front.kind === 'onboarding' ? 'onboarding' : 'projects_page', settings_open: screen.settingsOpen, window_on_screen: screen.windowOnScreen });
  }
  const named = { project: front.project, name: front.name };
  const seen = await projectView(desk, seat, access, access.resolve(front.project) ?? front.project, withSource);
  if (seen.ok) return json({ front: named, settings_open: seen.screen.settingsOpen, ...seen.fields });
  const screen = access.screen();
  return json({ front: named, settings_open: screen.settingsOpen, window_on_screen: screen.windowOnScreen, canvas: seen.line });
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

const PARK_SAY = z
  .string()
  .max(OUTSIDE_AGENT_LINE_LIMIT)
  .nullable()
  .optional()
  .describe('One short line to leave beside your parked cursor, in your own words: what you finished, or what you are asking them. Left out, no line shows, because what you said while working does not belong beside a cursor that has stopped.');

export function registerCursorTools(server: McpServer, agent: OutsideAgentName | null, seat: string, access: ProjectAccess, desk: Seats = seats): void {
  const follow = desk.follow;
  const place = (cwd: string, change: Parameters<Seats['place']>[3]): OutsideAgentPresence | null => desk.place(seat, cwd, agent, change);
  /** Looks for the element. After a page turn this call caused, the view may still be reaching the Frame's page, or the page still loading, so it waits for both, within a bound. */
  const probe = async (cwd: string, nodeId: string, selector: string, pageId: CanvasPageId | undefined): Promise<FrameEvaluation> => {
    const script = elementProbeScript(selector);
    if (pageId === undefined || !follow.isFollowing(seat, cwd)) return access.evaluate(cwd, nodeId, script);
    const until = Date.now() + PAGE_TURN_LIMIT_MS;
    let result: FrameEvaluation = frameRefusal('frame_not_loaded', "the person's view did not reach that page in time");
    while (Date.now() < until) {
      if ((await access.canvas(cwd)).currentPageId === pageId) {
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
    return follow.mayFront(seat) ? access.open(project) : { ok: false, result: text(NOT_OPEN) };
  };

  server.registerTool(
    'point_at',
    {
      description:
        "Move your cursor on Onlook's canvas to a Frame or other object, so the person watching sees where you are about to work, with an optional line beside it. " +
        'Your other canvas calls move the cursor to the object they touch on their own; point_at shows where you work with your own tools, such as editing the files a Frame shows, and what you are thinking between calls. ' +
        `A plain line clears itself after ${String(LINE_MS / 1_000)} s; a working line stays until you change it or park. After ${String(IDLE_PARK_MS / 1_000)} s with no Onlook call, Onlook parks your cursor beside your last object, unless a working line shows, and after ${String(LEAVE_MS / 1_000)} s it fades your cursor away.`,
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
      if (doc === null || name === undefined) return refusal(`This Project's canvas has no object ${nodeId}. list_frames lists them.`, 'not_found');
      const selector = args['selector'] as string | undefined;
      const line = {
        ...(args['say'] === undefined ? {} : { say: args['say'] as string | null }),
        ...(args['working'] === undefined ? {} : { working: args['working'] as boolean }),
      };
      const away = selector === undefined ? null : otherPage(doc, currentPageId, nodeId);
      if (away !== null && !follow.isFollowing(seat, cwd)) {
        return refusal(
          `${name} is on the page "${away.name}", and the person is looking at ${away.current} without following you, so Onlook cannot look inside it to find the element. point_at it without a selector; if they follow you, their view goes to that page and a selector works.`,
          'frame_on_other_page',
        );
      }
      if (desk.heldByOther(seat, cwd)) return text(ANOTHER_FOLLOWED);
      if (away !== null) place(cwd, { nodeId, ...line });
      const element = selector === undefined ? undefined : elementFound(await probe(cwd, nodeId, selector, away?.pageId));
      if (element !== undefined && !element.found) return refusal(`${element.reason} ${away === null ? 'Onlook did not move your cursor.' : `Your cursor is on ${name}, with nothing outlined.`}`, element.errorReason);
      const presence = away === null ? place(cwd, { nodeId, ...(selector === undefined ? {} : { selector }), ...line }) : place(cwd, { selector: selector! });
      if (presence === null) return text(ANOTHER_FOLLOWED);
      const outlined = element === undefined ? '' : ` Onlook outlines ${element.label} for the person.`;
      return text(`Your cursor is on ${name}.${outlined} ${lineText(presence)} ${await whatThePersonSees(desk, seat, cwd, nodeId, name)}`);
    }) as never,
  );

  server.registerTool(
    'park_cursor',
    {
      description:
        'Move your cursor just off the object you last worked on and hold it still. The person reads a moving cursor as you working, a still one as you paused, and a parked one as you done or waiting on them, ' +
        'so park it when you finish or stop to ask them something. Parking takes the line from your work with it, shimmering or not, so your cursor never reads as still working once it has stopped; ' +
        `a line you give here stays beside it for ${String(LINE_MS / 1_000)} s. Your next point_at or canvas call brings the cursor back.`,
      inputSchema: { project: access.projectArg, say: PARK_SAY },
      annotations: outsideAnnotations('park_cursor', { title: 'Park the cursor', readOnlyHint: true }),
    },
    access.counted('park_cursor', async (args) => {
      const opened = await reach(args['project'] as string);
      if (!opened.ok) return opened.result;
      const { cwd } = opened;
      if (desk.heldByOther(seat, cwd)) return text(ANOTHER_FOLLOWED);
      if (!desk.cursors.hasCursor(cwd)) {
        return text('Your cursor is not on this canvas yet, so there is nothing to park. point_at puts it on an object.');
      }
      const presence = place(cwd, { parked: true, ...(args['say'] === undefined ? {} : { say: args['say'] as string | null }) });
      if (presence === null) return text(ANOTHER_FOLLOWED);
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
      if (name === undefined) return refusal(`This Project's canvas has no object ${nodeId}. list_frames lists them.`, 'not_found');
      if (place(cwd, { nodeId, fit: true }) === null) return text(ANOTHER_FOLLOWED);
      return text(await whatThePersonSees(desk, seat, cwd, nodeId, name));
    }) as never,
  );

  server.registerTool(
    'get_view',
    {
      description:
        'See where the person is in Onlook and what they see. With no project: which tab is in front (a Project or the Projects page), whether Settings is open over it, and, for a Project in front, its view as below. ' +
        "With a project: whether its tab is in front, whether they follow your cursor, the page, the zoom, the canvas area in view (in the x/y list_frames uses), which objects are in view, what they have selected (objects on the canvas, and elements picked inside Frames with a selector point_at takes), and your cursor: where it is, its line, and whether it has arrived and shows on screen.",
      inputSchema: {
        project: access.projectArg.optional(),
        source: z
          .boolean()
          .optional()
          .describe("true adds the file and line each picked element most likely comes from, and how sure Onlook is, when it can place the element in the Project's files. It takes a moment for each element."),
      },
      annotations: outsideAnnotations('get_view', { title: "Read the person's view", readOnlyHint: true }),
    },
    access.counted('get_view', async (args) => {
      const withSource = args['source'] === true;
      const project = args['project'] as string | undefined;
      if (project === undefined) return whereThePersonIs(desk, seat, access, withSource);
      const cwd = access.resolve(project);
      if (cwd === undefined) {
        const { reason, errorReason } = access.whyNoProject(project);
        return refusal(reason, errorReason);
      }
      const seen = await projectView(desk, seat, access, cwd, withSource);
      return seen.ok ? json(seen.fields) : seen.result;
    }) as never,
  );
}
