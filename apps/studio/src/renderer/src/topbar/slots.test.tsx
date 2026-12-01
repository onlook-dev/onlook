import '../testing/dom.js';
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test';
import { act, memo, useState, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { ChromeSlots, ChromeSlotsPush } from '@studio/events';
import { installBridge } from '../testing/bridge.js';
import { takeComplaints } from '../testing/dom.js';

mock.module('../tabIdentity.js', () => ({ TAB_ID: 'slots-tab', isTabView: true }));
const { BlockedWindowBarContext, WindowBarPhaseContext, useFillWindowBar } = await import('./slots.js');

const PRODUCT: ChromeSlots = { showFolder: true, rails: { left: true, right: false } };
const UPDATED: ChromeSlots = { showFolder: true, rails: { left: false, right: true } };
const BLENDED: ChromeSlots = { blendsIntoScreen: true };
let root: Root | undefined;
let container: HTMLDivElement | undefined;
let pushes: ChromeSlotsPush[];
let mounts: number;

beforeEach(() => {
  pushes = [];
  mounts = 0;
  takeComplaints();
  installBridge({ chromeSlots: (push) => { pushes.push(push); } });
});

afterEach(async () => {
  await act(async () => { root?.unmount(); });
  root = undefined;
  container?.remove();
  container = undefined;
  expect(takeComplaints()).toEqual([]);
});

const Publisher = memo(function Publisher({ slots, phase }: { slots: ChromeSlots; phase?: 'thawing' | 'live' }): null {
  useState(() => { mounts += 1; return null; });
  useFillWindowBar(slots, phase);
  return null;
});

async function render(children: ReactNode): Promise<void> {
  if (container === undefined) {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  }
  await act(async () => { root!.render(children); });
}

describe('window bar access context', () => {
  it('replaces a screen publisher without sending an empty band between screens', async () => {
    await render(<Publisher key="editor" slots={PRODUCT} />);
    pushes.length = 0;
    await render(<Publisher key="projects" slots={{ showFolder: true }} />);
    expect(pushes).toEqual([{ tabId: 'slots-tab', slots: {}, phase: 'thawing' }, { tabId: 'slots-tab', slots: { showFolder: true }, phase: 'live' }]);
  });

  it('leaves publishers outside an access boundary unchanged and marks unmount as provisional', async () => {
    await render(<Publisher slots={PRODUCT} />);
    expect(pushes).toEqual([{ tabId: 'slots-tab', slots: PRODUCT, phase: 'live' }]);
    await render(null);
    expect(pushes.at(-1)).toEqual({ tabId: 'slots-tab', slots: {}, phase: 'thawing' });
  });

  it('suppresses an existing memoized publisher and restores its latest slots without remounting', async () => {
    await render(<BlockedWindowBarContext value={false}><Publisher slots={PRODUCT} /></BlockedWindowBarContext>);
    pushes.length = 0;
    await render(<BlockedWindowBarContext value><Publisher slots={PRODUCT} /></BlockedWindowBarContext>);
    expect(pushes).toEqual([{ tabId: 'slots-tab', slots: BLENDED, phase: 'live' }]);
    pushes.length = 0;
    await render(<BlockedWindowBarContext value><Publisher slots={UPDATED} /></BlockedWindowBarContext>);
    expect(pushes).toEqual([]);
    await render(<BlockedWindowBarContext value={false}><Publisher slots={UPDATED} /></BlockedWindowBarContext>);
    expect(pushes).toEqual([{ tabId: 'slots-tab', slots: UPDATED, phase: 'live' }]);
    expect(mounts).toBe(1);
    pushes.length = 0;
    await render(null);
    expect(pushes).toEqual([{ tabId: 'slots-tab', slots: {}, phase: 'thawing' }]);
  });

  it('blends a late-mounted publisher and its cleanup while access stays blocked', async () => {
    await render(<BlockedWindowBarContext value>{null}</BlockedWindowBarContext>);
    await render(<BlockedWindowBarContext value><Publisher slots={PRODUCT} /></BlockedWindowBarContext>);
    expect(pushes).toEqual([{ tabId: 'slots-tab', slots: BLENDED, phase: 'live' }]);
    pushes.length = 0;
    await render(<BlockedWindowBarContext value>{null}</BlockedWindowBarContext>);
    expect(pushes).toEqual([{ tabId: 'slots-tab', slots: {}, phase: 'thawing' }]);
  });

  it('does not treat a loading screen as settled or remount its publisher when it becomes live', async () => {
    await render(<WindowBarPhaseContext value="thawing"><Publisher slots={BLENDED} /></WindowBarPhaseContext>);
    expect(pushes.at(-1)).toEqual({ tabId: 'slots-tab', slots: BLENDED, phase: 'thawing' });
    await render(<WindowBarPhaseContext value="live"><Publisher slots={PRODUCT} /></WindowBarPhaseContext>);
    expect(pushes.at(-1)).toEqual({ tabId: 'slots-tab', slots: PRODUCT, phase: 'live' });
    expect(mounts).toBe(1);
  });

  it.each([
    { screenPhase: 'live', phase: 'live', expected: 'live' },
    { screenPhase: 'live', phase: 'thawing', expected: 'thawing' },
    { screenPhase: 'thawing', phase: 'live', expected: 'thawing' },
    { screenPhase: 'thawing', phase: 'thawing', expected: 'thawing' },
  ] as const)('publishes $expected for a $phase publisher on a $screenPhase screen', async ({ screenPhase, phase, expected }) => {
    await render(<WindowBarPhaseContext value={screenPhase}><Publisher slots={PRODUCT} phase={phase} /></WindowBarPhaseContext>);
    expect(pushes).toEqual([{ tabId: 'slots-tab', slots: PRODUCT, phase: expected }]);
  });

  it('publishes a local phase change without changing slots or remounting', async () => {
    await render(<WindowBarPhaseContext value="live"><Publisher slots={PRODUCT} phase="thawing" /></WindowBarPhaseContext>);
    expect(pushes.at(-1)).toEqual({ tabId: 'slots-tab', slots: PRODUCT, phase: 'thawing' });
    pushes.length = 0;
    await render(<WindowBarPhaseContext value="live"><Publisher slots={PRODUCT} phase="live" /></WindowBarPhaseContext>);
    expect(pushes).toEqual([{ tabId: 'slots-tab', slots: PRODUCT, phase: 'live' }]);
    expect(mounts).toBe(1);
  });

  it('does not let an older publisher steal ownership by updating after its replacement mounted', async () => {
    await render(<><Publisher key="older" slots={PRODUCT} /><Publisher key="current" slots={BLENDED} /></>);
    pushes.length = 0;
    await render(<><Publisher key="older" slots={UPDATED} /><Publisher key="current" slots={BLENDED} /></>);
    expect(pushes.at(-1)).toEqual({ tabId: 'slots-tab', slots: BLENDED, phase: 'live' });
    pushes.length = 0;
    await render(<Publisher key="current" slots={BLENDED} />);
    expect(pushes).toEqual([]);
  });

  it('restores the older publisher’s latest slots and phase when its owner unmounts', async () => {
    await render(<><Publisher key="older" slots={PRODUCT} phase="live" /><Publisher key="current" slots={BLENDED} phase="live" /></>);
    pushes.length = 0;
    await render(<><Publisher key="older" slots={UPDATED} phase="thawing" /><Publisher key="current" slots={BLENDED} phase="live" /></>);
    expect(pushes.at(-1)).toEqual({ tabId: 'slots-tab', slots: BLENDED, phase: 'live' });
    pushes.length = 0;
    await render(<><Publisher key="older" slots={UPDATED} phase="thawing" /></>);
    expect(pushes).toEqual([{ tabId: 'slots-tab', slots: UPDATED, phase: 'thawing' }]);
    expect(mounts).toBe(2);
  });
});
