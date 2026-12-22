import { describe, expect, it } from 'bun:test';
import { WINDOW_BAR_HEIGHT, type ChromeExtent, type StudioChromeBridge } from '@studio/events';
import '../../testing/dom.js';
import { mountHook, type MountedHook } from '../../testing/mountHook.js';
import { usePreviewTearOff, type PreviewTearOff } from './usePreviewTearOff.js';

const PREVIEW = 'preview';
const OTHER = 'other';

/** Inside the band, on the chip. */
const PRESS = { clientX: 60, clientY: 10 };
/** Below the band, where a release tears the Preview off. */
const DESK_Y = 200;

interface Props {
  ids: readonly string[];
  activeTabId: string;
}

interface Band {
  hook: MountedHook<Props, PreviewTearOff>;
  torn: readonly string[];
  /** Every extent the band asked main for, in order. */
  extents: readonly ChromeExtent[];
}

async function band(props: Props = { ids: [PREVIEW, OTHER], activeTabId: PREVIEW }): Promise<Band> {
  const torn: string[] = [];
  const extents: ChromeExtent[] = [];
  window.studioChrome = {
    expandChrome: (extent: ChromeExtent) => {
      extents.push(extent);
      return Promise.resolve({ height: extent.kind === 'band' ? WINDOW_BAR_HEIGHT : window.innerHeight });
    },
  } as unknown as StudioChromeBridge;
  const hook = await mountHook(
    (given: Props) => usePreviewTearOff(given.ids, given.activeTabId, (id) => torn.push(id)),
    props,
  );
  return { hook, torn, extents };
}

function move(clientY: number, clientX = PRESS.clientX, buttons = 1): void {
  window.dispatchEvent(new MouseEvent('mousemove', { clientX, clientY, buttons, view: window }));
}

function release(clientY: number, clientX = PRESS.clientX): void {
  window.dispatchEvent(new MouseEvent('mouseup', { button: 0, clientX, clientY, view: window }));
}

describe('tearing a Preview chip out of the band', () => {
  it('reads a press and release that never moved as a press, not a drag', async () => {
    const { hook, torn } = await band();
    await hook.settle(() => hook.current.begin(PREVIEW, PRESS));
    await hook.settle(() => release(PRESS.clientY));
    expect(torn).toEqual([]);
    // Nothing left behind: a later move and release belong to no gesture.
    await hook.settle(() => move(DESK_Y));
    await hook.settle(() => release(DESK_Y));
    expect(torn).toEqual([]);
    await hook.unmount();
  });

  it('reports one tear-off for the dragged chip when the release lands outside the band', async () => {
    const { hook, torn } = await band();
    await hook.settle(() => hook.current.begin(PREVIEW, PRESS));
    await hook.settle(() => move(DESK_Y));
    expect(hook.current.armedId).toBe(PREVIEW);
    await hook.settle(() => release(DESK_Y));
    expect(torn).toEqual([PREVIEW]);
    expect(hook.current.armedId).toBeUndefined();
    await hook.unmount();
  });

  it('reports nothing for a drag that only ever moved along the band', async () => {
    const { hook, torn } = await band();
    await hook.settle(() => hook.current.begin(PREVIEW, PRESS));
    await hook.settle(() => move(PRESS.clientY, 300));
    expect(hook.current.armedId).toBeUndefined();
    await hook.settle(() => release(PRESS.clientY, 300));
    expect(torn).toEqual([]);
    await hook.unmount();
  });

  it('reports nothing when an armed drag is released back inside the band', async () => {
    const { hook, torn } = await band();
    await hook.settle(() => hook.current.begin(PREVIEW, PRESS));
    await hook.settle(() => move(DESK_Y));
    await hook.settle(() => release(PRESS.clientY));
    expect(torn).toEqual([]);
    expect(hook.current.armedId).toBeUndefined();
    await hook.settle(() => release(DESK_Y));
    expect(torn).toEqual([]);
    await hook.unmount();
  });

  it('cancels on a move with no button held, the backstop for a release the band never saw', async () => {
    const { hook, torn } = await band();
    await hook.settle(() => hook.current.begin(PREVIEW, PRESS));
    await hook.settle(() => move(DESK_Y));
    await hook.settle(() => move(DESK_Y + 10, PRESS.clientX, 0));
    expect(hook.current.armedId).toBeUndefined();
    await hook.settle(() => move(DESK_Y + 20));
    await hook.settle(() => release(DESK_Y + 20));
    expect(torn).toEqual([]);
    // Only a new press opens another gesture.
    await hook.settle(() => hook.current.begin(PREVIEW, PRESS));
    await hook.settle(() => move(DESK_Y));
    await hook.settle(() => release(DESK_Y));
    expect(torn).toEqual([PREVIEW]);
    await hook.unmount();
  });

  it('cancels when the pressed chip leaves the strip mid-drag', async () => {
    const { hook, torn } = await band();
    await hook.settle(() => hook.current.begin(PREVIEW, PRESS));
    await hook.settle(() => move(DESK_Y));
    await hook.rerender({ ids: [OTHER], activeTabId: OTHER });
    expect(hook.current.armedId).toBeUndefined();
    await hook.settle(() => release(DESK_Y));
    expect(torn).toEqual([]);
    await hook.unmount();
  });

  it('survives the press selecting the chip it started on', async () => {
    const { hook, torn } = await band({ ids: [PREVIEW, OTHER], activeTabId: OTHER });
    await hook.settle(() => hook.current.begin(PREVIEW, PRESS));
    await hook.settle(() => move(DESK_Y));
    // Main's broadcast of the press's own selection arrives mid-drag.
    await hook.rerender({ ids: [PREVIEW, OTHER], activeTabId: PREVIEW });
    expect(hook.current.armedId).toBe(PREVIEW);
    await hook.settle(() => release(DESK_Y));
    expect(torn).toEqual([PREVIEW]);
    await hook.unmount();
  });

  it('cancels when the selection moves to another chip mid-drag', async () => {
    const { hook, torn } = await band();
    await hook.settle(() => hook.current.begin(PREVIEW, PRESS));
    await hook.settle(() => move(DESK_Y));
    await hook.rerender({ ids: [PREVIEW, OTHER], activeTabId: OTHER });
    expect(hook.current.armedId).toBeUndefined();
    await hook.settle(() => release(DESK_Y));
    expect(torn).toEqual([]);
    await hook.unmount();
  });

  it('keeps one gesture when a second press arrives with no release between them', async () => {
    const { hook, torn } = await band();
    await hook.settle(() => hook.current.begin(PREVIEW, PRESS));
    await hook.settle(() => hook.current.begin(PREVIEW, PRESS));
    await hook.settle(() => move(DESK_Y));
    await hook.settle(() => release(DESK_Y));
    expect(torn).toEqual([PREVIEW]);
    await hook.settle(() => release(DESK_Y));
    expect(torn).toEqual([PREVIEW]);
    await hook.unmount();
  });
});

