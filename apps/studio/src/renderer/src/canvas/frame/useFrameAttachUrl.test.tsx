import '../../testing/dom.js';
import { afterEach, expect, it } from 'bun:test';
import type { StudioBridge } from '@studio/events';
import { act, Profiler } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { mountHook } from '../../testing/mountHook.js';
import { useFrameAttachUrl } from './useFrameAttachUrl.js';

const original = window.studio;
afterEach(() => { window.studio = original; });

it('stops 70 attached frames in a burst without a second commit per failure', async () => {
  const frameIds = Array.from({ length: 70 }, (_, index) => `frame-${index}`);
  window.studio = {
    canvasFrameAttach: async () => ({ url: 'attachment' }),
    onCanvasFrameBlocked: () => () => {},
  } as unknown as StudioBridge;
  function Frame({ id, enabled }: { id: string; enabled: boolean }) {
    const url = useFrameAttachUrl(id, 'http://localhost:4700/', 0, enabled);
    return <div data-attached={url !== undefined} />;
  }
  const container = document.createElement('div');
  const root = createRoot(container);
  let commits = 0;
  const render = (failed: number) => root.render(
    <Profiler id="canvas" onRender={() => { commits += 1; }}>
      {frameIds.map((id, index) => <Frame key={id} id={id} enabled={index >= failed} />)}
    </Profiler>,
  );
  try {
    await act(async () => { render(0); });
    expect(container.querySelectorAll('[data-attached="true"]')).toHaveLength(70);
    commits = 0;
    await act(async () => {
      for (let failed = 1; failed <= frameIds.length; failed += 1) {
        flushSync(() => { render(failed); });
      }
    });
    expect(container.querySelectorAll('[data-attached="false"]')).toHaveLength(70);
    expect(commits).toBe(70);
  } finally {
    await act(async () => { root.unmount(); });
  }
});

for (const outcome of ['refused', 'failed'] as const) {
  it(`falls back to the saved URL after an attachment is ${outcome} without a sibling-port refusal`, async () => {
    const refusals: string[] = [];
    window.studio = {
      canvasFrameAttach: async () => {
        if (outcome === 'failed') throw new Error('unavailable');
        return null;
      },
      onCanvasFrameBlocked: () => () => {},
    } as unknown as StudioBridge;
    const hook = await mountHook(() => useFrameAttachUrl('frame', 'http://localhost:4700/', 0, true, reason => { refusals.push(reason); }), undefined);
    expect(hook.current).toBe('http://localhost:4700/');
    expect(refusals).toEqual([]);
    await hook.unmount();
  });
}

it('subscribes before requesting an attachment and covers this frame even when navigation targets a different port', async () => {
  let listener: Parameters<StudioBridge['onCanvasFrameBlocked']>[0] | undefined;
  let blocked = 0;
  let disconnected = false;
  window.studio = {
    onCanvasFrameBlocked: (next: Parameters<StudioBridge['onCanvasFrameBlocked']>[0]) => { listener = next; return () => { disconnected = true; }; },
    canvasFrameAttach: async () => {
      expect(listener).toBeDefined();
      listener!({ nodeId: 'other', url: 'http://localhost:4700/' });
      listener!({ nodeId: 'frame', url: 'http://localhost:4701/' });
      listener!({ nodeId: 'frame', url: 'http://127.0.0.1:4700/menu' });
      return null;
    },
  } as unknown as StudioBridge;
  const hook = await mountHook(() => useFrameAttachUrl('frame', 'http://localhost:4700/', 0, true, reason => { if (reason === 'blocked') blocked += 1; }), undefined);
  expect(blocked).toBe(2);
  expect(hook.current).toBeUndefined();
  await hook.unmount();
  expect(disconnected).toBe(true);
  listener!({ nodeId: 'frame', url: 'http://localhost:4700/' });
  expect(blocked).toBe(2);
});

it('ignores an old attachment answer after a port move and uses only the new lease', async () => {
  const replies: ((result: { url: string }) => void)[] = [];
  window.studio = {
    canvasFrameAttach: () => new Promise(resolve => { replies.push(resolve); }),
    onCanvasFrameBlocked: () => () => {},
  } as unknown as StudioBridge;
  const hook = await mountHook<string, string | undefined>((url) => useFrameAttachUrl('frame', url, 0), 'http://localhost:4700/');
  await hook.rerender('http://localhost:4701/');
  await hook.settle(() => { replies[0]!({ url: 'old-lease' }); });
  expect(hook.current).toBeUndefined();
  await hook.settle(() => { replies[1]!({ url: 'new-lease' }); });
  expect(hook.current).toBe('new-lease');
  await hook.unmount();
});

it('waits for a fresh lease after disabling and re-enabling the same frame', async () => {
  const replies: ((result: { url: string }) => void)[] = [];
  window.studio = {
    canvasFrameAttach: () => new Promise(resolve => { replies.push(resolve); }),
    onCanvasFrameBlocked: () => () => {},
  } as unknown as StudioBridge;
  const hook = await mountHook<boolean, string | undefined>(enabled => useFrameAttachUrl('frame', 'http://localhost:4700/', 0, enabled), true);
  await hook.settle(() => { replies[0]!({ url: 'first-lease' }); });
  expect(hook.current).toBe('first-lease');
  await hook.rerender(false);
  expect(hook.current).toBeUndefined();
  await hook.rerender(true);
  expect(hook.current).toBeUndefined();
  await hook.rerender(false);
  await hook.rerender(true);
  await hook.settle(() => { replies[1]!({ url: 'cancelled-lease' }); });
  expect(hook.current).toBeUndefined();
  await hook.settle(() => { replies[2]!({ url: 'current-lease' }); });
  expect(hook.current).toBe('current-lease');
  await hook.unmount();
});

it('clears a saved-URL fallback if the native attachment guard later reports a sibling port', async () => {
  let listener: Parameters<StudioBridge['onCanvasFrameBlocked']>[0] | undefined;
  const refusals: string[] = [];
  window.studio = {
    canvasFrameAttach: async () => null,
    onCanvasFrameBlocked: (next: Parameters<StudioBridge['onCanvasFrameBlocked']>[0]) => {
      listener = next;
      return () => {};
    },
  } as unknown as StudioBridge;
  const hook = await mountHook(() => useFrameAttachUrl('frame', 'http://localhost:4700/', 0, true, reason => { refusals.push(reason); }), undefined);
  expect(hook.current).toBe('http://localhost:4700/');
  await hook.settle(() => { listener!({ nodeId: 'frame', url: 'http://localhost:4700/' }); });
  expect(hook.current).toBeUndefined();
  expect(refusals).toEqual(['blocked']);
  await hook.unmount();
});
