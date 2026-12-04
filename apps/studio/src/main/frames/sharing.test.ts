import { beforeEach, describe, expect, it } from 'bun:test';
import { checkRendererSharing, invalidateRendererSharing, rendererSharing, sharingSurveys, surveyRenderers, watchRendererSharing, type GuestList, type SharingSubject } from './sharing.js';

let nextNodeId = 1;

beforeEach(async () => { await new Promise<void>(resolve => setImmediate(resolve)); });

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

it('walks each contents once per sweep even when a host includes its guests', () => {
  let traversals = 0;
  let reads = 0;
  const guests = Array.from({ length: 12 }, (_, index) => {
    const frame = { osProcessId: index + 100, frameTreeNodeId: index + 1, detached: false };
    return {
      isDestroyed: () => false,
      getOSProcessId: () => frame.osProcessId,
      mainFrame: { get framesInSubtree() { traversals += 1; return [frame]; } },
    };
  });
  const source: GuestList = () => { reads += 1; return guests; };
  const stops = guests.map(guest => {
    const sharing = rendererSharing(guest, source);
    return watchRendererSharing(survey => { expect(sharing.isolated(survey)).toBe(true); }, sharing.guests);
  });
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
  const joined = { ...guests[0]!, mainFrame: { framesInSubtree: guests[0]!.mainFrame.framesInSubtree } };
  guests.push(joined);
  expect(rendererSharing(guests[0]!, source).isolated()).toBe(true);
  const child = { osProcessId: 100, frameTreeNodeId: 99, detached: false };
  guests.push({ ...joined, mainFrame: { framesInSubtree: [child] } });
  invalidateRendererSharing();
  expect(rendererSharing(guests[0]!, source).isolated()).toBe(false);
});

it('fails open when a renderer or frame tree cannot be judged', () => {
  const guest = { isDestroyed: () => false, getOSProcessId: () => 100 } as SharingSubject;
  const unavailable: GuestList = () => { throw new Error('disposed frame tree'); };
  expect(rendererSharing(guest, unavailable).isolated()).toBe(false);
  expect(rendererSharing(guest, noGuests).isolated()).toBe(false);
});

it('still notifies every paused renderer when its shared guest list cannot be read', () => {
  let reads = 0;
  const unavailable: GuestList = () => { reads += 1; throw new Error('guest list unavailable'); };
  const subject = contents(100);
  const judgments: boolean[] = [];
  const stops = Array.from({ length: 12 }, () => watchRendererSharing(survey => {
    judgments.push(survey.isolated(subject));
  }, unavailable));
  try {
    checkRendererSharing();
    expect(reads).toBe(1);
    expect(judgments).toEqual(Array.from({ length: 12 }, () => false));
  } finally {
    for (const stop of stops) stop();
  }
});

it('does not treat an attached guest as part of a tab shell it must leave paused', () => {
  const shellFrame = { osProcessId: 100, frameTreeNodeId: 1, detached: false };
  const guestFrame = { osProcessId: 100, frameTreeNodeId: 2, detached: false };
  const shell = {
    isDestroyed: () => false, getOSProcessId: () => shellFrame.osProcessId,
    mainFrame: { framesInSubtree: [shellFrame, guestFrame] },
  };
  const guest = {
    isDestroyed: () => false, getOSProcessId: () => guestFrame.osProcessId,
    mainFrame: { framesInSubtree: [guestFrame] },
  };
  const source: GuestList = () => [shell, guest];
  const shellSharing = rendererSharing(shell, source, 'contents');
  const guestSharing = rendererSharing(guest, source);
  const shared = surveyRenderers(source);
  expect(shellSharing.isolated(shared)).toBe(false);
  expect(guestSharing.isolated(shared)).toBe(false);
  shellFrame.osProcessId = 101;
  const separate = surveyRenderers(source);
  expect(shellSharing.isolated(separate)).toBe(true);
  expect(guestSharing.isolated(separate)).toBe(true);
});

it('retains independent sharing checks and stops checking released renderers', async () => {
  let calls = 0;
  const check = (): void => { calls += 1; };
  const stopFirst = watchRendererSharing(check, noGuests);
  const stopSecond = watchRendererSharing(check, noGuests);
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

it('keeps checking the other renderers when one check throws', () => {
  let reached = 0;
  const stopThrowing = watchRendererSharing(() => { throw new Error('renderer went away'); }, noGuests);
  const stopCounting = watchRendererSharing(() => { reached += 1; }, noGuests);
  try {
    checkRendererSharing();
    checkRendererSharing();
    expect(reached).toBe(2);
  } finally {
    stopThrowing();
    stopCounting();
  }
});

it('defers watchers registered during a pass until the next event', () => {
  const calls: string[] = [];
  let stopAdded = (): void => {};
  let added = false;
  const stopFirst = watchRendererSharing(() => {
    calls.push('first');
    if (!added) {
      added = true;
      stopAdded = watchRendererSharing(() => { calls.push('added'); }, noGuests);
    }
  }, noGuests);
  try {
    checkRendererSharing();
    expect(calls).toEqual(['first']);
    checkRendererSharing();
    expect(calls).toEqual(['first', 'first', 'added']);
  } finally {
    stopFirst();
    stopAdded();
  }
});

it('skips a watcher released by an earlier check in the same pass', () => {
  const calls: string[] = [];
  let stopReleased = (): void => {};
  const stopFirst = watchRendererSharing(() => {
    calls.push('first');
    stopReleased();
  }, noGuests);
  stopReleased = watchRendererSharing(() => { calls.push('released'); }, noGuests);
  const stopLast = watchRendererSharing(() => { calls.push('last'); }, noGuests);
  try {
    checkRendererSharing();
    expect(calls).toEqual(['first', 'last']);
    checkRendererSharing();
    expect(calls).toEqual(['first', 'last', 'first', 'last']);
  } finally {
    stopFirst();
    stopReleased();
    stopLast();
  }
});

it('starts checking again after every watcher has been released', () => {
  let calls = 0;
  const stopFirst = watchRendererSharing(() => { calls += 1; }, noGuests);
  stopFirst();
  const stopSecond = watchRendererSharing(() => { calls += 1; }, noGuests);
  try {
    expect(calls).toBe(0);
    checkRendererSharing();
    expect(calls).toBe(1);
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

  it('reads each frame tree once per event pass however many watchers share a guest list', () => {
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
      checkRendererSharing();
      expect(judged.slice(0, fleet.length)).toEqual(fleet.map(() => true));
      expect(afterOnePass).toBe(fleet.length);
    } finally {
      for (const stop of stops) stop();
    }
  });

  it('shares a supplied survey source between a sweep and its watcher pass', () => {
    let reads = 0;
    const subject = contents(517);
    const guests: GuestList = () => { reads += 1; return [subject]; };
    const surveyOf = sharingSurveys();
    const sharing = rendererSharing(subject, guests);
    const judged: boolean[] = [];
    const stop = watchRendererSharing(survey => { judged.push(sharing.isolated(survey)); }, guests);
    try {
      expect(sharing.isolated(surveyOf(guests))).toBe(true);
      checkRendererSharing(surveyOf);
      expect(judged).toEqual([true]);
      expect(reads).toBe(1);
      checkRendererSharing();
      expect(reads).toBe(2);
    } finally {
      stop();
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
