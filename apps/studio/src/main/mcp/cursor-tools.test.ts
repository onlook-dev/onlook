import { describe, expect, it } from 'bun:test';
import type { CanvasDoc, ElementEvidence, OutsideAgentViewAnswer } from '@studio/events';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { OutsideAgentPresenceEvent } from '@studio/events';
import { NOT_OPEN, registerCursorTools, type ProjectAccess } from './cursor-tools.js';
import { createSeats, type Seats } from './seats.js';

type Handler = (args: Record<string, unknown>, extra: unknown) => Promise<{ content: { text: string }[]; isError?: boolean }>;

function rig(over: Partial<ProjectAccess> = {}, desk?: Seats, seat = 'session-1') {
  const handlers = new Map<string, Handler>();
  const server = { registerTool: (name: string, _shape: unknown, handler: Handler) => void handlers.set(name, handler) } as unknown as McpServer;
  const opened: string[] = [];
  const evaluated: string[] = [];
  const access: ProjectAccess = {
    projectArg: z.string(),
    resolve: (project) => project,
    whyNoProject: () => ({ reason: '', errorReason: 'unknown_project' }),
    isWarm: () => Promise.resolve(false),
    open: (project) => {
      opened.push(project);
      return Promise.resolve({ ok: true, cwd: project });
    },
    counted: (_name, handler) => handler,
    evaluate: (_cwd, frameId) => {
      evaluated.push(frameId);
      return Promise.resolve({ ok: false, reason: 'no frame', failure: 'frame_not_loaded' });
    },
    canvas: () => Promise.resolve({ doc: null, currentPageId: undefined }),
    tabWake: () => 'closed',
    place: () => 'front',
    readView: () => Promise.resolve(null),
    front: () => ({ kind: 'projects', count: 0 }),
    screen: () => ({ settingsOpen: false, windowOnScreen: true }),
    mapSource: () => Promise.resolve({ ok: false, decline: 'no-react' }),
    ...over,
  };
  registerCursorTools(server, 'codex', seat, access, desk);
  const call = async (tool: string, args: Record<string, unknown>) => (await handlers.get(tool)!(args, {})).content.map((part) => part.text).join('');
  return { call, opened, evaluated };
}

describe("an agent the person is not following leaves the person's tab alone", () => {
  it('reading the view of a closed Project opens nothing', async () => {
    const { call, opened } = rig();
    expect(await call('get_view', { project: '/p/closed' })).toContain('not open in Onlook');
    expect(opened).toEqual([]);
  });

  it('pointing at, parking in or showing a Frame of a closed Project opens nothing and says why', async () => {
    const { call, opened } = rig();
    for (const [tool, args] of [
      ['point_at', { project: '/p/closed', frame_id: 'f1' }],
      ['park_cursor', { project: '/p/closed' }],
      ['show_frame', { project: '/p/closed', frame_id: 'f1' }],
    ] as const) {
      expect(await call(tool, args)).toBe(NOT_OPEN);
    }
    expect(opened).toEqual([]);
  });
});

const twoPages = {
  schemaVersion: 1,
  docId: 'd',
  revision: 1,
  pages: { home: { id: 'home', name: 'Home', order: 0 }, pricing: { id: 'pricing', name: 'Pricing', order: 1 } },
  nodes: { f2: { id: 'f2', pageId: 'pricing', name: 'Plans', x: 0, y: 0, width: 400, height: 300, order: 0, kind: 'text', content: { text: 'Plans' } } },
} as unknown as CanvasDoc;

describe('an element in a Frame on another page', () => {
  it('is refused in plain words when the person is not following, without looking inside the Frame', async () => {
    const { call, evaluated } = rig({ isWarm: () => Promise.resolve(true), canvas: () => Promise.resolve({ doc: twoPages, currentPageId: 'home' }) });
    const answer = await call('point_at', { project: '/p/a', frame_id: 'f2', selector: '#buy' });
    expect(answer).toContain('on the page "Pricing"');
    expect(answer).toContain('looking at "Home" without following you');
    expect(evaluated).toEqual([]);
  });
});

