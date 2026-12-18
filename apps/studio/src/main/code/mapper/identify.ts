import { webContents } from 'electron';
import type {
  CodeComponentMapResult,
  CodeIdentifyDecline,
  CodeIdentifyRequest,
  CodeIdentifyResult,
} from '@studio/events';
import { evaluateInGuest, type GuestCommandDeps, type GuestSource } from '../../canvas/cdp.js';
import { forgetFrameReadings, onFrameLane } from './lane.js';
import { FrameLoads } from './loads.js';
import { boundariesOf, componentMapSource } from './component-map.js';
import { readerSource, readingOf } from './reader.js';

export interface IdentifyDeps {
  frameId: string;
  /** The guest's web-contents id: the lane's key and the evaluation's target. */
  webContentsId: number | undefined;
  guests?: GuestSource;
  projectOwnsPage?: GuestCommandDeps['projectOwnsPage'];
}


/** An already-attached debugger is the ordinary case, not a fault: DevTools or an agent turn holds it. */
function declineFor(reason: string): CodeIdentifyDecline {
  if (reason.includes('already being debugged')) return 'attachment-unavailable';
  // The gate's own refusals — no live page, or an address that is not local.
  if (reason.includes('no live page') || reason.includes('not a local address') || reason.includes('went away')) {
    return 'unaddressable';
  }
  return 'failed';
}

export async function identifyComponent(
  deps: IdentifyDeps,
  request: CodeIdentifyRequest,
): Promise<CodeIdentifyResult> {
  if (deps.webContentsId === undefined) return { ok: false, decline: 'unaddressable' };

  return onFrameLane(deps.webContentsId, `${String(deps.webContentsId)}:${request.evidenceId}`, async () => {
    const answer = await evaluateInGuest(
      {
        frameId: deps.frameId,
        webContentsId: deps.webContentsId,
        localOnly: true,
        ...(deps.guests === undefined ? {} : { guests: deps.guests }),
        ...(deps.projectOwnsPage === undefined ? {} : { projectOwnsPage: deps.projectOwnsPage }),
      },
      readerSource(request.domPath),
    );
    if (!answer.ok) return { ok: false as const, decline: declineFor(answer.reason) };
    if ('navigatedTo' in answer) return { ok: false as const, decline: 'failed' as const };
    try {
      return { ok: true as const, reading: readingOf(JSON.parse(answer.value) as unknown) };
    } catch {
      return { ok: false as const, decline: 'failed' as const };
    }
  });
}

const loadSeen = new FrameLoads(forgetFrameReadings);

/** `3:7` is read 7 of load 3; the LOAD is what makes a reading from the old DOM wrong. */
function loadOf(token: string): string {
  return token.split(':')[0] ?? token;
}

export async function readComponentMap(
  deps: IdentifyDeps,
  loadToken: string,
): Promise<CodeComponentMapResult> {
  if (deps.webContentsId === undefined) return { ok: false, decline: 'unaddressable' };

  const guest = (deps.guests ?? webContents.fromId)(deps.webContentsId);
  if (!guest || guest.isDestroyed()) return { ok: false, decline: 'unaddressable' };
  loadSeen.observe(guest, loadOf(loadToken));

  // Never remembered: the token is fresh per read, so a cached answer could never be asked for again.
  return onFrameLane(deps.webContentsId, `map:${String(deps.webContentsId)}:${loadToken}`, async () => {
    const answer = await evaluateInGuest(
      {
        frameId: deps.frameId,
        webContentsId: deps.webContentsId,
        localOnly: true,
        ...(deps.guests === undefined ? {} : { guests: deps.guests }),
        ...(deps.projectOwnsPage === undefined ? {} : { projectOwnsPage: deps.projectOwnsPage }),
      },
      componentMapSource(),
    );
    if (!answer.ok) return { ok: false as const, decline: declineFor(answer.reason) };
    if ('navigatedTo' in answer) return { ok: false as const, decline: 'failed' as const };
    try {
      return { ok: true as const, boundaries: boundariesOf(JSON.parse(answer.value) as unknown) };
    } catch {
      return { ok: false as const, decline: 'failed' as const };
    }
  }, { remember: false });
}
