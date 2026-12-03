import { ImageCaptureError } from '../canvas/image-export.js';

export async function withArtifactRenderDeadline<Result>(render: Promise<Result>, timeoutMs: number): Promise<Result> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      render,
      new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new ImageCaptureError('timeout')), Math.max(0, timeoutMs)); }),
    ]);
  } finally { clearTimeout(timer); }
}
