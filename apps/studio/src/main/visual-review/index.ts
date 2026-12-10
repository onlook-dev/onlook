/**
 * Visual Review's IPC wiring: the actions in `actions.ts` over the real Frame capture path.
 * The evidence never leaves the machine and is not exposed through MCP. See README.md.
 */

import { IPC_INVOKE } from '@studio/events';
import { host } from '../canvas/host.js';
import { handle } from '../ipc/bridge.js';
import { captureEvidence } from './capture.js';
import { CompareClient } from './compare-client.js';
import { createVisualReviewActions } from './actions.js';

let compareClient: CompareClient | undefined;

function comparison(): CompareClient {
  compareClient ??= new CompareClient(new URL(import.meta.url.endsWith('.ts') ? './compare-worker.ts' : './compare-worker.js', import.meta.url));
  return compareClient;
}

async function frameNamed(cwd: string, frameId: unknown): Promise<{ ok: true; name: string } | { ok: false; reason: 'frame-not-in-project' }> {
  if (typeof frameId !== 'string' || frameId === '' || frameId.length > 200) return { ok: false, reason: 'frame-not-in-project' };
  const { doc } = await host.paged(cwd);
  const node = doc?.nodes[frameId];
  if (node === undefined || node.kind !== 'browser') return { ok: false, reason: 'frame-not-in-project' };
  return { ok: true, name: node.name };
}

export function registerVisualReviewHandlers(): void {
  const actions = createVisualReviewActions({
    capture: captureEvidence,
    compare: (baseline, current, signal) => comparison().compare(baseline, current, signal),
    frameNamed,
  });

  handle(IPC_INVOKE.visualReviewState, (project, request) => actions.stateOf(project.root, request.frameId), () => ({ ok: false, reason: 'project-closed' }));
  handle(IPC_INVOKE.visualReviewCaptureBaseline, (project, request) => actions.captureBaseline(project.root, request), () => ({ ok: false, reason: 'project-closed' }));
  handle(IPC_INVOKE.visualReviewCompare, (project, request) => actions.compareFrame(project.root, request.frameId), () => ({ ok: false, reason: 'project-closed' }));
  handle(IPC_INVOKE.visualReviewDeleteBaseline, (project, request) => actions.deleteBaseline(project.root, request.frameId), () => ({ ok: false, reason: 'project-closed' }));
  handle(IPC_INVOKE.visualReviewCancel, (project, request) => {
    actions.cancel(project.root, request.frameId);
  }, () => undefined);
  handle(IPC_INVOKE.visualReviewImage, (project, request) => actions.imageOf(project.root, request.frameId, request.kind, request.comparisonId), () => null);
}
