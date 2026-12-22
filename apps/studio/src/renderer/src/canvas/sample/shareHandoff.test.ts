import '../../testing/dom.js';
import { afterEach, expect, it } from 'bun:test';
import type { ShareSnapshot } from '@studio/events';
import { installBridge } from '../../testing/bridge.js';
import { useCanvasStore } from '../store.js';
import { createShareMemory } from './shareMemory.js';
import { useExportPanel } from './exportPanelState.js';
import {
  SHARE_HANDOFF_FOR_MS,
  forgetShareHandoff,
  openShareRemedy,
  rememberShareHandoff,
  shareHandoffMemory,
  shareRemedySnapshot,
  forgetShareHandoffFor,
  peekShareHandoff,
} from './shareHandoff.js';

const LIVE: ShareSnapshot = { phase: 'shared', url: 'https://example.test/s/one', publishedRevision: 'r1' };
const REVIEW: ShareSnapshot = { phase: 'needs-review', findings: ['machine-path'] };
const TARGET = { docId: 'doc', nodeId: 'node' };

afterEach(() => {
  forgetShareHandoff();
});

it('hands its snapshot to the node and document it was left for, as often as that panel reads it', () => {
  rememberShareHandoff(TARGET, REVIEW);
  expect(peekShareHandoff(TARGET)).toEqual(REVIEW);
  expect(peekShareHandoff(TARGET)).toEqual(REVIEW);
  forgetShareHandoffFor(TARGET);
  expect(peekShareHandoff(TARGET)).toBeUndefined();
});

it('keeps a seed a different node drops', () => {
  rememberShareHandoff(TARGET, REVIEW);
  forgetShareHandoffFor({ docId: 'doc', nodeId: 'other' });
  expect(peekShareHandoff(TARGET)).toEqual(REVIEW);
});

it('hands nothing to another node, another document, or a reader that came too late', () => {
  rememberShareHandoff(TARGET, REVIEW);
  expect(peekShareHandoff({ docId: 'doc', nodeId: 'other' })).toBeUndefined();
  rememberShareHandoff(TARGET, REVIEW);
  expect(peekShareHandoff({ docId: 'other', nodeId: 'node' })).toBeUndefined();
  rememberShareHandoff(TARGET, REVIEW, 0);
  expect(peekShareHandoff(TARGET, SHARE_HANDOFF_FOR_MS + 1)).toBeUndefined();
});

it('reads the seed first and the confirmed memory after', () => {
  const memory = shareHandoffMemory(createShareMemory());
  const key = { ...TARGET, session: 'signed-in:1' };
  memory.confirm(key, LIVE);
  rememberShareHandoff(TARGET, REVIEW);
  expect(memory.peek(key)).toEqual(REVIEW);
  forgetShareHandoffFor(TARGET);
  expect(memory.peek(key)).toEqual(LIVE);
});

it('names the snapshot each answer hands over, and none for an empty review', () => {
  expect(shareRemedySnapshot({ outcome: 'needs-review', findings: ['local-address'] })).toEqual({ phase: 'needs-review', findings: ['local-address'] });
  expect(shareRemedySnapshot({ outcome: 'needs-review', findings: [] })).toBeUndefined();
  expect(shareRemedySnapshot({ outcome: 'failed', issue: 'capture' })).toEqual({ phase: 'failed', issue: 'capture' });
  expect(shareRemedySnapshot({ outcome: 'disabled' })).toEqual({ phase: 'disabled', reason: 'disabled-by-onlook' });
  expect(shareRemedySnapshot({ outcome: 'signed-out' })).toBeUndefined();
  expect(shareRemedySnapshot({ outcome: 'copied', published: true })).toBeUndefined();
  expect(shareRemedySnapshot({ outcome: 'refused' })).toBeUndefined();
});

function panelOpening(run: () => void): { selected: readonly string[]; isOpen: boolean } {
  const previous = { canvas: useCanvasStore.getState(), panel: useExportPanel.getState(), bridge: window.studio };
  installBridge({ telemetryEvent: () => Promise.resolve() });
  useCanvasStore.setState({ selectedNodeIds: ['elsewhere'], mode: 'design', hiddenRails: { left: false, right: false }, inlineChat: null });
  useExportPanel.setState({ isOpen: false });
  try {
    run();
    return { selected: useCanvasStore.getState().selectedNodeIds, isOpen: useExportPanel.getState().isOpen };
  } finally {
    useCanvasStore.setState(previous.canvas, true);
    useExportPanel.setState(previous.panel, true);
    window.studio = previous.bridge;
  }
}

it('reselects the node and opens its panel carrying the review reason', () => {
  const opened = panelOpening(() => { openShareRemedy({ outcome: 'needs-review', findings: ['machine-path'] }, TARGET); });
  expect(opened).toEqual({ selected: ['node'], isOpen: true });
  expect(peekShareHandoff(TARGET)).toEqual(REVIEW);
});

it('opens the panel for a signed-out account with nothing seeded', () => {
  rememberShareHandoff(TARGET, LIVE);
  const opened = panelOpening(() => { openShareRemedy({ outcome: 'signed-out' }, TARGET); });
  expect(opened).toEqual({ selected: ['node'], isOpen: true });
  expect(peekShareHandoff(TARGET)).toBeUndefined();
});

it('leaves the selection and the panel alone when the link was copied or the gesture refused', () => {
  for (const answer of [{ outcome: 'copied', published: true }, { outcome: 'refused' }] as const) {
    expect(panelOpening(() => { openShareRemedy(answer, TARGET); })).toEqual({ selected: ['elsewhere'], isOpen: false });
  }
});

it('leaves a live seed alone when another node reads first', () => {
  rememberShareHandoff({ docId: 'doc', nodeId: 'wanted' }, { phase: 'disabled', reason: 'disabled-by-onlook' });
  expect(peekShareHandoff({ docId: 'doc', nodeId: 'other' })).toBeUndefined();
  expect(peekShareHandoff({ docId: 'doc', nodeId: 'wanted' })).toEqual({ phase: 'disabled', reason: 'disabled-by-onlook' });
});
