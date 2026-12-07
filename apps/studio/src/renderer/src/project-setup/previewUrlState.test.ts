import { describe, expect, it } from 'bun:test';
import { replacePreviewUrl, type ProjectSetupResult } from '@studio/events';
import { deferred } from '../testing/bridge.js';
import { setupSnapshot, twoServerSetup } from './fixtures.test-support.js';
import { createPreviewUrlController, previewUrlInitialState, previewUrlReducer, type PreviewUrlState } from './previewUrlState.js';

function pending(value = 'https://web.localhost/designs?theme=dark'): PreviewUrlState {
  const initial = previewUrlInitialState(twoServerSetup().saved!, 'web');
  return previewUrlReducer(previewUrlReducer(initial, { type: 'edited', value }), { type: 'submitted' });
}

function success(state: PreviewUrlState): ProjectSetupResult {
  if (state.phase !== 'saving') throw new Error('Expected a pending save');
  const preview = state.request.preview;
  return { ok: true, snapshot: { ...setupSnapshot(), saved: {
    revision: 'saved-preview', definition: replacePreviewUrl(state.saved.definition, state.serverId, preview.kind === 'port' ? null : preview.url),
  } } };
}

describe('Preview URL save ownership', () => {
  it('adopts a changed setup without a conflict when the field has no unsaved edit', () => {
    const initial = previewUrlInitialState(twoServerSetup().saved!, 'web');
    const saved = structuredClone(initial.saved);
    saved.revision = 'another-server-saved';
    saved.definition.servers[1]!.previewUrl = 'https://api.localhost/';
    const observed = previewUrlReducer(initial, { type: 'observed', saved });
    expect(observed).toMatchObject({ phase: 'editing', error: null, value: initial.value, saved });
    saved.definition.servers[0]!.previewUrl = 'https://web.localhost/updated';
    saved.revision = 'this-server-updated';
    expect(previewUrlReducer(initial, { type: 'observed', saved }))
      .toMatchObject({ phase: 'editing', error: null, value: 'https://web.localhost/updated', saved });
  });

  it('keeps an unsaved edit and marks a competing revision for review', () => {
    const initial = previewUrlInitialState(twoServerSetup().saved!, 'web');
    const edited = previewUrlReducer(initial, { type: 'edited', value: 'https://web.localhost/draft' });
    const saved = { ...initial.saved, revision: 'another-server-saved' };
    expect(previewUrlReducer(edited, { type: 'observed', saved }))
      .toMatchObject({ phase: 'editing', error: 'changed', value: edited.value, saved });
  });

  it('captures the revision and normalized URL, changing only the selected server', () => {
    const state = pending('  HTTPS://WEB.localhost/designs?theme=dark  ');
    expect(state.phase).toBe('saving');
    if (state.phase !== 'saving') throw new Error('Expected a pending save');
    expect(state.request).toEqual({ serverId: 'web', expectedRevision: 'saved-1', preview: { kind: 'manual', url: 'https://web.localhost/designs?theme=dark' } });
    expect(success(state).snapshot.saved!.definition.servers[1]).toEqual(twoServerSetup().saved!.definition.servers[1]);
    expect(success(state).snapshot.saved!.definition.install).toEqual(state.saved.definition.install);
    expect(previewUrlReducer(state, { type: 'submitted' })).toBe(state);
    expect(previewUrlReducer(state, { type: 'resolved', owner: state.owner, result: success(state) }).phase).toBe('saved');
  });

  it('clears the manual override with an empty request, not a synthesized detected value', () => {
    const saved = setupSnapshot().saved!;
    saved.definition.servers[0]!.previewUrl = 'https://web.localhost/';
    const initial = previewUrlInitialState(saved, 'web');
    const state = previewUrlReducer(previewUrlReducer(initial, { type: 'edited', value: '  ' }), { type: 'submitted' });
    if (state.phase !== 'saving') throw new Error('Expected a pending clear');
    expect(state.request.preview).toEqual({ kind: 'port' });
    expect(success(state).snapshot.saved!.definition.servers[0]).not.toHaveProperty('previewUrl');
    const result = previewUrlReducer(state, { type: 'resolved', owner: state.owner, result: success(state) });
    expect(result.phase).toBe('saved');
    expect(result.value).toBe('');
  });

  it.each(['web.localhost', '3000', 'ftp://web.localhost', 'https://name:secret@web.localhost', 'https://'])('validates %s without starting a request', (value) => {
    expect(pending(value)).toMatchObject({ phase: 'editing', error: 'invalid', value });
  });

  it('keeps ownership across its own broadcast before the acknowledgement', () => {
    const state = pending();
    const result = success(state);
    const broadcast = previewUrlReducer(state, { type: 'observed', saved: result.snapshot.saved! });
    expect(broadcast.phase).toBe('saving');
    expect(broadcast.owner).toBe(state.owner);
    const acknowledged = previewUrlReducer(broadcast, { type: 'resolved', owner: state.owner, result });
    expect(acknowledged.phase).toBe('saved');
    expect(previewUrlReducer(acknowledged, { type: 'observed', saved: result.snapshot.saved! })).toBe(acknowledged);
  });

  it('retains a failed acknowledgement after an unchanged broadcast', () => {
    const state = pending();
    const failed = previewUrlReducer(state, { type: 'resolved', owner: state.owner, result: {
      ok: false, snapshot: { ...setupSnapshot(), saved: state.saved }, reason: 'Save refused',
    } });
    expect(failed).toMatchObject({ phase: 'failed', reason: 'Save refused' });
    expect(previewUrlReducer(failed, { type: 'observed', saved: state.saved })).toBe(failed);
  });

  it('retains a competing revision before the acknowledgement without overwriting it', () => {
    const state = pending();
    const result = success(state);
    const competing = structuredClone(result.snapshot.saved!);
    competing.revision = 'competing';
    competing.definition.servers[1]!.start = 'bun run api';
    const observed = previewUrlReducer(state, { type: 'observed', saved: competing });
    expect(observed).toMatchObject({ phase: 'saving', owner: state.owner, saved: competing });
    const changed = previewUrlReducer(observed, { type: 'resolved', owner: state.owner, result });
    expect(changed).toMatchObject({ phase: 'editing', error: 'changed', value: state.value, saved: competing });
    expect(changed.owner).toBeGreaterThan(state.owner);
    const retried = previewUrlReducer(changed, { type: 'submitted' });
    expect(retried).toMatchObject({ phase: 'saving', request: { expectedRevision: 'competing' } });
  });

  it('retains a competing revision after its own broadcast but before its acknowledgement', () => {
    const state = pending();
    const result = success(state);
    const own = previewUrlReducer(state, { type: 'observed', saved: result.snapshot.saved! });
    const competing = { ...result.snapshot.saved!, revision: 'competing-after-own' };
    const latest = previewUrlReducer(own, { type: 'observed', saved: competing });
    const changed = previewUrlReducer(latest, { type: 'resolved', owner: state.owner, result });
    expect(changed).toMatchObject({ phase: 'editing', error: 'changed', saved: competing, value: state.value });
    expect(changed.owner).toBeGreaterThan(state.owner);
  });

  it('does not overwrite a newer observed setup with a failed acknowledgement', () => {
    const state = pending();
    const competing = { ...state.saved, revision: 'competing' };
    const observed = previewUrlReducer(state, { type: 'observed', saved: competing });
    const failed = previewUrlReducer(observed, { type: 'resolved', owner: state.owner, result: {
      ok: false, snapshot: { ...setupSnapshot(), saved: state.saved }, reason: 'Revision changed',
    } });
    expect(failed).toMatchObject({ phase: 'failed', saved: competing, value: state.value });
  });

  it.each(['edited', 'canceled'] as const)('ignores successful and rejected replies after %s', (type) => {
    const state = pending();
    const superseded = previewUrlReducer(state, type === 'edited' ? { type, value: 'https://other.localhost/' } : { type });
    expect(previewUrlReducer(superseded, { type: 'resolved', owner: state.owner, result: success(state) })).toBe(superseded);
    expect(previewUrlReducer(superseded, { type: 'rejected', owner: state.owner })).toBe(superseded);
  });

  it('never lets an older reply finish a newer save', () => {
    const older = pending();
    const newer = previewUrlReducer(previewUrlReducer(older, { type: 'edited', value: 'https://next.localhost/' }), { type: 'submitted' });
    expect(previewUrlReducer(newer, { type: 'resolved', owner: older.owner, result: success(older) })).toBe(newer);
    expect(previewUrlReducer(newer, { type: 'rejected', owner: older.owner })).toBe(newer);
  });

  it('the controller blocks double submit, catches bridge refusal, and permits retry', async () => {
    const controller = createPreviewUrlController(previewUrlInitialState(setupSnapshot().saved!, 'web'));
    const answer = deferred<ProjectSetupResult>();
    let calls = 0;
    const save = () => { calls += 1; return answer.promise; };
    const request = controller.submit(save);
    await controller.submit(save);
    expect(calls).toBe(1);
    answer.refuse(new Error('Bridge refused'));
    await request;
    expect(controller.getSnapshot()).toMatchObject({ phase: 'failed', reason: null });
    await controller.submit(async () => success(controller.getSnapshot()));
    expect(controller.getSnapshot().phase).toBe('saved');
  });
});
