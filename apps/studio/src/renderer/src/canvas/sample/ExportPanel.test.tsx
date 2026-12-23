import { takeComplaints } from '../../testing/dom.js';
import { afterEach, expect, it } from 'bun:test';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ArtifactExportResult, CanvasDoc, CanvasImageExportRequest, CanvasNode, RendererTelemetryEvent } from '@studio/events';
import { deferred, installBridge } from '../../testing/bridge.js';
import { isControlDisabled } from '../../testing/disabled.js';
import { resetCanvasStoreForTests, useCanvasStore } from '../store.js';
import { ExportPanel, ExportPanelSurface } from './ExportPanel.js';
import { closeExportPanel, exportPanelEpoch, IMAGE_FORMATS, openExportPanel, useExportPanel } from './exportPanelState.js';

const target = { nodeId: 'browser', title: 'Quarterly update', artifact: undefined };
const disabledExport = /<button[^>]*data-testid="artifact-export-run"[^>]*disabled|<button[^>]*disabled[^>]*data-testid="artifact-export-run"/;

function render(overrides: Partial<React.ComponentProps<typeof ExportPanelSurface>> = {}) {
  return renderToStaticMarkup(<ExportPanelSurface targets={[target]} formats={['png']} allowed={IMAGE_FORMATS} isExporting={false} refusal={null} savedName={null} unexportable={null} onExport={() => {}} onClose={() => {}} {...overrides} />);
}

it('names the selected frame and offers the chosen image format', () => {
  const markup = render();
  expect(markup).toContain('Quarterly update');
  expect(markup).toContain('PNG 1x');
  expect(markup).toContain('data-testid="artifact-export-run"');
  expect(markup).not.toContain('role="alert"');
});

it('disables export when no frame or no format is selected', () => {
  for (const overrides of [{ targets: [] }, { formats: [] }]) {
    const markup = render(overrides);
    expect(markup).toMatch(disabledExport);
  }
  expect(render({ targets: [] })).toContain('data-testid="artifact-export-empty"');
});

it('shows export progress, accessible refusal and saved filename states', () => {
  expect(render({ isExporting: true })).toMatch(disabledExport);
  expect(render({ refusal: 'Frame unavailable' })).toContain('role="alert"');
  expect(render({ savedName: 'Quarterly update@2x.png' })).toContain('Saved Quarterly update@2x.png.');
});

const frame = (id: string, order: number): CanvasNode => ({ id, kind: 'browser', pageId: 'page', name: id, x: order * 400, y: 0, width: 320, height: 240, order, content: { homeUrl: 'http://localhost:3000/' } });
const note: CanvasNode = { id: 'note', kind: 'text', pageId: 'page', name: 'Note', x: 0, y: 400, width: 480, height: 40, order: 2, content: { text: 'A note', size: 'medium' } };
const doc: CanvasDoc = {
  schemaVersion: 2, docId: 'export-panel', revision: 1,
  pages: { page: { id: 'page', name: 'Page', order: 0 } },
  nodes: { 'frame-a': frame('frame-a', 0), 'frame-b': frame('frame-b', 1), note },
};

let root: Root | undefined;
let container: HTMLDivElement | undefined;
const originalBridge = window.studio;

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  container?.remove();
  container = undefined;
  window.studio = originalBridge;
  closeExportPanel();
  resetCanvasStoreForTests();
  expect(takeComplaints()).toEqual([]);
});

interface Mounted {
  panel: () => Element | null;
  exports: CanvasImageExportRequest[];
  telemetry: RendererTelemetryEvent[];
}

async function mount(selected: readonly string[], exportImage: (request: CanvasImageExportRequest) => Promise<ArtifactExportResult> = async () => ({ outcome: 'cancelled' })): Promise<Mounted> {
  const exports: CanvasImageExportRequest[] = [];
  const telemetry: RendererTelemetryEvent[] = [];
  installBridge({
    telemetryEvent: (event) => { telemetry.push(event); },
    canvasExportImage: async (request) => {
      exports.push(request);
      return exportImage(request);
    },
    onOnlookState: () => () => {},
    onlookState: async () => ({ revision: 1, session: 'local', connection: 'idle', me: null, profile: null }),
  });
  useCanvasStore.setState({ doc, currentPageId: 'page', selectedNodeIds: [], elementSelections: [], nodes: [], mode: 'design' });
  selected.forEach((id, index) => useCanvasStore.getState().selectFrame(id, index > 0));
  openExportPanel();
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root!.render(<ExportPanel submitShareFix={async () => true} />));
  return { panel: () => container!.querySelector('[data-testid="artifact-export-panel"]'), telemetry, exports };
}

it('returns the rail to Project Chat when the Canvas selection clears (ONL-3776)', async () => {
  const { panel } = await mount(['frame-a']);
  expect(panel()).not.toBeNull();
  await act(async () => { useCanvasStore.getState().deselectFrames(); });
  expect(useExportPanel.getState().isOpen).toBe(false);
  expect(useCanvasStore.getState().isExportMode).toBe(false);
  expect(panel()).toBeNull();
});

it('keeps a batch of selected frames exportable (ONL-3776)', async () => {
  const { panel } = await mount(['frame-a', 'frame-b']);
  expect(useExportPanel.getState().isOpen).toBe(true);
  const run = panel()!.querySelector<HTMLButtonElement>('[data-testid="artifact-export-run"]')!;
  expect(run.textContent).toBe('Export 2 files');
  expect(isControlDisabled(run)).toBe(false);
});

it('keeps the panel on a selection it cannot export yet (ONL-3776)', async () => {
  const { panel } = await mount(['note']);
  expect(useExportPanel.getState().isOpen).toBe(true);
  expect(panel()!.querySelector('[data-testid="artifact-export-empty"]')?.textContent).toContain('Text can’t be exported yet');
});

it('finishes an export the selection cleared under, keeping the chosen filetypes (ONL-3776)', async () => {
  const saves = [deferred<ArtifactExportResult>(), deferred<ArtifactExportResult>()];
  useExportPanel.setState({ formats: ['png', 'jpeg'] });
  const { panel, exports, telemetry } = await mount(['frame-a'], async () => saves[exports.length - 1]!.promise);
  const epoch = exportPanelEpoch;
  await act(async () => { panel()!.querySelector<HTMLButtonElement>('[data-testid="artifact-export-run"]')!.click(); });
  expect(exports).toEqual([{ nodeId: 'frame-a', format: 'png' }]);

  await act(async () => { useCanvasStore.getState().deselectFrames(); });
  expect(useExportPanel.getState().isOpen).toBe(false);
  expect(exportPanelEpoch).toBe(epoch);
  expect(useExportPanel.getState().formats).toEqual(['png', 'jpeg']);

  await act(async () => { saves[0]!.settle({ outcome: 'saved', name: 'frame-a.png' }); });
  await act(async () => { saves[1]!.settle({ outcome: 'saved', name: 'frame-a.jpeg' }); });
  expect(exports).toEqual([{ nodeId: 'frame-a', format: 'png' }, { nodeId: 'frame-a', format: 'jpeg' }]);
  expect(telemetry.filter((event) => event.event === 'artifact_export_batch')).toEqual([{ event: 'artifact_export_batch', properties: { outcome: 'saved', artifact_count: 1, format_count: 2 } }]);
});