const onePage = {
  schemaVersion: 1,
  docId: 'd',
  revision: 1,
  pages: { home: { id: 'home', name: 'Home', order: 0 } },
  nodes: {
    f1: { id: 'f1', pageId: 'home', name: 'Hero', x: 0, y: 0, width: 400, height: 300, order: 0, kind: 'text', content: { text: 'Hero' } },
    f2: { id: 'f2', pageId: 'home', name: 'Footer', x: 600, y: 0, width: 400, height: 300, order: 1, kind: 'text', content: { text: 'Footer' } },
  },
} as unknown as CanvasDoc;

function twoSessions(evaluate: ProjectAccess['evaluate'] = () => Promise.resolve({ ok: true, value: JSON.stringify({ tag: 'button', text: 'Buy' }) })) {
  const sent: OutsideAgentPresenceEvent[] = [];
  const desk = createSeats({ frontPath: () => '/p/a', reveal: () => undefined, docIdOf: () => 'd', emit: (_cwd, event) => sent.push(event), acrossTabs: () => false });
  const access: Partial<ProjectAccess> = { isWarm: () => Promise.resolve(true), canvas: () => Promise.resolve({ doc: onePage, currentPageId: 'home' }), evaluate };
  const first = rig(access, desk, 'codex.1');
  const second = rig(access, desk, 'claude-code.2');
  const last = (): OutsideAgentPresenceEvent => sent.at(-1)!;
  return { desk, sent, first, second, last };
}

describe('two agent sessions in one Project', () => {
  it("the person's stop lands on the followed session whichever moved last, and the other's moves never change what the tab shows", async () => {
    const { desk, sent, first, second, last } = twoSessions();
    await first.call('point_at', { project: '/p/a', frame_id: 'f1' });
    expect(last()).toMatchObject({ following: true, presence: { target: { nodeId: 'f1' } } });
    expect(await second.call('point_at', { project: '/p/a', frame_id: 'f2' })).toContain('following another agent');
    expect(sent.every((event) => event.following)).toBe(true);
    expect(last().presence?.target?.nodeId).toBe('f1');
    desk.personFollow({ docId: 'd', intent: 1, following: false, why: 'pan' });
    expect(desk.follow.isFollowingIn('/p/a')).toBe(false);
    expect(last().following).toBe(false);
    await second.call('point_at', { project: '/p/a', frame_id: 'f2' });
    await first.call('point_at', { project: '/p/a', frame_id: 'f1' });
    expect(desk.follow.isFollowingIn('/p/a')).toBe(false);
    expect(last().following).toBe(false);
  });

  it("a session that closes takes its cursor and its following with it, and the next agent's cursor starts following", async () => {
    const { desk, first, second, last } = twoSessions();
    await first.call('point_at', { project: '/p/a', frame_id: 'f1' });
    desk.end('codex.1');
    expect(last()).toMatchObject({ presence: null, following: false });
    await second.call('point_at', { project: '/p/a', frame_id: 'f2' });
    expect(desk.follow.isFollowing('claude-code.2', '/p/a')).toBe(true);
    expect(last()).toMatchObject({ following: true, presence: { target: { nodeId: 'f2' } } });
  });
});

describe('a cursor parked with no line of its own', () => {
  it('answers that no line shows beside it, whatever the agent was saying while it worked', async () => {
    const { first, last } = twoSessions();
    await first.call('point_at', { project: '/p/a', frame_id: 'f1', say: 'Rewriting the hero', working: true });
    const answer = await first.call('park_cursor', { project: '/p/a' });
    expect(answer).toContain('No line shows beside it.');
    expect(answer).not.toContain('Rewriting the hero');
    expect(last().presence).toMatchObject({ parked: true, say: null, working: false });
  });

  it('keeps a line the park brings, without a shimmer', async () => {
    const { first, last } = twoSessions();
    await first.call('point_at', { project: '/p/a', frame_id: 'f1', say: 'Rewriting the hero', working: true });
    expect(await first.call('park_cursor', { project: '/p/a', say: 'Which palette do you want?' })).toContain('Beside it: "Which palette do you want?".');
    expect(last().presence).toMatchObject({ parked: true, say: 'Which palette do you want?', working: false });
  });
});

