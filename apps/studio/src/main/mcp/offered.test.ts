import { describe, expect, it } from 'bun:test';
import { PROJECT_SETUP_TOOL_NAMES } from '@studio/events';
import { STUDIO_TOOL_NAMES } from '../agent-host/tool-names.js';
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
    const own = new Map(studioToolDefinitions(inertToolSinks(), false).map((tool) => [tool.name, (tool as { annotations?: ToolAnnotations }).annotations]));
    for (const name of ['delete_page', 'undo_canvas', 'redo_canvas', 'evaluate_in_frame'] as const) {
      expect({ name, destructive: outsideAnnotations(name, own.get(name)).destructiveHint }).toEqual({ name, destructive: true });
    }
    expect(outsideAnnotations('capture_frame', own.get('capture_frame'))).toMatchObject({ readOnlyHint: true, destructiveHint: false });
  });
});

describe('what the outside tools say', () => {
  const PROJECT_CHAT_ARGS = ['done', 'quote', 'pending', 'setup_script'];

  for (const flags of ['sections', 'sections,frame-covers']) {
    it(`names no tool an outside agent is not offered, and asks for nothing only Project Chat uses (${flags})`, () => {
      process.env['STUDIO_FLAGS'] = flags;
      try {
        const tools = studioToolDefinitions(inertToolSinks(), false).filter((tool) => isOfferedTool(tool.name));
        const unoffered = STUDIO_TOOL_NAMES.filter((name) => !isOfferedTool(name));
        for (const tool of tools) {
          const shape = tool.inputSchema as Record<string, { description?: string }>;
          const words = [tool.description, ...Object.values(shape).map((field) => field.description ?? '')].join(' ');
          expect({ tool: tool.name, names: unoffered.filter((name) => words.includes(name)) }).toEqual({ tool: tool.name, names: [] });
          expect({ tool: tool.name, args: Object.keys(shape).filter((arg) => PROJECT_CHAT_ARGS.includes(arg)) }).toEqual({ tool: tool.name, args: [] });
          expect({ tool: tool.name, mentions: PROJECT_CHAT_ARGS.filter((arg) => new RegExp(`\\b${arg}\\b`).test(words)) }).toEqual({ tool: tool.name, mentions: [] });
        }
      } finally {
        delete process.env['STUDIO_FLAGS'];
      }
    });

    it(`describes every argument, and names only arguments the tool itself takes (${flags})`, () => {
      process.env['STUDIO_FLAGS'] = flags;
      try {
        const tools = studioToolDefinitions(inertToolSinks(), false).filter((tool) => isOfferedTool(tool.name));
        const argNames = new Set(tools.flatMap((tool) => Object.keys(tool.inputSchema as object)).filter((arg) => arg.includes('_')));
        for (const tool of tools) {
          const shape = tool.inputSchema as Record<string, { description?: string }>;
          const words = [tool.description, ...Object.values(shape).map((field) => field.description ?? '')].join(' ');
          const undescribed = Object.keys(shape).filter((arg) => !shape[arg]?.description);
          const foreign = [...argNames].filter((arg) => !(arg in shape) && new RegExp(`\\b${arg}\\b`).test(words));
          expect({ tool: tool.name, undescribed, foreign }).toEqual({ tool: tool.name, undescribed: [], foreign: [] });
        }
      } finally {
        delete process.env['STUDIO_FLAGS'];
      }
    });
  }
});
