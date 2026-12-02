import { describe, expect, it } from 'bun:test';
import { rendererSharing, surveyRenderers, watchRendererSharing, type GuestList, type SharingSubject } from './sharing.js';

let nextNodeId = 1;

interface TestFrame { osProcessId: number; detached: boolean; frameTreeNodeId: number }

function contents(pid: number, count = 1) {
  const framesInSubtree: TestFrame[] = Array.from({ length: count }, () => ({ osProcessId: pid, detached: false, frameTreeNodeId: nextNodeId++ }));
  return { isDestroyed: () => false, getOSProcessId: () => pid, mainFrame: { framesInSubtree } };
}

const rendererIsolated = (subject: SharingSubject, guests: GuestList): boolean => rendererSharing(subject, guests).isolated();

const noGuests: GuestList = () => [];

/** Electron throws on a disposed frame tree while `isDestroyed()` still reads false. */
function midTeardown(pid = 0): SharingSubject {
  return {
    isDestroyed: () => false,
    getOSProcessId: () => pid,
    get mainFrame(): never { throw new Error('Render frame was disposed before WebFrameMain could be accessed'); },
  };
}

it('retains independent sharing checks and stops checking released renderers', async () => {
  let calls = 0;
  const check = (): void => { calls += 1; };
  const stopFirst = watchRendererSharing(check, noGuests);
  const stopSecond = watchRendererSharing(check, noGuests);
  try {
    const deadline = Date.now() + 1500;
    while (calls === 0 && Date.now() < deadline) await Bun.sleep(20);
    expect(calls).toBeGreaterThanOrEqual(2);
    stopFirst();
    stopFirst();
    const afterFirst = calls;
    while (calls === afterFirst && Date.now() < deadline) await Bun.sleep(20);
    expect(calls).toBeGreaterThan(afterFirst);
    stopSecond();
    const afterBoth = calls;
    await Bun.sleep(300);
    expect(calls).toBe(afterBoth);
  } finally {
    stopFirst();
    stopSecond();
  }
});

it('keeps checking the other renderers when one check throws', async () => {
  let reached = 0;
  const stopThrowing = watchRendererSharing(() => { throw new Error('renderer went away'); }, noGuests);
  const stopCounting = watchRendererSharing(() => { reached += 1; }, noGuests);
  try {
    const deadline = Date.now() + 1500;
    while (reached < 2 && Date.now() < deadline) await Bun.sleep(20);
    expect(reached).toBeGreaterThanOrEqual(2);
  } finally {
    stopThrowing();
    stopCounting();
  }
});

it('starts checking again after every watcher has been released', async () => {
  let calls = 0;
  const stopFirst = watchRendererSharing(() => { calls += 1; }, noGuests);
  stopFirst();
  const stopSecond = watchRendererSharing(() => { calls += 1; }, noGuests);
  try {
    const deadline = Date.now() + 1500;
    while (calls === 0 && Date.now() < deadline) await Bun.sleep(20);
    expect(calls).toBeGreaterThan(0);
  } finally {
    stopSecond();
  }
});

describe('renderer isolation', () => {
  it('reports a renderer nobody else holds as isolated', () => {
    const subject = contents(501);
    expect(rendererIsolated(subject, () => [subject, contents(502)])).toBe(true);
  });

  it('reports a renderer another guest joined as shared', () => {
    const subject = contents(503);
    const joiner = contents(504);
    joiner.mainFrame.framesInSubtree[0]!.osProcessId = 503;
    expect(rendererIsolated(subject, () => [subject, joiner])).toBe(false);
  });

  it('reports a renderer isolated while another guest is mid teardown', () => {
    const subject = contents(505);
    expect(rendererIsolated(subject, () => [subject, midTeardown()])).toBe(true);
  });

  it('reports a renderer shared when its own frame tree cannot be read', () => {
    const subject = midTeardown(506);
    expect(rendererIsolated(subject, () => [subject])).toBe(false);
  });

  it('reports a renderer with no process yet as shared', () => {
    const subject = contents(0);
    expect(rendererIsolated(subject, () => [subject])).toBe(false);
  });

  it('ignores its own frames reported inside another tree', () => {
    const subject = contents(507);
    const host = contents(508);
    host.mainFrame.framesInSubtree.push(...subject.mainFrame.framesInSubtree);
    expect(rendererIsolated(subject, () => [subject, host])).toBe(true);
  });

  it('ignores a detached frame left in another tree', () => {
    const subject = contents(509);
    const other = contents(510);
    other.mainFrame.framesInSubtree.push({ osProcessId: 509, detached: true, frameTreeNodeId: nextNodeId++ });
    expect(rendererIsolated(subject, () => [subject, other])).toBe(true);
  });

  it('reports a renderer isolated when another tree holds a record nobody can read', () => {
    const subject = contents(515);
    const other = contents(516);
    const disposed = {} as TestFrame;
    for (const field of ['detached', 'frameTreeNodeId', 'osProcessId'] as const) {
      Object.defineProperty(disposed, field, {
        get: (): never => { throw new Error('Render frame was disposed before WebFrameMain could be accessed'); },
      });
    }
    other.mainFrame.framesInSubtree.push(disposed);
    expect(rendererIsolated(subject, () => [subject, other])).toBe(true);
  });

  it('reads each frame tree once per poll pass however many watchers share a guest list', async () => {
    let reads = 0;
    const watched = (pid: number) => {
      const plain = contents(pid);
      return { ...plain, get mainFrame() { reads += 1; return plain.mainFrame; } };
    };
    const fleet = Array.from({ length: 20 }, (_value, index) => watched(600 + index));
    const guests: GuestList = () => fleet;
    const judged: boolean[] = [];
    let afterOnePass: number | undefined;
    const stops = fleet.map((subject, index) => watchRendererSharing((survey) => {
      judged.push(survey.isolated(subject));
      if (index === fleet.length - 1 && afterOnePass === undefined) afterOnePass = reads;
    }, guests));
    try {
      const deadline = Date.now() + 1500;
      while (afterOnePass === undefined && Date.now() < deadline) await Bun.sleep(20);
      expect(judged.slice(0, fleet.length)).toEqual(fleet.map(() => true));
      expect(afterOnePass).toBe(fleet.length);
    } finally {
      for (const stop of stops) stop();
    }
  });

  it('reads each frame tree once however many renderers one survey judges', () => {
    let reads = 0;
    const watched = (pid: number) => {
      const plain = contents(pid);
      return { ...plain, get mainFrame() { reads += 1; return plain.mainFrame; } };
    };
    const everyContents = [watched(511), watched(512), watched(513), watched(514)];
    const survey = surveyRenderers(() => everyContents);
    for (const subject of everyContents) expect(survey.isolated(subject)).toBe(true);
    expect(reads).toBe(everyContents.length);
  });
});