describe('a cursor another session takes over', () => {
  it("never carries the last session's line", async () => {
    const { desk, first, second, last } = twoSessions();
    await first.call('point_at', { project: '/p/a', frame_id: 'f1', say: 'Looking at the hero' });
    desk.personFollow({ docId: 'd', intent: 1, following: false, why: 'pan' });
    expect(await second.call('point_at', { project: '/p/a', frame_id: 'f2' })).not.toContain('Looking at the hero');
    expect(last().presence?.say).toBeNull();
  });
});

describe('a followed agent whose cursor has left', () => {
  it("is followed no more, so the next agent's cursor in the tab in front starts following", async () => {
    const { desk, second, last } = twoSessions();
    const first = rig({ isWarm: () => Promise.resolve(true), canvas: () => Promise.resolve({ doc: onePage, currentPageId: 'home' }) }, desk, 'codex.1');
    await first.call('point_at', { project: '/p/a', frame_id: 'f1' });
    desk.cursors.leave('/p/a');
    expect(last()).toMatchObject({ presence: null, following: false });
    await second.call('point_at', { project: '/p/a', frame_id: 'f2' });
    expect(desk.follow.isFollowing('claude-code.2', '/p/a')).toBe(true);
  });
});

describe('an element pointed at while followed', () => {
  it('on the page already shown, a failing look answers at once instead of waiting for a page turn', async () => {
    let looks = 0;
    const { first } = twoSessions(() => {
      looks += 1;
      return Promise.resolve({ ok: false, reason: 'the page is not loaded', failure: 'frame_not_loaded' });
    });
    await first.call('point_at', { project: '/p/a', frame_id: 'f1' });
    const startedAt = Date.now();
    await first.call('point_at', { project: '/p/a', frame_id: 'f2', selector: '#buy' });
    expect(Date.now() - startedAt).toBeLessThan(500);
    expect(looks).toBe(1);
  });
});

describe('reading where the person is, with no Project named', () => {
  it('names the Projects page and Settings without reading any canvas', async () => {
    const { call } = rig({ screen: () => ({ settingsOpen: true, windowOnScreen: false }), canvas: () => Promise.reject(new Error('read a canvas')) });
    expect(JSON.parse(await call('get_view', {}))).toEqual({ front: 'projects_page', settings_open: true, window_on_screen: false });
  });

  it('names the Project in front, and says so when its canvas cannot be read yet', async () => {
    const { call } = rig({ front: () => ({ kind: 'project', name: 'Landing', project: '/p/landing' }), tabWake: () => 'awake', isWarm: () => Promise.resolve(false) });
    const where = JSON.parse(await call('get_view', {})) as Record<string, unknown>;
    expect(where['front']).toEqual({ project: '/p/landing', name: 'Landing' });
    expect(where['canvas']).toContain('still opening');
  });

  it('refuses when Onlook has no window', async () => {
    const { call } = rig({ front: () => ({ kind: 'no-window' }) });
    expect(await call('get_view', {})).toBe('Onlook has no window.');
  });
});

const oneFrame = {
  schemaVersion: 1,
  docId: 'd',
  revision: 1,
  pages: { home: { id: 'home', name: 'Home', order: 0 } },
  nodes: { f1: { id: 'f1', pageId: 'home', name: 'Hero', x: 0, y: 0, width: 400, height: 300, order: 0, kind: 'browser', content: { homeUrl: 'http://localhost:3000/' } } },
} as unknown as CanvasDoc;

