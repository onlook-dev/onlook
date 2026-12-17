import { randomUUID } from 'node:crypto';
import type { PreparedShare as Run } from '../canvas/share.js';

type Prepare = (nodeId: unknown, signal: AbortSignal) => Promise<Run | undefined>;

export function createShareTool(prepare: Prepare) {
  const approved = new Map<string, { run: Run; clear(): void }>();
  return {
    prepare,
    approve(run: Run, signal: AbortSignal): string | undefined {
      if (signal.aborted) return undefined;
      const token = randomUUID();
      const clear = () => {
        approved.delete(token);
        signal.removeEventListener('abort', clear);
      };
      approved.set(token, { run, clear });
      signal.addEventListener('abort', clear, { once: true });
      return token;
    },
    async invoke(token: unknown): Promise<boolean> {
      const entry = typeof token === 'string' ? approved.get(token) : undefined;
      if (!entry) return false;
      entry.clear();
      return entry.run();
    },
  };
}

export type ShareTool = ReturnType<typeof createShareTool>;
