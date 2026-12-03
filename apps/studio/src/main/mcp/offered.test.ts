import { describe, expect, it } from 'bun:test';
import { PROJECT_SETUP_TOOL_NAMES } from '@studio/events';
import { inertToolSinks } from '../agent-host/appserver/tools.js';
import { studioToolDefinitions } from '../agent-host/studio-tools.js';
import { isOfferedTool, OFFERED_CANVAS_TOOLS, outsideAnnotations, type ToolAnnotations } from './offered.js';

describe('the tools an outside agent is offered', () => {
  it('every canvas tool is one Onlook offers its own agent', () => {
    process.env['STUDIO_FLAGS'] = 'sections';
    try {
      const own = new Set(studioToolDefinitions(inertToolSinks()).map((tool) => tool.name));
      expect(OFFERED_CANVAS_TOOLS.filter((name) => !own.has(name))).toEqual([]);
    } finally {
      delete process.env['STUDIO_FLAGS'];
    }
  });

  it('none of them runs commands on the Mac', () => {
    for (const name of Object.values(PROJECT_SETUP_TOOL_NAMES)) expect(isOfferedTool(name)).toBe(false);
  });

  it('only the tools that reach a page outside Onlook say so, and the rest say they do not', () => {
    expect(outsideAnnotations('evaluate_in_frame', { readOnlyHint: false }).openWorldHint).toBe(true);
    expect(outsideAnnotations('list_frames', { readOnlyHint: true })).toMatchObject({ readOnlyHint: true, openWorldHint: false });
  });

  it('a tool that asks the person first in Project Chat, or runs a script in their page, is marked destructive outside it', () => {
    const own = new Map(studioToolDefinitions(inertToolSinks()).map((tool) => [tool.name, (tool as { annotations?: ToolAnnotations }).annotations]));
    for (const name of ['delete_page', 'undo_canvas', 'redo_canvas', 'evaluate_in_frame'] as const) {
      expect({ name, destructive: outsideAnnotations(name, own.get(name)).destructiveHint }).toEqual({ name, destructive: true });
    }
  });
});
