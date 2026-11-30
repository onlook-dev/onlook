import type { EffortLevel } from './events.js';
import type { HarnessId } from './models.js';

export interface ControlProject {
  displayName: string;
  workspace: string;
  path: string;
  branch: string;
  harness?: HarnessId;
  model?: string;
  busy: boolean;
}

/** The only commands the control socket forwards. */
export type ControlCommand =
  | { type: 'prompt'; text: string }
  | { type: 'session.newChat' }
  | { type: 'session.setModel'; model: string }
  | { type: 'session.setEffort'; effort: EffortLevel | null }
  | { type: 'interrupt' }
  | { type: 'permission.respond'; requestId: string; optionId: string };

export type ControlRequest =
  | { op: 'projects' }
  | { op: 'snapshot'; project: string; sinceSeq?: number }
  | { op: 'command'; project: string; command: ControlCommand };

export type ControlResponse = { ok: true; result: unknown } | { ok: false; error: string };

export type ControlResolution = { ok: true; project: ControlProject } | { ok: false; error: string };

/** A project matches by its path, its display name or its workspace name; one match is required. */
export function resolveControlProject(projects: readonly ControlProject[], query: string): ControlResolution {
  const matches = projects.filter((project) => project.path === query || project.displayName === query || project.workspace === query);
  const [only] = matches;
  if (matches.length === 1 && only !== undefined) return { ok: true, project: only };
  if (matches.length === 0) return { ok: false, error: `no project matches "${query}"` };
  return { ok: false, error: `"${query}" matches ${matches.length} projects: ${matches.map((project) => project.path).join(', ')}` };
}
