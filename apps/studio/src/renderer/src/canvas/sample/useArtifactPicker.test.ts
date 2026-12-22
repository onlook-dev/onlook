import { afterEach, expect, it } from 'bun:test';
import { MAX_ELEMENT_SELECTIONS, type ArtifactPickResult, type StudioBridge } from '@studio/events';
import { resetSettingsPrimeForTests, useSettingsStore } from '../../settings/store.js';
import { useCanvasStore, resetCanvasStoreForTests } from '../store.js';
import { isPickerLive } from '../frame/geometry.js';
import { applyArtifactPick } from './useArtifactPicker.js';

afterEach(() => {
  resetCanvasStoreForTests();
  resetSettingsPrimeForTests();
  Reflect.deleteProperty(globalThis, 'window');
});
const selected: ArtifactPickResult = { outcome: 'selected', evidence: { kind: 'element', id: 'artifact:2:heading', tag: 'h1', domPath: 'html:nth-of-type(1)>body:nth-of-type(1)>h1:nth-of-type(1)', classes: [], textContent: 'Sketch', outerHtmlSnippet: '<h1>', frameUrl: 'studio-artifact://aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa/pages/index.html' }, rect: {x: 12, y: 30, width: 80, height: 24} };

it('picks in an artifact whatever the canvas selection holds, and only with the select tool in design', () => {
  expect(isPickerLive(useCanvasStore.getState())).toBe(true);
  useCanvasStore.setState({selectedNodeIds: ['other']});
  expect(isPickerLive(useCanvasStore.getState())).toBe(true);
  useCanvasStore.setState({selectedNodeIds: ['node']});
  expect(isPickerLive(useCanvasStore.getState())).toBe(true);
  applyArtifactPick(selected, 'node', false);
  expect(isPickerLive(useCanvasStore.getState())).toBe(true);
  useCanvasStore.setState({mode: 'interact'});
  expect(isPickerLive(useCanvasStore.getState())).toBe(false);
  useCanvasStore.setState({mode: 'design', tool: 'pan'});
  expect(isPickerLive(useCanvasStore.getState())).toBe(false);
  useCanvasStore.setState({tool: 'select', isExportMode: true});
  expect(isPickerLive(useCanvasStore.getState())).toBe(false);
});

it('the first click on an unselected artifact picks the element under it instead of the node', () => {
  expect(useCanvasStore.getState().selectedNodeIds).toEqual([]);
  expect(isPickerLive(useCanvasStore.getState())).toBe(true);
  applyArtifactPick(selected, 'node', false);
  expect(useCanvasStore.getState().elementSelections).toMatchObject([{frameNodeId: 'node', evidence: selected.evidence}]);
  expect(useCanvasStore.getState().selectedNodeIds).toEqual([]);
});

it('a pick in one artifact lets the selection on another go, after the add', () => {
  useCanvasStore.setState({ selectedNodeIds: ['other'] });
  applyArtifactPick(selected, 'node', false);
  expect(useCanvasStore.getState().elementSelections).toMatchObject([{ frameNodeId: 'node', evidence: selected.evidence }]);
  expect(useCanvasStore.getState().selectedNodeIds).toEqual([]);
});

it('a pick the gather cap refuses leaves the node selection standing', () => {
  for (let held = 0; held < MAX_ELEMENT_SELECTIONS; held += 1) {
    applyArtifactPick(
      { ...selected, evidence: { ...selected.evidence, id: `artifact:2:el-${String(held)}` } },
      'node',
      held > 0,
    );
  }
  expect(useCanvasStore.getState().elementSelections).toHaveLength(MAX_ELEMENT_SELECTIONS);
  useCanvasStore.setState({ selectedNodeIds: ['other'] });

  applyArtifactPick({ ...selected, evidence: { ...selected.evidence, id: 'artifact:2:el-over' } }, 'node', true);

  expect(useCanvasStore.getState().elementSelections).toHaveLength(MAX_ELEMENT_SELECTIONS);
  expect(useCanvasStore.getState().gatherRefusal).toBe('count-cap');
  expect(useCanvasStore.getState().selectedNodeIds).toEqual(['other']);
});

it('the first click on an unselected artifact selects the node where the guest picks nothing', () => {
  expect(isPickerLive(useCanvasStore.getState())).toBe(true);
  applyArtifactPick({outcome: 'none'}, 'node', false);
  expect(useCanvasStore.getState().selectedNodeIds).toEqual(['node']);
  expect(useCanvasStore.getState().elementSelections).toHaveLength(0);
});

it('selects artifact DOM through existing bounded evidence and outline state without source mapping', () => {
  applyArtifactPick(selected, 'node', false);
  expect(useCanvasStore.getState().elementSelections).toMatchObject([{frameNodeId: 'node', evidence: selected.evidence, stale: false}]);
  expect(useCanvasStore.getState().elementAnchorRects[selected.evidence.id]).toEqual(selected.rect);
  expect(useCanvasStore.getState().elementMappings).toEqual({});
});

it('whole-frame picks clear inner evidence while shift retains gathered elements', () => {
  applyArtifactPick(selected, 'node', false);
  applyArtifactPick({outcome: 'none'}, 'node', true);
  expect(useCanvasStore.getState().elementSelections).toHaveLength(1);
  applyArtifactPick({outcome: 'none'}, 'node', false);
  expect(useCanvasStore.getState().elementSelections).toHaveLength(0);
});

it('unavailable reads do not clear the designer’s current selection', () => {
  applyArtifactPick(selected, 'node', false);
  const before = useCanvasStore.getState().elementSelections;
  applyArtifactPick({outcome: 'unavailable'}, 'node', false);
  expect(useCanvasStore.getState().elementSelections).toBe(before);
});

it('shift-regathers fresh evidence after an in-place reload without discarding the other selections', () => {
  applyArtifactPick(selected, 'node', false);
  const other = { ...selected, evidence: { ...selected.evidence, id: 'other', textContent: 'Reference' } };
  applyArtifactPick(other, 'node', true);
  useCanvasStore.getState().setElementStale(selected.evidence.id, true);
  const updated = { ...selected, evidence: { ...selected.evidence, textContent: 'Updated sketch', classes: ['fresh'] } };
  applyArtifactPick(updated, 'node', true);
  expect(useCanvasStore.getState().elementSelections).toMatchObject([
    { evidence: updated.evidence, stale: false },
    { evidence: other.evidence, stale: false },
  ]);
});

it('the first element picked dismisses the tips pill for good, and a whole-frame pick does not', () => {
  const sources: unknown[] = [];
  const studio: Pick<StudioBridge, 'settingsDismissTipsPill' | 'telemetryEvent'> = {
    settingsDismissTipsPill: async () => ({ tipsPillDismissed: true }),
    telemetryEvent: (event) => { if (event.event === 'tips_pill_dismissed') sources.push(event.properties.source); },
  };
  Object.defineProperty(globalThis, 'window', { value: { studio }, configurable: true, writable: true });
  useSettingsStore.getState().apply({});
  applyArtifactPick({outcome: 'none'}, 'node', false);
  expect(useSettingsStore.getState().tipsPillDismissed).toBe(false);
  applyArtifactPick(selected, 'node', false);
  expect(useSettingsStore.getState().tipsPillDismissed).toBe(true);
  expect(sources).toEqual(['selection']);
});
