import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { IPC_EMIT, OUTSIDE_AGENT_LINE_LIMIT, type OutsideAgentName, type OutsideAgentPresence } from '@studio/events';
import { canvasPagedSnapshotFor } from '../canvas/index.js';
import { knownCanvasDocId } from '../canvas/registry.js';
import { views } from '../tabs/views.js';
import { text, type ToolResult } from './blank-projects.js';
import { createPresences, IDLE_PARK_MS, LEAVE_MS, LINE_MS } from './presence.js';
import { outsideAnnotations, type OfferedToolName } from './offered.js';

type Handler = (args: Record<string, unknown>, extra: unknown) => Promise<{ content: unknown[]; isError?: boolean }>;

export interface ProjectAccess {
  projectArg: z.ZodType;
  /** Resolves the Project and opens its tab, or answers why it can't. */
  open: (project: string) => Promise<{ ok: true; cwd: string } | { ok: false; result: ToolResult }>;
  counted: (name: OfferedToolName, handler: Handler) => Handler;
}

const cursors = createPresences((cwd, presence) => {
  const docId = knownCanvasDocId(cwd);
  if (docId !== undefined) views.routeTo(cwd, IPC_EMIT.outsideAgentPresence, { docId, presence });
});

const OBJECT_ARGS = ['frame_id', 'text_id', 'frame_ids', 'object_ids'] as const;

export function objectNamedIn(args: Record<string, unknown>): string | undefined {
  for (const key of OBJECT_ARGS) {
    const value = args[key];
    if (typeof value === 'string' && value !== '') return value;
    if (Array.isArray(value) && typeof value[0] === 'string') return value[0];
  }
  return undefined;
}

export function touchObject(cwd: string, agent: OutsideAgentName | null, nodeId: string | undefined): void {
  if (nodeId === undefined) cursors.noteCall(cwd);
  else cursors.update(cwd, agent, { nodeId });
}

async function objectName(cwd: string, nodeId: string): Promise<string | undefined> {
  const node = (await canvasPagedSnapshotFor(cwd)).doc?.nodes[nodeId];
  if (node === undefined) return undefined;
  return node.name.trim() === '' ? nodeId : node.name;
}

function lineText(presence: OutsideAgentPresence): string {
  if (presence.say === null) return 'No line shows beside it.';
  return `Beside it: "${presence.say}"${presence.working ? ', shimmering while you work' : ''}.`;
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
  .describe('true makes the line shimmer: for something you are doing or checking right now ("Trying a warmer palette"), never for a plain statement ("That reads better now").');

export function registerCursorTools(server: McpServer, agent: OutsideAgentName | null, access: ProjectAccess): void {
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
        say: SAY,
        working: WORKING,
      },
      annotations: outsideAnnotations('point_at', { title: 'Point at an object', readOnlyHint: true }),
    },
    access.counted('point_at', async (args) => {
      const opened = await access.open(args['project'] as string);
      if (!opened.ok) return opened.result;
      const { cwd } = opened;
      const nodeId = args['frame_id'] as string;
      const name = await objectName(cwd, nodeId);
      if (name === undefined) return text(`This Project's canvas has no object ${nodeId}. list_frames lists them.`, true);
      const presence = cursors.update(cwd, agent, {
        nodeId,
        ...(args['say'] === undefined ? {} : { say: args['say'] as string | null }),
        ...(args['working'] === undefined ? {} : { working: args['working'] as boolean }),
      });
      return text(`Your cursor is on ${name}. ${lineText(presence)}`);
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
      const opened = await access.open(args['project'] as string);
      if (!opened.ok) return opened.result;
      const { cwd } = opened;
      if (!cursors.hasCursor(cwd)) {
        return text('Your cursor is not on this canvas yet, so there is nothing to park. point_at puts it on an object.');
      }
      const presence = cursors.update(cwd, agent, { parked: true, ...(args['say'] === undefined ? {} : { say: args['say'] as string | null }) });
      return text(`Your cursor is parked beside your last object. ${lineText(presence)}`);
    }) as never,
  );
}
