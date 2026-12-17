import type { OutsideAgentClientApp, OutsideAgentClientKind, OutsideAgentMade } from '../telemetry/events.js';
import { capture, resolveWorkspaceTelemetryProperties, telemetryRequestsAllowed } from '../telemetry/index.js';
import { telemetrySessionId } from './clients.js';
import type { OfferedToolName } from './offered.js';
import { watchVisitFiles } from './visit-files.js';
import { createVisits } from './visits.js';

interface About {
  by: { client_kind: OutsideAgentClientKind; client_app?: OutsideAgentClientApp; via: 'local' };
  projectId: string;
}

const visits = createVisits<About>({
  watch: watchVisitFiles,
  send: ({ seat, about, files, ...visit }) => {
    const session = telemetrySessionId(seat);
    capture('outside_agent_visit_ended', {
      ...about.by,
      ...(session === undefined ? {} : { mcp_session_id: session }),
      project_id: about.projectId,
      duration_ms: visit.duration_ms,
      tool_calls: visit.tool_calls,
      canvas_edits: visit.canvas_edits,
      onlook_file_edits: visit.onlook_file_edits,
      ...files,
      ...(visit.had_visible_edit === undefined ? {} : { had_visible_edit: visit.had_visible_edit }),
      ended_by: visit.ended_by,
    });
  },
});

/** A local agent's call naming the Project at `cwd` began; undefined when nothing is summarised for it. */
export function visitCall(seat: string, cwd: string, by: OutsideAgentMade): ((tool: OfferedToolName, ok: boolean) => void) | undefined {
  const { client_kind: clientKind, client_app: clientApp, via } = by;
  if (via !== 'local' || clientKind === undefined || !telemetryRequestsAllowed()) return undefined;
  const projectId = resolveWorkspaceTelemetryProperties(cwd)?.project_id;
  if (projectId === undefined) return undefined;
  return visits.began(seat, cwd, { by: { client_kind: clientKind, ...(clientApp === undefined ? {} : { client_app: clientApp }), via }, projectId });
}

export function endAgentVisits(seat: string): Promise<void> {
  return visits.endSession(seat);
}

export function endAllAgentVisits(): Promise<void> {
  return visits.endAll();
}
