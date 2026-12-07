import type { StudioEvent, ToolFileChange, ToolStatus, TouchedFileView } from './events.js';

interface FileCall {
  order: number;
  status: ToolStatus;
  changes: Map<string, ToolFileChange>;
}

export function isTerminalToolStatus(status: ToolStatus): boolean {
  return status === 'completed' || status === 'canceled' || status === 'failed' || status === 'denied';
}

export function touchedFilesOf(events: readonly StudioEvent[]): TouchedFileView[] {
  return createTouchedFilesProjection().append(events);
}

function summarizeFile(path: string, owners: Set<FileCall>): TouchedFileView {
  const ordered = [...owners].sort((first, second) => first.order - second.order);
  const editing = ordered.some((call) => !isTerminalToolStatus(call.status));
  let status: TouchedFileView['status'] = 'stopped';
  let successful: TouchedFileView['status'] | undefined;
  let additions = 0;
  let deletions = 0;
  let hasCounts = false;
  let unknownCounts = false;
  for (const call of ordered) {
    if (call.status === 'completed') {
      const change = call.changes.get(path);
      const operation = change?.operation;
      if (change?.additions !== undefined && change.deletions !== undefined) {
        additions += change.additions;
        deletions += change.deletions;
        hasCounts = true;
      } else unknownCounts = true;
      if (operation === 'create') successful = 'created';
      else if (operation === 'delete') successful = 'deleted';
      else if (successful !== 'created') successful = 'edited';
      status = successful;
    } else {
      status = call.status === 'failed' ? 'failed' : call.status === 'denied' ? 'denied' : 'stopped';
    }
  }
  return { path, status: editing ? 'editing' : status, ...(successful === undefined ? {} : { hasSuccessfulChange: true }), ...(hasCounts && !unknownCounts ? { additions, deletions } : {}) };
}

export function createTouchedFilesProjection(): { append: (events: readonly StudioEvent[]) => TouchedFileView[] } {
  const calls = new Map<string, FileCall>();
  const files = new Map<string, Set<FileCall>>();
  const views = new Map<string, TouchedFileView>();
  let phase: 'idle' | 'live' | 'observed' = 'idle';
  let turnId: string | undefined;
  let snapshot: TouchedFileView[] = [];

  return { append(events) {
    const dirty = new Set<string>();
    let reset = false;
    const updateStatus = (call: FileCall, status: ToolStatus): void => {
      if (isTerminalToolStatus(call.status) || call.status === status) return;
      call.status = status;
      for (const path of call.changes.keys()) dirty.add(path);
    };
    for (const event of events) {
      if (event.type === 'turn.started') {
        reset ||= views.size > 0;
        calls.clear();
        files.clear();
        views.clear();
        dirty.clear();
        turnId = event.turnId;
        phase = 'live';
      } else if (event.type === 'turn.files' && event.turnId === turnId) {
        phase = 'observed';
        reset = true;
        calls.clear();
        views.clear();
        files.clear();
        dirty.clear();
        if (event.observation.phase === 'ready') {
          for (const change of event.observation.files) {
            const observed: FileCall = { order: files.size, status: 'completed', changes: new Map([[change.path, change]]) };
            files.set(change.path, new Set([observed]));
            dirty.add(change.path);
          }
        }
      } else if (phase === 'live' && ((event.type === 'turn.ended' && event.turnId === turnId) || event.type === 'session.ended')) {
        for (const call of calls.values()) updateStatus(call, 'canceled');
        if (event.type === 'turn.ended') {
          for (const change of event.fileChanges ?? []) {
            const observed: FileCall = { order: calls.size, status: 'completed', changes: new Map([[change.path, change]]) };
            files.set(change.path, new Set([observed]));
            dirty.add(change.path);
          }
        }
        phase = 'idle';
      } else if (phase === 'live' && (event.type === 'tool.start' || event.type === 'tool.update')) {
        let call = calls.get(event.toolCallId);
        const frozen = call !== undefined && isTerminalToolStatus(call.status);
        if (call === undefined) {
          if (event.type !== 'tool.start') continue;
          call = { order: calls.size, status: event.status, changes: new Map() };
          calls.set(event.toolCallId, call);
        } else if (event.status !== undefined) updateStatus(call, event.status);
        for (const change of event.fileChanges ?? []) {
          if (frozen && call.changes.has(change.path)) continue;
          if (call.changes.get(change.path) === change) continue;
          call.changes.set(change.path, change);
          const owners = files.get(change.path) ?? new Set<FileCall>();
          owners.add(call);
          files.set(change.path, owners);
          dirty.add(change.path);
        }
      } else if (phase === 'live' && event.type === 'tool.end') {
        const call = calls.get(event.toolCallId);
        if (call !== undefined) updateStatus(call, event.status);
      }
    }
    if (!reset && dirty.size === 0) return snapshot;
    for (const path of dirty) views.set(path, summarizeFile(path, files.get(path)!));
    snapshot = [...views.values()];
    return snapshot;
  } };
}
