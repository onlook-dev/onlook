/** A script's origin is judged on the mirrored current url, never the document's `homeUrl`: a local-homed frame can be on any page its app links to (ONL-1995). */

import type { FrameFacts } from '@studio/events';
import { frameRefusal, type FrameCapture, type FrameEvaluation, type FrameRefusal } from './frame-failure.js';
import {
  captureGuest,
  captureGuestForThumbnail,
  clipGuest,
  evaluateInGuest,
  isSamplePage,
  isWebPage,
  readGuestFrame,
  webOnlyRefusal,
  type FrameReadResult,
  type ClipGuestDeps,
  type ClipGuestResult,
  type GuestCommandDeps,
  type GuestImageResult,
  type ThumbnailGuestDeps,
} from './cdp.js';
import type { ClipTarget } from './clip.js';
import type { RevealFacts } from './capture-view.js';
import type { FrameMirrorReader } from './mirror.js';

type PageLookup = { facts: FrameFacts } | { refusal: FrameRefusal };

/** The canvas page holding the frame, passed only when it is not the page the canvas is showing — which is the page whose guests are mounted (ONL-2488). */
export interface OffPage {
  name: string;
}

export interface PageDeps {
  mirror: FrameMirrorReader;
  docId: string;
  frameId: string;
  sampleId?: string;
  offPage?: OffPage;
  /** Why the Frame shows no page, when main can name it: without it a covered Frame refuses as if the agent had asked too early (ONL-3763). */
  noPage?: string;
}

// `peek`, not `read`: `read` drains console lines `list_frames` promised the agent.
function peekPage({ mirror, docId, frameId, offPage, noPage }: PageDeps): PageLookup {
  if (offPage !== undefined) {
    return {
      refusal: {
        ok: false,
        failure: 'frame_on_other_page',
        reason:
          `frame ${frameId} is on page "${offPage.name}", which the canvas is not showing, so its ` +
          `page is not mounted. Live reads, evaluation and setup scripts are unavailable off-page. ` +
          `Use capture_frame without setup_script for a fresh screenshot of its saved URL without ` +
          `switching Pages. The frame is still there: list_frames reports it, and it can be moved, ` +
          `renamed and removed by id.`,
      },
    };
  }
  const facts = mirror.peek(docId, frameId);
  if (facts === undefined) {
    return {
      refusal: {
        ok: false,
        failure: 'frame_not_loaded',
        reason: `frame ${frameId} has no live page — it may not be open yet, or may not exist`,
      },
    };
  }
  // A cover unmounts the guest, so main holds the reason the generic refusal below guesses at (ONL-3763).
  if (facts.webContentsId === undefined && noPage !== undefined) {
    return { refusal: frameRefusal('frame_not_loaded', noPage) };
  }
  return { facts };
}

function admitScriptPage(deps: PageDeps): PageLookup {
  const { sampleId } = deps;
  const peeked = peekPage(deps);
  if ('refusal' in peeked) return peeked;
  const { currentUrl } = peeked.facts;
  if (sampleId === undefined ? !isWebPage(currentUrl) : !isSamplePage(currentUrl, sampleId)) {
    return { refusal: frameRefusal('frame_not_loaded', sampleId === undefined ? webOnlyRefusal(currentUrl) : `refused: ${currentUrl} is not this Sample's page.`) };
  }
  return peeked;
}

export interface EvaluateDeps extends PageDeps {
  script: string;
  run?: (deps: GuestCommandDeps, script: string) => Promise<FrameEvaluation>;
}

export async function evaluateInFrame(deps: EvaluateDeps): Promise<FrameEvaluation> {
  const { frameId, script } = deps;
  const run = deps.run ?? evaluateInGuest;

  const admitted = admitScriptPage(deps);
  if ('refusal' in admitted) return admitted.refusal;

  return run({ frameId, webContentsId: admitted.facts.webContentsId, ...(deps.sampleId === undefined ? {} : { sampleId: deps.sampleId }) }, script);
}

export interface ReadFrameDeps extends PageDeps {
  run?: (deps: GuestCommandDeps) => Promise<FrameReadResult>;
}

export async function readFrame(deps: ReadFrameDeps): Promise<FrameReadResult> {
  const { frameId } = deps;
  const run = deps.run ?? readGuestFrame;
  const admitted = admitScriptPage(deps);
  if ('refusal' in admitted) return admitted.refusal;
  return run({ frameId, webContentsId: admitted.facts.webContentsId, ...(deps.sampleId === undefined ? {} : { sampleId: deps.sampleId }) });
}

export interface CaptureDeps extends PageDeps {
  revealed?: RevealFacts;
  setupScript?: string;
  signal?: AbortSignal;
  run?: (deps: GuestCommandDeps) => Promise<FrameCapture>;
}

/** Any page a Frame shows: it is on the Canvas for the Onlook Agent to see (ONL-2658). */
export async function captureFrame(deps: CaptureDeps): Promise<FrameCapture> {
  const { frameId } = deps;
  const run = deps.run ?? captureGuest;

  const peeked = deps.setupScript === undefined ? peekPage(deps) : admitScriptPage(deps);
  if ('refusal' in peeked) return peeked.refusal;

  return run({
    frameId,
    webContentsId: peeked.facts.webContentsId,
    ...(deps.sampleId === undefined ? {} : { sampleId: deps.sampleId }),
    ...(deps.revealed === undefined ? {} : { revealed: deps.revealed }),
    ...(deps.setupScript === undefined ? {} : { setupScript: deps.setupScript }),
    ...(deps.signal === undefined ? {} : { signal: deps.signal }),
  });
}

export interface ClipDeps extends PageDeps {
  targets: readonly ClipTarget[];
  run?: (deps: ClipGuestDeps) => Promise<ClipGuestResult>;
}

export async function clipFrame(deps: ClipDeps): Promise<ClipGuestResult> {
  const { frameId, targets } = deps;
  const run = deps.run ?? clipGuest;

  const peeked = peekPage(deps);
  if ('refusal' in peeked) return { ok: false, reason: peeked.refusal.reason, retried: false };

  return run({ frameId, targets, webContentsId: peeked.facts.webContentsId, ...(deps.sampleId === undefined ? {} : { sampleId: deps.sampleId }) });
}

export interface ThumbnailFrameDeps extends Pick<PageDeps, 'mirror' | 'docId' | 'frameId'> {
  deadlineMs: number;
  run?: (deps: ThumbnailGuestDeps) => Promise<GuestImageResult>;
}

/** The image never reaches the agent (ONL-2471). */
export async function captureFrameForThumbnail(
  deps: ThumbnailFrameDeps,
): Promise<GuestImageResult> {
  const { frameId, deadlineMs } = deps;
  const run = deps.run ?? captureGuestForThumbnail;

  const peeked = peekPage(deps);
  if ('refusal' in peeked) return peeked.refusal;

  return run({ frameId, webContentsId: peeked.facts.webContentsId, deadlineMs });
}
