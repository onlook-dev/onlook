import type { CanvasSnapshot } from '@studio/events';
import type { OnlookClient } from '../cloud/client.js';
import type { CanvasNode } from '@studio/events';
import type { CanvasShareSource } from '../cloud/share-contract.js';

type Share = NonNullable<OnlookClient['shareCanvasItem']>;
type Availability = { epoch: number; share: Share };
type Phase = 'ready' | 'checking' | 'invoking' | 'settled';
export type PreparedShare = (() => Promise<boolean>) & { title?: string };

export function createCanvasShare(deps: {
  available(): Availability | undefined;
  snapshot(project: string): Promise<CanvasSnapshot>;
  source(project: string, docId: string, node: CanvasNode, signal: AbortSignal): CanvasShareSource | undefined;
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
    if (!doc || !node || (node.kind !== 'browser' && node.kind !== 'sample') || !current()) return undefined;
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
        const source = deps.source(project, doc.docId, item, signal);
        if (!source) return false;
        const session = await availability.share({ kind, projectId: doc.docId, docId: doc.docId, nodeId }, signal, source);
        if (!current()) return false;
        if (session.snapshot().phase === 'not-shared') await session.command('share');
        return current() !== undefined && session.snapshot().phase === 'shared';
      } catch {
        return false;
      } finally {
        phase = 'settled';
      }
    };
    return Object.assign(run, { title: node.name.slice(0, 100) });
  };
}