const picked: ElementEvidence = { kind: 'element', id: 'e1', tag: 'h1', domPath: 'html > body:nth-of-type(1) > h1:nth-of-type(1)', outerHtmlSnippet: '<h1>Hi</h1>', textContent: 'Hi', classes: [], frameUrl: 'http://localhost:3000/' };

function viewWith(selected: OutsideAgentViewAnswer['selected']): OutsideAgentViewAnswer {
  return { requestId: 1, pageId: 'home', zoom: 1, visible: { x: 0, y: 0, width: 800, height: 600 }, inView: [{ id: 'f1', whole: true }], cursor: null, windowShown: true, selected };
}

const warm = (selected: OutsideAgentViewAnswer['selected'], over: Partial<ProjectAccess> = {}) =>
  rig({ tabWake: () => 'awake', isWarm: () => Promise.resolve(true), canvas: () => Promise.resolve({ doc: oneFrame, currentPageId: 'home' }), readView: () => Promise.resolve(viewWith(selected)), ...over });

describe("reading a Project's selection", () => {
  it('a warm tab with nothing picked reads two empty lists, where a closed one reads as not open', async () => {
    const empty = JSON.parse(await warm({ nodeIds: [], elements: [] }).call('get_view', { project: '/p/a' })) as { selected: unknown };
    expect(empty.selected).toEqual({ objects: [], elements: [] });
    expect(await rig().call('get_view', { project: '/p/a' })).toContain('not open in Onlook');
  });

  it("passes the tab's selection through, and places elements in files only when asked", async () => {
    const asked: string[] = [];
    const mapSource: ProjectAccess['mapSource'] = (_cwd, _frameId, evidence) => {
      asked.push(evidence.id);
      return Promise.resolve({ ok: false, decline: 'unmapped' });
    };
    const selected = { nodeIds: ['f1'], elements: [{ frameId: 'f1', evidence: picked, stale: false }] };
    const plain = JSON.parse(await warm(selected, { mapSource }).call('get_view', { project: '/p/a' })) as { selected: { objects: unknown[]; elements: Record<string, unknown>[] } };
    expect(plain.selected.objects).toEqual([{ frame_id: 'f1', name: 'Hero' }]);
    expect(plain.selected.elements[0]).toMatchObject({ frame_id: 'f1', selector: picked.domPath, tag: 'h1' });
    expect(plain.selected.elements[0]).not.toHaveProperty('source');
    expect(asked).toEqual([]);
    const placed = JSON.parse(await warm(selected, { mapSource }).call('get_view', { project: '/p/a', source: true })) as { selected: { elements: Record<string, unknown>[] } };
    expect(placed.selected.elements[0]).toMatchObject({ source: null });
    expect(asked).toEqual(['e1']);
  });

  it('says Settings covers the canvas when it is open over the front tab', async () => {
    const view = JSON.parse(await warm({ nodeIds: [], elements: [] }, { screen: () => ({ settingsOpen: true, windowOnScreen: true }) }).call('get_view', { project: '/p/a' })) as { tab: string };
    expect(view.tab).toContain('Settings');
    expect(view.tab).not.toContain('sees this canvas');
  });

  it('tells a tab asleep behind, one still loading in front and one that failed apart, without asking the tab', async () => {
    const read = () => Promise.reject(new Error('asked a tab that cannot answer'));
    const asleep = await rig({ tabWake: () => 'asleep', place: () => 'behind', readView: read }).call('get_view', { project: '/p/a' });
    const loading = await rig({ tabWake: () => 'asleep', place: () => 'front', readView: read }).call('get_view', { project: '/p/a' });
    const failed = await rig({ tabWake: () => 'failed', readView: read }).call('get_view', { project: '/p/a' });
    expect(asleep).toContain('asleep');
    expect(loading).toContain('still loading');
    expect(failed).toContain('failed to load');
    expect(new Set([asleep, loading, failed]).size).toBe(3);
  });
});
