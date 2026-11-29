import {
  resolveControlProject,
  type AgentCommandAcceptance,
  type AgentSnapshot,
  type ClientCommand,
  type ControlProject,
  type ControlResponse,
} from '@studio/events';

export interface ControlDeps {
  projects(): ControlProject[];
  snapshot(path: string, sinceSeq?: number): AgentSnapshot | undefined;
  /** Starts the project's session as opening its tab does, so a prompt needs no window. */
  open(path: string): Promise<void>;
  command(path: string, command: ClientCommand): Promise<AgentCommandAcceptance>;
}

const ok = (result: unknown): ControlResponse => ({ ok: true, result });
const fail = (error: string): ControlResponse => ({ ok: false, error });

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** Rebuilt from named fields, so a request carries nothing the window's own commands would not. */
function commandFrom(value: unknown): ClientCommand | undefined {
  if (!isRecord(value)) return undefined;
  switch (value.type) {
    case 'prompt':
      return typeof value.text === 'string' ? { type: 'prompt', text: value.text, answersQuestion: true } : undefined;
    case 'session.newChat':
      return { type: 'session.newChat' };
    case 'session.setModel':
      return typeof value.model === 'string' ? { type: 'session.setModel', model: value.model } : undefined;
    case 'session.setEffort':
      return value.effort === null || typeof value.effort === 'string' ? { type: 'session.setEffort', effort: value.effort } : undefined;
    case 'interrupt':
      return { type: 'interrupt' };
    case 'permission.respond':
      return typeof value.requestId === 'string' && typeof value.optionId === 'string'
        ? { type: 'permission.respond', requestId: value.requestId, optionId: value.optionId }
        : undefined;
    default:
      return undefined;
  }
}

export async function handleControlRequest(deps: ControlDeps, line: string): Promise<ControlResponse> {
  try {
    let request: unknown;
    try {
      request = JSON.parse(line);
    } catch {
      return fail('request is not JSON');
    }
    if (!isRecord(request)) return fail('request must be an object');
    if (request.op === 'projects') return ok(deps.projects());
    if (typeof request.project !== 'string') return fail('project is required');
    const resolved = resolveControlProject(deps.projects(), request.project);
    if (!resolved.ok) return fail(resolved.error);
    const path = resolved.project.path;
    if (request.op === 'snapshot') {
      const snapshot = deps.snapshot(path, typeof request.sinceSeq === 'number' ? request.sinceSeq : undefined);
      return snapshot === undefined ? fail('the agent host is not running') : ok(snapshot);
    }
    if (request.op === 'command') {
      const command = commandFrom(request.command);
      if (command === undefined) return fail('unknown or malformed command');
      const needsSession = command.type === 'prompt' || command.type === 'session.setModel' || command.type === 'session.setEffort' || command.type === 'session.newChat';
      if (needsSession) await deps.open(path);
      return ok(await deps.command(path, command));
    }
    return fail('unknown op');
  } catch (error) {
    return fail(error instanceof Error ? error.message : 'control request failed');
  }
}
