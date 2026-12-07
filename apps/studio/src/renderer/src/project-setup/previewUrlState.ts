import { normalizePreviewUrl, type IpcRequest, type ProjectSetupDefinition, type ProjectSetupResult, type VersionedProjectSetup } from '@studio/events';

export type PreviewUrlRequest = IpcRequest<'projectSetup:preview-url'>;

export type SavePreviewUrl = (request: PreviewUrlRequest) => Promise<ProjectSetupResult>;

interface PreviewUrlBase {
  owner: number;
  serverId: string;
  saved: VersionedProjectSetup;
  value: string;
}

export type PreviewUrlState = PreviewUrlBase & (
  | { phase: 'editing'; error: 'invalid' | 'changed' | null }
  | { phase: 'saving'; request: PreviewUrlRequest; expected: ProjectSetupDefinition }
  | { phase: 'saved' }
  | { phase: 'failed'; reason: string | null }
);

export type PreviewUrlEvent =
  | { type: 'edited'; value: string }
  | { type: 'submitted' }
  | { type: 'observed'; saved: VersionedProjectSetup }
  | { type: 'resolved'; owner: number; result: ProjectSetupResult }
  | { type: 'rejected'; owner: number }
  | { type: 'canceled' };

function savedValue(saved: VersionedProjectSetup, serverId: string): string {
  return saved.definition.servers.find((server) => server.id === serverId)?.previewUrl ?? '';
}

function definitionKey(definition: ProjectSetupDefinition): string {
  return JSON.stringify([
    definition.prepare, definition.install.script, definition.install.inputs, definition.install.outputs,
    definition.servers.map((server) => [server.id, server.cwd, server.start, server.port, server.previewUrl ?? null]),
  ]);
}

export function previewUrlInitialState(saved: VersionedProjectSetup, serverId: string): PreviewUrlState {
  return { phase: 'editing', error: null, owner: 0, serverId, saved, value: savedValue(saved, serverId) };
}

function base(state: PreviewUrlState): PreviewUrlBase {
  return { owner: state.owner, serverId: state.serverId, saved: state.saved, value: state.value };
}

export function previewUrlReducer(state: PreviewUrlState, event: PreviewUrlEvent): PreviewUrlState {
  switch (event.type) {
    case 'edited':
      return { ...base(state), phase: 'editing', error: null, owner: state.owner + 1, value: event.value };
    case 'canceled':
      return { ...base(state), phase: 'editing', error: null, owner: state.owner + 1 };
    case 'submitted': {
      if (state.phase === 'saving') return state;
      const previewUrl = state.value.trim() === '' ? '' : normalizePreviewUrl(state.value);
      if (previewUrl === null) return { ...base(state), phase: 'editing', error: 'invalid' };
      const expected = {
        ...state.saved.definition,
        servers: state.saved.definition.servers.map((server) => {
          if (server.id !== state.serverId) return server;
          const { previewUrl: _previous, ...rest } = server;
          return { ...rest, ...(previewUrl === '' ? {} : { previewUrl }) };
        }),
      };
      return {
        ...base(state), phase: 'saving', owner: state.owner + 1, expected,
        request: { serverId: state.serverId, expectedRevision: state.saved.revision, previewUrl },
      };
    }
    case 'observed': {
      if (event.saved.revision === state.saved.revision) return state;
      if (state.phase === 'saving' && definitionKey(event.saved.definition) === definitionKey(state.expected)) {
        return { ...state, saved: event.saved };
      }
      const untouched = state.phase !== 'saving' && state.value === savedValue(state.saved, state.serverId);
      return {
        ...base(state), phase: 'editing', error: untouched ? null : 'changed', owner: state.owner + 1, saved: event.saved,
        value: untouched ? savedValue(event.saved, state.serverId) : state.value,
      };
    }
    case 'resolved': {
      if (state.phase !== 'saving' || event.owner !== state.owner) return state;
      const saved = event.result.snapshot.saved ?? state.saved;
      if (!event.result.ok) return { ...base(state), phase: 'failed', saved, reason: event.result.reason };
      if (definitionKey(saved.definition) !== definitionKey(state.expected)) {
        return { ...base(state), phase: 'editing', error: 'changed', owner: state.owner + 1, saved };
      }
      return { ...base(state), phase: 'saved', saved, value: savedValue(saved, state.serverId) };
    }
    case 'rejected':
      if (state.phase !== 'saving' || event.owner !== state.owner) return state;
      return { ...base(state), phase: 'failed', reason: null };
  }
}

export function createPreviewUrlController(initial: PreviewUrlState) {
  let state = initial;
  const getSnapshot = (): PreviewUrlState => state;
  const listeners = new Set<() => void>();
  const dispatch = (event: PreviewUrlEvent): void => {
    const next = previewUrlReducer(state, event);
    if (next === state) return;
    state = next;
    for (const listener of listeners) listener();
  };
  return {
    getSnapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    dispatch,
    async submit(save: SavePreviewUrl): Promise<void> {
      if (state.phase === 'saving') return;
      dispatch({ type: 'submitted' });
      const pending = getSnapshot();
      if (pending.phase !== 'saving') return;
      try {
        const result = await save(pending.request);
        dispatch({ type: 'resolved', owner: pending.owner, result });
      } catch {
        dispatch({ type: 'rejected', owner: pending.owner });
      }
    },
  };
}
