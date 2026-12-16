import type { CanvasSnapshot } from '@studio/events';
import type { OnlookClient } from '../cloud/client.js';

type Share = NonNullable<OnlookClient['shareCanvasItem']>;
type Availability = { epoch: number; share: Share };
type Phase = 'ready' | 'checking' | 'invoking' | 'settled';
export type PreparedShare = (() => Promise<boolean>) & { title?: string };

export function createCanvasShare(deps: {
  available(): Availability | undefined;
  snapshot(project: string): Promise<CanvasSnapshot>;
}) {
  return async (project: string, nodeId: unknown, signal: AbortSignal, ownsProject: () => boolean): Promise<PreparedShare | undefined> => {
    const offered = deps.available();
    if (!offered || typeof nodeId !== 'string' || !nodeId || nodeId.length > 128) return undefined;
    const current = (): Availability | undefined => {
      const availability = deps.available();
      return !signal.aborted && ownsProject() && availability?.epoch === offered.epoch ? availability : undefined;
    };
    if (!current()) return undefined;
    const doc = (await deps.snapshot(project)).doc;
    const node = doc?.nodes[nodeId];
    if (!doc || !node || (node.kind !== 'browser' && node.kind !== 'artifact') || !current()) return undefined;
    const kind = node.kind === 'browser' ? 'frame' : 'sample';
    const expected = JSON.stringify(node.content);
    let phase: Phase = 'ready';
    const run = async () => {
      if (phase !== 'ready') return false;
      phase = 'checking';
      try {
        if (!current()) return false;
        const latest = (await deps.snapshot(project)).doc;
        const item = latest?.nodes[nodeId];
        const availability = current();
        if (!availability || latest?.docId !== doc.docId || item?.kind !== node.kind || JSON.stringify(item.content) !== expected) return false;
        phase = 'invoking';
        await availability.share({ kind, docId: doc.docId, nodeId }, signal);
        return current() !== undefined;
      } catch {
        return false;
      } finally {
        phase = 'settled';
      }
    };
    return Object.assign(run, { title: node.name.slice(0, 100) });
  };
}
