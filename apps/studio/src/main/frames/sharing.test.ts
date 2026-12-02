import { expect, it } from 'bun:test';
import type { WebContents } from 'electron';
import { checkRendererSharing, RendererSharingSnapshot, watchRendererSharing } from './sharing.js';

it('walks each contents once per sweep even when a host includes its guests', () => {
  let traversals = 0;
  let reads = 0;
  const guests = Array.from({ length: 12 }, (_, index) => {
    const frame = { osProcessId: index + 100, frameTreeNodeId: index + 1, detached: false };
    return {
      isDestroyed: () => false,
      getOSProcessId: () => frame.osProcessId,
      mainFrame: { get framesInSubtree() { traversals += 1; return [frame]; } },
    } as unknown as WebContents;
  });
  const source = (): WebContents[] => { reads += 1; return guests; };
  const stops = guests.map(guest => watchRendererSharing(snapshot => { expect(snapshot.isolated(guest, source)).toBe(true); }));
  try {
    checkRendererSharing();
    expect(reads).toBe(1);
    expect(traversals).toBe(12);
    checkRendererSharing();
    expect(reads).toBe(2);
    expect(traversals).toBe(24);
  } finally {
    for (const stop of stops) stop();
  }
  const joined = { ...guests[0], mainFrame: { framesInSubtree: guests[0]!.mainFrame.framesInSubtree } } as WebContents;
  guests.push(joined);
  expect(new RendererSharingSnapshot().isolated(guests[0]!, source)).toBe(true);
  const child = { osProcessId: 100, frameTreeNodeId: 99, detached: false };
  guests.push({ ...joined, mainFrame: { framesInSubtree: [child] } } as unknown as WebContents);
  expect(new RendererSharingSnapshot().isolated(guests[0]!, source)).toBe(false);
});

it('fails open when a renderer or frame tree cannot be judged', () => {
  const guest = { isDestroyed: () => false, getOSProcessId: () => 100 } as WebContents;
  const unavailable = (): WebContents[] => { throw new Error('disposed frame tree'); };
  expect(new RendererSharingSnapshot().isolated(guest, unavailable)).toBe(false);
  expect(new RendererSharingSnapshot().isolated(guest, () => [])).toBe(false);
});

it('does not treat an attached guest as part of a tab shell it must leave paused', () => {
  const shellFrame = { osProcessId: 100, frameTreeNodeId: 1, detached: false };
  const guestFrame = { osProcessId: 100, frameTreeNodeId: 2, detached: false };
  const shell = {
    isDestroyed: () => false, getOSProcessId: () => shellFrame.osProcessId,
    mainFrame: { framesInSubtree: [shellFrame, guestFrame] },
  } as unknown as WebContents;
  const guest = {
    isDestroyed: () => false, getOSProcessId: () => guestFrame.osProcessId,
    mainFrame: { framesInSubtree: [guestFrame] },
  } as unknown as WebContents;
  const source = (): WebContents[] => [shell, guest];
  const shared = new RendererSharingSnapshot();
  expect(shared.isolated(shell, source, 'contents')).toBe(false);
  expect(shared.isolated(guest, source)).toBe(false);
  shellFrame.osProcessId = 101;
  const separate = new RendererSharingSnapshot();
  expect(separate.isolated(shell, source, 'contents')).toBe(true);
  expect(separate.isolated(guest, source)).toBe(true);
});

it('retains independent sharing checks and stops checking released renderers', async () => {
  let calls = 0;
  const check = (): void => { calls += 1; };
  const stopFirst = watchRendererSharing(check);
  const stopSecond = watchRendererSharing(check);
  try {
    await Bun.sleep(300);
    expect(calls).toBe(0);
    checkRendererSharing();
    expect(calls).toBe(2);
    stopFirst();
    stopFirst();
    const afterFirst = calls;
    checkRendererSharing();
    expect(calls).toBe(afterFirst + 1);
    stopSecond();
    const afterBoth = calls;
    await Bun.sleep(300);
    checkRendererSharing();
    expect(calls).toBe(afterBoth);
  } finally {
    stopFirst();
    stopSecond();
  }
});
