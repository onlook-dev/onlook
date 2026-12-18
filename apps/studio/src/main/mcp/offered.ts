import type { OutsideAgentTool } from '../telemetry/events.js';

export const OFFERED_CANVAS_TOOLS = [
  'set_frame_url',
  'list_frames',
  'list_pages',
  'create_page',
  'rename_page',
  'reorder_page',
  'delete_page',
  'move_nodes_to_page',
  'create_frame',
  'create_section',
  'move_frame',
  'move_frames',
  'duplicate_frames',
  'rename_frame',
  'reorder_frame',
  'create_text',
  'set_text',
  'create_image',
  'remove_frame',
  'remove_frames',
  'evaluate_in_frame',
  'read_frame',
  'capture_frame',
  'undo_canvas',
  'redo_canvas',
] as const satisfies readonly OutsideAgentTool[];

const ONLOOK_TOOLS = ['get_onlook_guide', 'open_folder', 'list_projects', 'open_project', 'create_project', 'rename_project', 'list_tabs', 'close_tabs', 'list_project_files', 'read_project_file', 'write_project_file', 'edit_project_file', 'delete_project_file', 'resize_frame', 'emote'] as const satisfies readonly OutsideAgentTool[];

const CURSOR_TOOLS = ['point_at', 'park_cursor', 'show_frame', 'get_view'] as const satisfies readonly OutsideAgentTool[];

/** Offered only to an agent on this Mac, never through the relay or the hosted catalog. */
const LOCAL_RUN_TOOLS = ['get_project_setup', 'save_project_setup', 'run_project_setup', 'server_running'] as const satisfies readonly OutsideAgentTool[];

export type LocalRunToolName = (typeof LOCAL_RUN_TOOLS)[number];

/** Offered only to an agent on this computer, and only with `agent-feedback` on (ONL-3737). */
const LOCAL_FEEDBACK_TOOLS = ['send_feedback'] as const satisfies readonly OutsideAgentTool[];

export type OfferedToolName = (typeof OFFERED_CANVAS_TOOLS)[number] | (typeof ONLOOK_TOOLS)[number] | (typeof CURSOR_TOOLS)[number] | LocalRunToolName | (typeof LOCAL_FEEDBACK_TOOLS)[number] | 'read_sample';

/** Every tool an outside agent may be offered, which `send_feedback` names one of. */
export const OUTSIDE_TOOL_NAMES: readonly string[] = [...OFFERED_CANVAS_TOOLS, 'resize_frame', ...ONLOOK_TOOLS, ...CURSOR_TOOLS, ...LOCAL_RUN_TOOLS, ...LOCAL_FEEDBACK_TOOLS, 'read_sample'];

const OFFERED = new Set<string>([...OFFERED_CANVAS_TOOLS, ...ONLOOK_TOOLS, ...CURSOR_TOOLS, ...LOCAL_RUN_TOOLS, ...LOCAL_FEEDBACK_TOOLS]);

export function isOfferedTool(name: string): name is OfferedToolName {
  return OFFERED.has(name);
}

export interface ToolAnnotations {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  openWorldHint?: boolean;
  idempotentHint?: boolean;
}

const OVERRIDES: Partial<Record<OfferedToolName, ToolAnnotations>> = {
  create_frame: { openWorldHint: true },
  set_frame_url: { openWorldHint: true },
  evaluate_in_frame: { openWorldHint: true, destructiveHint: true },
  undo_canvas: { destructiveHint: true },
  redo_canvas: { destructiveHint: true },
  capture_frame: { readOnlyHint: true },
  get_project_setup: { readOnlyHint: true, destructiveHint: false },
  save_project_setup: { readOnlyHint: false, destructiveHint: true },
  run_project_setup: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  server_running: { readOnlyHint: true, destructiveHint: false },
  send_feedback: { openWorldHint: true },
};

export function outsideAnnotations(name: OfferedToolName, own: ToolAnnotations | undefined): ToolAnnotations {
  return { readOnlyHint: false, destructiveHint: false, ...own, openWorldHint: false, ...OVERRIDES[name] };
}
