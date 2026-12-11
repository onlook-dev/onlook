/**
 * Reads a PNG's own header before anything decodes it, so a hostile or corrupt file fails on a
 * cheap check instead of an allocation (see the bounds below).
 */

/** The longest side a capture may be, matching the largest Frame Onlook lets a person draw. */
export const VISUAL_REVIEW_MAX_EDGE = 8192;

/**
 * 12 megapixels, measured rather than guessed: one comparison of this size peaks around 520 MB
 * and 4.6 s in the worker, while 24 MP measured about 1 GB and 10 s. It still holds a 1920x1080
 * Frame captured at 2x (8.3 MP); anything larger is refused with an honest reason instead of
 * risking the app's memory.
 */
export const VISUAL_REVIEW_MAX_PIXELS = 12_000_000;

/** One stored picture may not exceed this; a capture of a Frame is far smaller. */
export const VISUAL_REVIEW_MAX_BYTES = 16 * 1024 * 1024;

export interface PngSize {
  width: number;
  height: number;
}

const SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const IHDR_LENGTH = 13;
const HEADER_BYTES = 8 + 4 + 4 + IHDR_LENGTH + 4;

/** The PNG's size when it is a whole, bounded PNG; null for anything else. Never throws. */
export function inspectPng(bytes: Uint8Array): PngSize | null {
  if (bytes.byteLength < HEADER_BYTES || bytes.byteLength > VISUAL_REVIEW_MAX_BYTES) return null;
  for (const [index, byte] of SIGNATURE.entries()) {
    if (bytes[index] !== byte) return null;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(8) !== IHDR_LENGTH) return null;
  if (view.getUint32(12) !== 0x49484452) return null;
  const width = view.getUint32(16);
  const height = view.getUint32(20);
  if (width < 1 || height < 1) return null;
  if (width > VISUAL_REVIEW_MAX_EDGE || height > VISUAL_REVIEW_MAX_EDGE) return null;
  if (width * height > VISUAL_REVIEW_MAX_PIXELS) return null;
  return { width, height };
}
