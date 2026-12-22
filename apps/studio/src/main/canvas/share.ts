import { randomUUID } from 'node:crypto';
import { shareCommands } from '@studio/events';
import type { CanvasSnapshot, ShareCopyAnswer, ShareFinding, ShareIssue, ShareLink, ShareSnapshot } from '@studio/events';
import type { OnlookClient } from '../cloud/client.js';
import type { CanvasNode } from '@studio/events';
import type { CanvasShareSource } from '../cloud/share-contract.js';
import { safeFindings, safeLink } from './share-link.js';

type Share = NonNullable<OnlookClient['shareCanvasItem']>;
type Availability = { epoch: number; share: Share };
type Phase = 'ready' | 'checking' | 'invoking' | 'settled';

export type ShareAnswer =
  | { outcome: 'shared'; link: ShareLink | undefined; published: boolean }
  | { outcome: 'needs-review'; findings: readonly ShareFinding[] }
  | { outcome: 'disabled' }
  | { outcome: 'failed'; issue: ShareIssue }
  | { outcome: 'refused' };

export type PreparedShare = (() => Promise<ShareAnswer>) & { title?: string };

const REFUSED = { outcome: 'refused' } as const;

function answerOf(snapshot: ShareSnapshot, published: boolean): ShareAnswer {
  switch (snapshot.phase) {
    case 'shared': return { outcome: 'shared', link: safeLink(snapshot), published };
    case 'needs-review': return { outcome: 'needs-review', findings: safeFindings(snapshot.findings) };
    case 'disabled': return { outcome: 'disabled' };
    case 'failed': return { outcome: 'failed', issue: snapshot.issue };
    default: return REFUSED;
  }
}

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
    const run = async (): Promise<ShareAnswer> => {
      if (phase !== 'ready') return REFUSED;
      phase = 'checking';
      try {
        if (!current()) return REFUSED;
        const latest = (await deps.snapshot(project)).doc;
        const item = latest?.nodes[nodeId];
        const availability = current();
        if (!availability || latest?.docId !== doc.docId || item?.kind !== node.kind || JSON.stringify(item.content) !== expected) return REFUSED;
        phase = 'invoking';
        const source = deps.source(project, doc.docId, item, signal);
        if (!source) return REFUSED;
        const session = await availability.share({ kind, projectId: doc.docId, docId: doc.docId, nodeId }, signal, source);
        if (!current()) return REFUSED;
        const start = shareCommands(session.snapshot().phase).find((value) => value === 'share' || value === 'share-again');
        const published = start !== undefined;
        if (start !== undefined) await session.command(start);
        return current() === undefined ? REFUSED : answerOf(session.snapshot(), published);
      } catch {
        return { outcome: 'failed', issue: 'publish' };
      } finally {
        phase = 'settled';
      }
    };
    return Object.assign(run, { title: node.name.slice(0, 100) });
  };
}

export interface ShareCopyCall {
  senderId: number;
  nodeId: unknown;
  owns(): boolean;
  prepare(signal: AbortSignal, owns: () => boolean): Promise<PreparedShare | undefined>;
}

/** Copy link keeps no share run, so a panel open for the same node keeps answering its own commands (ONL-3776). */
export function createShareCopy(deps: {
  offered(): boolean;
  signedIn(): boolean;
  copy(link: ShareLink): void;
  record(answer: ShareCopyAnswer): void;
}) {
  const owners = new Map<string, string>();
  return async (call: ShareCopyCall): Promise<ShareCopyAnswer> => {
    const answer = (value: ShareCopyAnswer): ShareCopyAnswer => {
      deps.record(value);
      return value;
    };
    const { nodeId, senderId } = call;
    if (typeof nodeId !== 'string' || !nodeId || nodeId.length > 128 || !deps.offered() || !call.owns()) return answer(REFUSED);
    if (!deps.signedIn()) return answer({ outcome: 'signed-out' });
    const key = String(senderId);
    if (owners.has(key)) return answer(REFUSED);
    const token = randomUUID();
    owners.set(key, token);
    const controller = new AbortController();
    const current = (): boolean => owners.get(key) === token && call.owns();
    try {
      const prepared = await call.prepare(controller.signal, current);
      if (prepared === undefined || !current()) return answer(REFUSED);
      const reached = await prepared();
      if (!current()) return answer(REFUSED);
      if (reached.outcome !== 'shared') return answer(reached);
      if (reached.link === undefined) return answer({ outcome: 'failed', issue: 'publish' });
      deps.copy(reached.link);
      return answer({ outcome: 'copied', published: reached.published });
    } catch {
      return answer({ outcome: 'failed', issue: 'publish' });
    } finally {
      controller.abort();
      if (owners.get(key) === token) owners.delete(key);
    }
  };
}
