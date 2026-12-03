import { ARTIFACT_RENDER_QUEUE_LIMIT } from './preview-cache.js';

export function createArtifactRenderQueue(concurrency: 1 | 2 = 2) {
  type Task = { phase: 'queued' | 'running' | 'settled'; run(): Promise<void> };
  const queue: Task[] = [];
  const owners = new Set<Task>();
  function drain(): void {
    while (owners.size < concurrency && queue.length > 0) {
      const task = queue.shift()!;
      task.phase = 'running';
      owners.add(task);
      void task.run().finally(() => {
        if (task.phase !== 'running' || !owners.delete(task)) return;
        task.phase = 'settled';
        drain();
      });
    }
  }
  return {
    run<Result>(wanted: () => boolean, operation: () => Promise<Result>): Promise<Result> {
      if (queue.length >= ARTIFACT_RENDER_QUEUE_LIMIT) return Promise.reject(new Error('artifact rendering queue full'));
      const result = new Promise<Result>((resolve, reject) => {
        queue.push({
          phase: 'queued',
          async run() {
            try {
              if (!wanted()) throw new Error('artifact rendering canceled');
              resolve(await operation());
            } catch (error) { reject(error); }
          },
        });
      });
      drain();
      return result;
    },
  };
}

export const artifactRenderQueue = createArtifactRenderQueue();
export const offscreenRenderQueue = createArtifactRenderQueue(1);
