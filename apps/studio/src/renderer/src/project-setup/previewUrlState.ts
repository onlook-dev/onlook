import { normalizePreviewUrl, type IpcRequest, type ProjectSetupResult, type ProjectSetupSnapshot, type VersionedProjectSetup } from '@studio/events';
import { createStore } from 'zustand/vanilla';

export type PreviewUrlRequest = IpcRequest<'projectSetup:preview-url'>;

export type SavePreviewUrl = (request: PreviewUrlRequest) => Promise<ProjectSetupResult>;

export type SetupPreview = NonNullable<ProjectSetupSnapshot['previews']>[string];
type Refusal = { kind: 'invalid' | 'changed' | 'unavailable' } | { kind: 'save'; reason: string };

interface PreviewUrlBase {
  owner: number;
  serverId: string;
  saved: VersionedProjectSetup;
  preview: SetupPreview;
}

export type PreviewUrlState = PreviewUrlBase & (
  | { phase: 'resting' }
  | { phase: 'editing'; value: string }
  | { phase: 'saving'; value: string; request: PreviewUrlRequest }
  | { phase: 'refused'; value: string; refusal: Refusal }
);

export type PreviewUrlEvent =
  | { type: 'opened' }
  | { type: 'edited'; value: string }
  | { type: 'submitted' }
  | { type: 'observed'; saved: VersionedProjectSetup; preview?: SetupPreview | undefined }
  | { type: 'resolved'; owner: number; result: ProjectSetupResult }
  | { type: 'rejected'; owner: number }
  | { type: 'canceled' };

function savedValue(saved: VersionedProjectSetup, serverId: string): string {
  return saved.definition.servers.find((server) => server.id === serverId)?.previewUrl ?? '';
}

function setupPreview(saved: VersionedProjectSetup, serverId: string, preview: SetupPreview | undefined): SetupPreview | undefined {
  if (preview !== undefined) return preview;
  const server = saved.definition.servers.find((server) => server.id === serverId);
  if (server === undefined) return undefined;
  return server.previewUrl === undefined ? { kind: 'port', port: server.port } : { kind: 'manual', port: server.port, url: server.previewUrl };
}

export function previewUrlInitialState(saved: VersionedProjectSetup, serverId: string, preview?: SetupPreview): PreviewUrlState {
  const resolved = setupPreview(saved, serverId, preview);
  if (resolved === undefined) throw new Error('Preview URL editor requires a saved server');
  return { phase: 'resting', owner: 0, serverId, saved, preview: resolved };
}

function base(state: PreviewUrlState): PreviewUrlBase {
  return { owner: state.owner, serverId: state.serverId, saved: state.saved, preview: state.preview };
}

export function previewUrlReducer(state: PreviewUrlState, event: PreviewUrlEvent): PreviewUrlState {
  switch (event.type) {
    case 'opened':
      return state.phase === 'resting' ? { ...state, phase: 'editing', value: savedValue(state.saved, state.serverId) } : state;
    case 'edited':
      return state.phase === 'editing' || state.phase === 'refused'
        ? { ...base(state), phase: 'editing', value: event.value } : state;
    case 'canceled':
      return state.phase === 'resting' ? state : { ...base(state), phase: 'resting' };
    case 'submitted': {
      if (state.phase !== 'editing' && state.phase !== 'refused') return state;
      const clear = state.value.trim() === '';
      const previewUrl = clear ? null : normalizePreviewUrl(state.value);
      if (!clear && previewUrl === null) return { ...base(state), phase: 'refused', refusal: { kind: 'invalid' }, value: state.value };
      return {
        ...base(state), phase: 'saving', owner: state.owner + 1, value: state.value,
        request: { serverId: state.serverId, expectedRevision: state.saved.revision, preview: previewUrl === null ? { kind: 'port' } : { kind: 'manual', url: previewUrl } },
      };
    }
    case 'observed': {
      const preview = setupPreview(event.saved, state.serverId, event.preview);
      if (preview === undefined) return state;
      if (event.saved.revision === state.saved.revision || state.phase === 'saving' || state.phase === 'resting') return { ...state, saved: event.saved, preview };
      const untouched = state.value === savedValue(state.saved, state.serverId);
      const updated = { ...base(state), saved: event.saved, preview };
      return untouched
        ? { ...updated, phase: 'editing', value: savedValue(event.saved, state.serverId) }
        : { ...updated, phase: 'refused', refusal: { kind: 'changed' }, value: state.value };
    }
    case 'resolved': {
      if (state.phase !== 'saving' || event.owner !== state.owner) return state;
      const acknowledged = event.result.snapshot.saved;
      const newer = state.saved.revision !== state.request.expectedRevision;
      const preview = acknowledged === null ? undefined : setupPreview(acknowledged, state.serverId, event.result.snapshot.previews?.[state.serverId]);
      if (!event.result.ok) {
        const latest = !newer && acknowledged !== null && preview !== undefined ? { saved: acknowledged, preview } : {};
        return { ...base(state), ...latest, phase: 'refused', value: state.value, refusal: { kind: 'save', reason: event.result.reason } };
      }
      if (acknowledged === null || preview === undefined || (newer && state.saved.revision !== acknowledged.revision)) {
        return { ...base(state), phase: 'refused', refusal: { kind: 'changed' }, value: state.value };
      }
      return { ...base(state), phase: 'resting', saved: acknowledged, preview };
    }
    case 'rejected':
      if (state.phase !== 'saving' || event.owner !== state.owner) return state;
      return { ...base(state), phase: 'refused', refusal: { kind: 'unavailable' }, value: state.value };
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
