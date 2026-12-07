import { normalizePreviewUrl, type IpcRequest, type ProjectSetupResult, type VersionedProjectSetup } from '@studio/events';
import { createStore } from 'zustand/vanilla';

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
  | { phase: 'saving'; request: PreviewUrlRequest }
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
      const clear = state.value.trim() === '';
      const previewUrl = clear ? null : normalizePreviewUrl(state.value);
      if (!clear && previewUrl === null) return { ...base(state), phase: 'editing', error: 'invalid' };
      return {
        ...base(state), phase: 'saving', owner: state.owner + 1,
        request: { serverId: state.serverId, expectedRevision: state.saved.revision, preview: previewUrl === null ? { kind: 'port' } : { kind: 'manual', url: previewUrl } },
      };
    }
    case 'observed': {
      if (event.saved.revision === state.saved.revision) return state;
      if (state.phase === 'saving') {
        return { ...state, saved: event.saved };
      }
      const untouched = state.value === savedValue(state.saved, state.serverId);
      return {
        ...base(state), phase: 'editing', error: untouched ? null : 'changed', owner: state.owner + 1, saved: event.saved,
        value: untouched ? savedValue(event.saved, state.serverId) : state.value,
      };
    }
    case 'resolved': {
      if (state.phase !== 'saving' || event.owner !== state.owner) return state;
      const acknowledged = event.result.snapshot.saved;
      const saved = state.saved.revision === state.request.expectedRevision ? acknowledged ?? state.saved : state.saved;
      if (!event.result.ok) return { ...base(state), phase: 'failed', saved, reason: event.result.reason };
      if (acknowledged === null || (state.saved.revision !== state.request.expectedRevision && state.saved.revision !== acknowledged.revision)) {
        return { ...base(state), phase: 'editing', error: 'changed', owner: state.owner + 1 };
      }
      return { ...base(state), phase: 'saved', saved: acknowledged, value: savedValue(acknowledged, state.serverId) };
    }
    case 'rejected':
      if (state.phase !== 'saving' || event.owner !== state.owner) return state;
      return { ...base(state), phase: 'failed', reason: null };
  }
}

export function createPreviewUrlController(initial: PreviewUrlState) {
  const store = createStore<PreviewUrlState>()(() => initial);
  const getSnapshot = store.getState;
  const dispatch = (event: PreviewUrlEvent): void => {
    store.setState((state) => previewUrlReducer(state, event), true);
  };
  return {
    getSnapshot,
    subscribe(listener: () => void) {
      return store.subscribe(listener);
    },
    dispatch,
    async submit(save: SavePreviewUrl): Promise<void> {
      if (getSnapshot().phase === 'saving') return;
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
