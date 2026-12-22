import { proofSwitchOn } from '../diagnostics/gate.js';
import { shareCommands, type ShareSnapshot } from '@studio/events';
import type { OnlookClient } from './client.js';
import type { ShareCapture } from './share-contract.js';

type Share = NonNullable<OnlookClient['shareCanvasItem']>;
type RecordedShare = Pick<Parameters<Share>[0], 'kind' | 'nodeId'>;
type CapturedShare = Extract<ShareCapture, { ok: true }>;
type PublishedPreview = { count: number; revision: string; jpeg?: Uint8Array };
type ShareFixtureGlobal = typeof globalThis & { __studioShareProof?: { calls(): RecordedShare[]; preview(): PublishedPreview | undefined; failNextPublish(): void; disableLink(): void } };

export function shareFixture(): Share | undefined {
  if (!proofSwitchOn('STUDIO_SHARE_PROOF')) return undefined;
  const calls: RecordedShare[] = [];
  let publishedPreview: PublishedPreview | undefined;
  let nextPublish: 'succeed' | 'fail' = 'succeed';
  let disableLink: (() => void) | undefined;
  (globalThis as ShareFixtureGlobal).__studioShareProof = {
    calls: () => calls.map((call) => ({ ...call })),
    preview: () => publishedPreview,
    failNextPublish: () => { nextPublish = 'fail'; },
    disableLink: () => disableLink?.(),
  };
  const shares = new Map<string, ShareSnapshot>();
  /** As long as a real one, so what the panel does with a link that outgrows its box is what a proof sees (ONL-3776). */
  const link = (count: number): string => `https://example.test/s/spring-catalog-seasonal-lookbook/r/8f21c4a9d7e3b6/pages/overview-${String(count)}`;
  let nextLink = 0;
  return async ({ kind, nodeId, docId }, signal, source) => {
    signal.throwIfAborted();
    const key = JSON.stringify([docId, nodeId]);
    let state: ShareSnapshot = shares.get(key) ?? { phase: 'not-shared' };
    let reviewed: CapturedShare | undefined;
    let previous: Extract<ShareSnapshot, { phase: 'shared' }> | undefined;
    const listeners = new Set<() => void>();
    const publish = (next: ShareSnapshot) => {
      signal.throwIfAborted();
      state = next;
      if (next.phase === 'shared' || next.phase === 'taken-down' || next.phase === 'disabled') shares.set(key, next);
      for (const listener of listeners) listener();
    };
    const hold = () => new Promise<void>(resolve => setTimeout(resolve, 850));
    const updateLink = async (capture: CapturedShare) => {
      publish(previous ? { phase: 'updating', live: previous } : { phase: 'publishing' });
      await hold();
      if (nextPublish === 'fail') {
        nextPublish = 'succeed';
        publish(previous ? { ...previous, issue: 'update' } : { phase: 'failed', issue: 'publish' });
        return;
      }
      publish({ phase: 'shared', url: previous?.url ?? link(++nextLink), publishedRevision: capture.revision });
      publishedPreview = { count: (publishedPreview?.count ?? 0) + 1, revision: capture.revision, ...(capture.previewJpeg ? { jpeg: capture.previewJpeg } : {}) };
    };
    disableLink = () => {
      if (!signal.aborted && state.phase === 'shared') publish({ phase: 'disabled', reason: 'disabled-by-onlook' });
    };
    return {
      snapshot: () => state,
      subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
      async command(command) {
        if (signal.aborted || !shareCommands(state.phase).includes(command)) return;
        if (command === 'cancel' || command === 'dismiss') { publish(previous ?? { phase: 'not-shared' }); return; }
        if (command === 'retry' && reviewed !== undefined) { await updateLink(reviewed); return; }
        if (command === 'stop') {
          publish({ phase: 'taking-down' });
          await hold();
          publish({ phase: 'taken-down' });
          return;
        }
        if ((command === 'share' || command === 'share-again') && source.signIn && !await source.signIn(signal)) return;
        previous = state.phase === 'shared' ? state : state.phase === 'needs-review' && state.live ? { ...state.live, phase: 'shared' } : undefined;
        reviewed = undefined;
        publish(previous ? { phase: 'updating', live: previous } : { phase: 'checking' });
        calls.push({ kind, nodeId });
        const result = await source.capture(signal);
        await hold();
        if (!result.ok) { publish(previous ? { ...previous, issue: 'update' } : { phase: 'failed', issue: 'capture' }); return; }
        reviewed = result;
        if (result.findings.length > 0) {
          publish({ phase: 'needs-review', findings: result.findings, ...(previous ? { live: previous } : {}) });
          return;
        }
        await updateLink(result);
      },
    };
  };
}
