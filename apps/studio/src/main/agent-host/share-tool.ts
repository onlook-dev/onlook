import { randomUUID } from 'node:crypto';

/** All the agent's tool needs of a prepared share: whether it shared. The link is the Copy link gesture's (ONL-3776). */
export type ShareToolRun = (() => Promise<boolean>) & { title?: string };

type Prepare = (nodeId: unknown, signal: AbortSignal) => Promise<ShareToolRun | undefined>;

export function createShareTool(prepare: Prepare) {
  const approved = new Map<string, { run: ShareToolRun; clear(): void }>();
  return {
    prepare,
    approve(run: ShareToolRun, signal: AbortSignal): string | undefined {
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
