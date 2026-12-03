import { describe, expect, it } from 'bun:test';
import type { CanvasDoc } from '@studio/events';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { NOT_OPEN, registerCursorTools, type ProjectAccess } from './cursor-tools.js';

type Handler = (args: Record<string, unknown>, extra: unknown) => Promise<{ content: { text: string }[]; isError?: boolean }>;

function rig(over: Partial<ProjectAccess> = {}) {
  const handlers = new Map<string, Handler>();
  const server = { registerTool: (name: string, _shape: unknown, handler: Handler) => void handlers.set(name, handler) } as unknown as McpServer;
  const opened: string[] = [];
  const evaluated: string[] = [];
  const access: ProjectAccess = {
    projectArg: z.string(),
    resolve: (project) => project,
    isWarm: () => Promise.resolve(false),
    open: (project) => {
      opened.push(project);
      return Promise.resolve({ ok: true, cwd: project });
    },
    counted: (_name, handler) => handler,
    evaluate: (_cwd, frameId) => {
      evaluated.push(frameId);
      return Promise.resolve({ ok: false, reason: 'no frame' });
    },
    canvas: () => Promise.resolve({ doc: null, currentPageId: undefined }),
    ...over,
  };
  registerCursorTools(server, 'codex', 'session-1', access);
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
