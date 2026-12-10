import { useEffect, useState } from 'react';
import type { VisualReviewImageKind } from '@studio/events';
import { studio } from '../../bridge.js';

export interface EvidenceImages {
  baseline: string | null;
  current: string | null;
  diff: string | null;
}

const EMPTY: EvidenceImages = { baseline: null, current: null, diff: null };

/**
 * The stored pictures as object URLs for this Frame and comparison, revoked when they
 * change or the panel closes. `baselineId` changes whenever a baseline is replaced.
 */
export function useEvidenceImages(frameId: string | null, baselineId: string | null, comparisonId: string | null, hasDiff: boolean): EvidenceImages {
  const [images, setImages] = useState<EvidenceImages>(EMPTY);
  useEffect(() => {
    if (frameId === null) {
      setImages(EMPTY);
      return;
    }
    let live = true;
    const made: string[] = [];
    setImages(EMPTY);
    const load = async (kind: VisualReviewImageKind, of?: string): Promise<void> => {
      const stored = await studio().visualReviewImage({ frameId, kind, ...(of === undefined ? {} : { comparisonId: of }) });
      if (!live || stored === null) return;
      const url = URL.createObjectURL(new Blob([new Uint8Array(stored.bytes)], { type: stored.mediaType }));
      made.push(url);
      setImages((current) => ({ ...current, [kind]: url }));
    };
    void load('baseline');
    if (comparisonId !== null) {
      void load('current', comparisonId);
      if (hasDiff) void load('diff', comparisonId);
    }
    return () => {
      live = false;
      for (const url of made) URL.revokeObjectURL(url);
    };
  }, [frameId, baselineId, comparisonId, hasDiff]);
  return images;
}
