import { join } from 'node:path';
import { stateRoot } from '../state/root.js';
import { encodeStateFile, readStateFile } from '../state/file.js';
import { createLatestWriter } from '../state/latest-writer.js';
import { writeAtomicFileAsync } from '../fs-atomic.js';
import { log } from '../log/index.js';

export function trackLaunchActivity(now: () => number = Date.now) {
  const path = join(stateRoot(), 'launch-activity.json');
  const openedAt = now();
  let unopenedMs: number | null = null;
  let guard: 'writable' | 'blocked' = 'blocked';
  try {
    const stored = readStateFile(path, 1);
    guard = stored.kind === 'future' ? 'blocked' : 'writable';
    if (stored.kind === 'data' && typeof stored.data === 'number' && Number.isFinite(stored.data) && stored.data > 0 && stored.data <= openedAt) {
      unopenedMs = openedAt - stored.data;
    }
  } catch (error) {
    if (error instanceof SyntaxError) guard = 'writable';
    log('cloud').warn('launch activity unavailable', { code: 'read' });
  }
  const writer = createLatestWriter<number>(async (at, signal) => {
    if (guard === 'blocked') return;
    await writeAtomicFileAsync(path, encodeStateFile(1, at), { durable: false, signal });
  });
  let phase: 'active' | 'disposed' = 'active';
  function touch(): Promise<void> {
    return writer.enqueue(now()).catch(() => {
      log('cloud').warn('launch activity unavailable', { code: 'write' });
    });
  }
  void touch();
  const timer = setInterval(() => { if (phase === 'active') void touch(); }, 60_000);
  timer.unref();
  return { unopenedMs, async dispose() {
    if (phase === 'disposed') return writer.flush();
    phase = 'disposed';
    clearInterval(timer);
    await touch();
  } };
}
