import { ImageCaptureError } from '../canvas/image-export.js';
import { withDeadline } from '../../lib/with-deadline.js';

export async function withArtifactRenderDeadline<Result>(render: Promise<Result>, timeoutMs: number): Promise<Result> {
  return withDeadline(render, Math.max(0, timeoutMs), () => { throw new ImageCaptureError('timeout'); });
}