describe('the chrome extent a tear-off gesture holds', () => {
  it('claims nothing for a press that never moves, so a plain chip click leaves the band alone', async () => {
    const { hook, extents } = await band();
    await hook.settle(() => hook.current.begin(PREVIEW, PRESS));
    expect(extents).toEqual([]);
    await hook.settle(() => release(PRESS.clientY));
    expect(extents).toEqual([]);
    await hook.unmount();
  });

  it('claims the whole window on the first move and gives it back on release', async () => {
    const { hook, extents } = await band();
    await hook.settle(() => hook.current.begin(PREVIEW, PRESS));
    await hook.settle(() => move(PRESS.clientY + 1));
    expect(extents).toEqual([{ kind: 'full' }]);
    await hook.settle(() => release(PRESS.clientY + 1));
    expect(extents).toEqual([{ kind: 'full' }, { kind: 'band' }]);
    await hook.unmount();
  });

  it('claims the whole window once, however far the gesture travels', async () => {
    const { hook, extents } = await band();
    await hook.settle(() => hook.current.begin(PREVIEW, PRESS));
    await hook.settle(() => move(PRESS.clientY + 1));
    await hook.settle(() => move(DESK_Y));
    await hook.settle(() => move(DESK_Y + 40));
    expect(extents).toEqual([{ kind: 'full' }]);
    await hook.unmount();
  });

  it('gives it back on a tear-off', async () => {
    const { hook, extents } = await band();
    await hook.settle(() => hook.current.begin(PREVIEW, PRESS));
    await hook.settle(() => move(DESK_Y));
    await hook.settle(() => release(DESK_Y));
    expect(extents).toEqual([{ kind: 'full' }, { kind: 'band' }]);
    await hook.unmount();
  });

  it('gives it back on a cancel', async () => {
    const { hook, extents } = await band();
    await hook.settle(() => hook.current.begin(PREVIEW, PRESS));
    await hook.settle(() => move(DESK_Y));
    await hook.rerender({ ids: [PREVIEW, OTHER], activeTabId: OTHER });
    expect(extents).toEqual([{ kind: 'full' }, { kind: 'band' }]);
    await hook.unmount();
  });

  it('gives it back when the band unmounts mid-gesture', async () => {
    const { hook, extents } = await band();
    await hook.settle(() => hook.current.begin(PREVIEW, PRESS));
    await hook.settle(() => move(DESK_Y));
    expect(extents).toEqual([{ kind: 'full' }]);
    await hook.unmount();
    expect(extents).toEqual([{ kind: 'full' }, { kind: 'band' }]);
  });
});
