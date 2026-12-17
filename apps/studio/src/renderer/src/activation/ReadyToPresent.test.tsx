import '../testing/dom.js';
import { afterEach, beforeEach, expect, it, spyOn } from 'bun:test';
import { act, lazy, Suspense } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { installBridge } from '../testing/bridge.js';
import { takeComplaints } from '../testing/dom.js';
import { ReadyToPresent } from './ReadyToPresent.js';

let root: Root | undefined;
let container: HTMLDivElement | undefined;
let frames: Map<number, FrameRequestCallback>;
let restoreFrames: () => void;

beforeEach(() => {
  frames = new Map();
  let nextFrameId = 0;
  const request = spyOn(globalThis, 'requestAnimationFrame').mockImplementation((callback) => {
    frames.set(++nextFrameId, callback);
    return nextFrameId;
  });
  const cancel = spyOn(globalThis, 'cancelAnimationFrame').mockImplementation((frameId) => { frames.delete(frameId); });
  restoreFrames = () => { request.mockRestore(); cancel.mockRestore(); };
});

afterEach(async () => {
  await act(async () => { root?.unmount(); });
  root = undefined;
  container?.remove();
  container = undefined;
  restoreFrames();
  expect(takeComplaints()).toEqual([]);
});

async function renderScreen(screen: Parameters<typeof ReadyToPresent>[0]['screen']): Promise<void> {
  if (!root) {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  }
  await act(async () => { root!.render(<ReadyToPresent screen={screen} />); });
}

function renderFrame(): void {
  const callbacks = [...frames.values()];
  frames.clear();
  act(() => { for (const callback of callbacks) callback(16); });
}

it('does not acknowledge or report interactive content while its account boundary is still suspended', async () => {
  const paintedWidths: string[] = [];
  const presentedWidths: string[] = [];
  let interactive = 0;
  installBridge({
    uiReady: () => { paintedWidths.push(container!.querySelector<HTMLElement>('aside')?.style.width ?? 'missing'); },
    onTabFrameOwner: listener => { listener(0); return () => {}; },
    tabPresented: () => { presentedWidths.push(container!.querySelector<HTMLElement>('aside')?.style.width ?? 'missing'); },
    uiInteractive: (phase) => { if (phase === 'ready') interactive += 1; },
  });
  let release: ((module: { default: () => React.JSX.Element }) => void) | undefined;
  const Boundary = lazy(() => new Promise<{ default: () => React.JSX.Element }>(resolve => { release = resolve; }));
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(<Suspense fallback={null}><Boundary /><ReadyToPresent screen="projects" /></Suspense>);
  });
  expect(paintedWidths).toEqual([]);
  expect(frames.size).toBe(0);
  expect(presentedWidths).toEqual([]);
  await act(async () => { release!({ default: () => <aside style={{ width: 380 }} /> }); });
  expect(paintedWidths).toEqual(['380px']);
  expect(interactive).toBe(0);
  renderFrame();
  expect(interactive).toBe(1);
  expect(presentedWidths).toEqual([]);
  renderFrame();
  expect(presentedWidths).toEqual(['380px']);
});

it('acknowledges parked and committed screens but never the pending frame', async () => {
  let acknowledgements = 0;
  const phases: string[] = [];
  installBridge({ onTabFrameOwner: listener => { listener(0); return () => {}; }, tabPresented: () => {}, uiReady: () => { acknowledgements += 1; }, uiInteractive: (phase) => { phases.push(phase); } });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => { root!.render(<ReadyToPresent screen="pending" />); });
  expect(acknowledgements).toBe(0);
  await act(async () => { root!.render(<ReadyToPresent screen="parked" />); });
  expect(acknowledgements).toBe(1);
  expect(phases).toEqual([]);
  await act(async () => { root!.render(<ReadyToPresent screen="projects" />); });
  expect(acknowledgements).toBe(2);
  expect(phases).toEqual(['loading']);
});

it('never presents a parked spare and reports only after its editor panels are committed', async () => {
  const reports: string[] = [];
  installBridge({
    uiReady: () => { reports.push('ready'); },
    onTabFrameOwner: listener => { listener(3); return () => {}; },
    tabPresented: () => { reports.push(container!.querySelector('aside')?.textContent ?? 'bare'); },
  });
  await renderScreen('parked');
  renderFrame();
  renderFrame();
  expect(reports).toEqual(['ready']);
  await act(async () => { root!.render(<><aside>Panels</aside><ReadyToPresent screen="editor" /></>); });
  expect(reports).toEqual(['ready', 'ready']);
  renderFrame();
  expect(reports).toEqual(['ready', 'ready']);
  renderFrame();
  expect(reports).toEqual(['ready', 'ready', 'Panels']);
});

it('never reports pending, parked or editor screens as interactive', async () => {
  let interactive = 0;
  installBridge({ onTabFrameOwner: listener => { listener(0); return () => {}; }, tabPresented: () => {}, uiReady: () => {}, uiInteractive: (phase) => { if (phase === 'ready') interactive += 1; } });
  for (const screen of ['pending', 'parked', 'editor'] as const) {
    await renderScreen(screen);
    expect(frames.size).toBe(screen === 'editor' ? 1 : 0);
    renderFrame();
  }
  expect(interactive).toBe(0);
});

for (const screen of ['projects', 'onboarding'] as const) {
  it(`reports committed ${screen} after a rendering opportunity without resending unchanged renders`, async () => {
    const reports: string[] = [];
    installBridge({ onTabFrameOwner: listener => { listener(0); return () => {}; }, uiReady: () => { reports.push('ready'); }, uiInteractive: (phase) => { if (phase === 'ready') reports.push('interactive'); }, tabPresented: () => { reports.push('presented'); } });
    await renderScreen(screen);
    expect(reports).toEqual(['ready']);
    expect(frames.size).toBe(2);
    await renderScreen(screen);
    expect(frames.size).toBe(2);
    renderFrame();
    expect(reports).toEqual(['ready', 'interactive']);
    await renderScreen(screen);
    renderFrame();
    expect(reports).toEqual(['ready', 'interactive', 'presented']);
  });
}

it('cancels interactive reporting when the committed screen changes', async () => {
  let interactive = 0;
  installBridge({ onTabFrameOwner: listener => { listener(0); return () => {}; }, tabPresented: () => {}, uiReady: () => {}, uiInteractive: (phase) => { if (phase === 'ready') interactive += 1; } });
  await renderScreen('projects');
  const staleFrame = [...frames.values()][0]!;
  await renderScreen('parked');
  expect(frames.size).toBe(0);
  act(() => { staleFrame(16); });
  expect(interactive).toBe(0);
});

it('cancels interactive reporting on unmount even if the old frame callback runs', async () => {
  let interactive = 0;
  installBridge({ onTabFrameOwner: listener => { listener(0); return () => {}; }, tabPresented: () => {}, uiReady: () => {}, uiInteractive: (phase) => { if (phase === 'ready') interactive += 1; } });
  await renderScreen('onboarding');
  const staleFrame = [...frames.values()][0]!;
  await act(async () => { root!.unmount(); });
  root = undefined;
  expect(frames.size).toBe(0);
  act(() => { staleFrame(16); });
  expect(interactive).toBe(0);
});
