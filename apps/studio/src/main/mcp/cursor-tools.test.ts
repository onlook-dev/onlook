import { describe, expect, it } from 'bun:test';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { NOT_OPEN, registerCursorTools, type ProjectAccess } from './cursor-tools.js';

type Handler = (args: Record<string, unknown>, extra: unknown) => Promise<{ content: { text: string }[]; isError?: boolean }>;

function rig() {
  const handlers = new Map<string, Handler>();
  const server = { registerTool: (name: string, _shape: unknown, handler: Handler) => void handlers.set(name, handler) } as unknown as McpServer;
  const opened: string[] = [];
  const access: ProjectAccess = {
    projectArg: z.string(),
    resolve: (project) => project,
    isWarm: () => Promise.resolve(false),
    open: (project) => {
      opened.push(project);
      return Promise.resolve({ ok: true, cwd: project });
    },
    counted: (_name, handler) => handler,
    evaluate: () => Promise.resolve({ ok: false, reason: 'no frame' }),
  };
  registerCursorTools(server, 'codex', 'session-1', access);
  const call = async (tool: string, args: Record<string, unknown>) => (await handlers.get(tool)!(args, {})).content.map((part) => part.text).join('');
  return { call, opened };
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
