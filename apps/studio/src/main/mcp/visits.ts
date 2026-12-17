import { STUDIO_TOOLS } from '../agent-host/tool-names.js';
import { log } from '../log/index.js';
import type { OfferedToolName } from './offered.js';

export const VISIT_IDLE_MS = 15 * 60_000;

type VisitEndedBy = 'idle' | 'session_end' | 'quit';

export interface VisitFiles {
  files_changed: number;
  lines_added: number;
  lines_removed: number;
}

export interface FileWatch {
  /** What changed in the Project's files since the visit started; undefined when Onlook could not see. */
  end: () => Promise<VisitFiles | undefined>;
  /** Gives the watch up without looking again. */
  close: () => Promise<void>;
}

export interface VisitSummary<About> {
  seat: string;
  cwd: string;
  about: About;
  duration_ms: number;
  tool_calls: number;
  canvas_edits: number;
  onlook_file_edits: number;
  files?: VisitFiles;
  /** Absent when no canvas edit was made and the files were not seen. */
  had_visible_edit?: boolean;
  ended_by: VisitEndedBy;
}

export interface VisitDeps<About> {
  watch: (cwd: string) => FileWatch | undefined;
  send: (summary: VisitSummary<About>) => void;
}

type CallDone = (tool: OfferedToolName, ok: boolean) => void;

export interface Visits<About> {
  /** A call from `seat` that names the Project at `cwd` began; `about` is kept from a visit's first call. Call the answer with the tool and whether it worked once the call has run. */
  began: (seat: string, cwd: string, about: About) => CallDone;
  endSession: (seat: string) => Promise<void>;
  /** Quit: every visit is sent at once without its files, and no visit starts after. */
  endAll: () => Promise<void>;
}

interface Visit<About> {
  seat: string;
  cwd: string;
  about: About;
  startedAt: number;
  lastEndedAt: number;
  running: number;
  toolCalls: number;
  canvasEdits: number;
  fileEdits: number;
  watch: FileWatch | undefined;
  idle?: ReturnType<typeof setTimeout>;
}

const logger = log('mcp');

const ONLOOK_FILE_EDITS: ReadonlySet<string> = new Set<OfferedToolName>(['write_project_file', 'edit_project_file', 'delete_project_file']);

export function editKindOf(tool: OfferedToolName): 'canvas' | 'file' | undefined {
  if (ONLOOK_FILE_EDITS.has(tool)) return 'file';
  if (tool === 'resize_frame') return 'canvas';
  const facts = (STUDIO_TOOLS as Record<string, { turnKind: string } | undefined>)[tool];
  return facts?.turnKind === 'canvas_edit' ? 'canvas' : undefined;
}

function visibleEdit(files: VisitFiles | undefined, canvasEdits: number): { had_visible_edit?: boolean } {
  if (canvasEdits > 0) return { had_visible_edit: true };
  return files === undefined ? {} : { had_visible_edit: files.files_changed > 0 };
}

const NOTHING_COUNTED: CallDone = () => undefined;

export function createVisits<About>(deps: VisitDeps<About>): Visits<About> {
  const visits = new Map<string, Visit<About>>();
  const keyOf = (seat: string, cwd: string): string => `${seat}\0${cwd}`;
  let quitting = false;

  const send = (visit: Visit<About>, endedBy: VisitEndedBy, files: VisitFiles | undefined): void => {
    try {
      deps.send({
        seat: visit.seat,
        cwd: visit.cwd,
        about: visit.about,
        duration_ms: Math.max(0, visit.lastEndedAt - visit.startedAt),
        tool_calls: visit.toolCalls,
        canvas_edits: visit.canvasEdits,
        onlook_file_edits: visit.fileEdits,
        ...(files === undefined ? {} : { files }),
        ...visibleEdit(files, visit.canvasEdits),
        ended_by: endedBy,
      });
    } catch (error) {
      logger.warn('mcp visit not sent', { error: error instanceof Error ? error.message : 'unknown' });
    }
  };

  const detach = (key: string, visit: Visit<About>): boolean => {
    if (visits.get(key) !== visit) return false;
    visits.delete(key);
    if (visit.idle !== undefined) clearTimeout(visit.idle);
    return true;
  };

  const end = async (key: string, visit: Visit<About>, endedBy: 'idle' | 'session_end'): Promise<void> => {
    if (!detach(key, visit)) return;
    const files = await (visit.watch?.end().catch(() => undefined) ?? Promise.resolve(undefined));
    send(visit, endedBy, files);
  };

  return {
    began(seat, cwd, about) {
      if (quitting) return NOTHING_COUNTED;
      const key = keyOf(seat, cwd);
      let visit = visits.get(key);
      if (visit === undefined) {
        const startedAt = Date.now();
        visit = { seat, cwd, about, startedAt, lastEndedAt: startedAt, running: 0, toolCalls: 0, canvasEdits: 0, fileEdits: 0, watch: deps.watch(cwd) };
        visits.set(key, visit);
      }
      const held = visit;
      held.running += 1;
      if (held.idle !== undefined) clearTimeout(held.idle);
      held.idle = undefined;
      return (tool, ok) => {
        held.running -= 1;
        held.toolCalls += 1;
        held.lastEndedAt = Date.now();
        const kind = ok ? editKindOf(tool) : undefined;
        if (kind === 'canvas') held.canvasEdits += 1;
        if (kind === 'file') held.fileEdits += 1;
        if (held.running === 0 && !quitting) held.idle = setTimeout(() => void end(key, held, 'idle'), VISIT_IDLE_MS);
      };
    },
    async endSession(seat) {
      await Promise.all([...visits].filter(([, visit]) => visit.seat === seat).map(([key, visit]) => end(key, visit, 'session_end')));
    },
    endAll() {
      quitting = true;
      for (const [key, visit] of [...visits]) {
        if (!detach(key, visit)) continue;
        send(visit, 'quit', undefined);
        void visit.watch?.close().catch(() => undefined);
      }
      return Promise.resolve();
    },
  };
}
