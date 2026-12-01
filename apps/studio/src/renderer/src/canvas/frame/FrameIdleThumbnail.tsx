import { useEffect, useLayoutEffect, useReducer, useRef } from 'react';
import { useCameraMotion } from '../cameraMotion.js';
import './frame.css';

type PicturePhase = 'decoding' | 'deferred' | 'visible' | 'failed';
type PictureEvent = { kind: 'loaded'; moving: boolean } | { kind: 'settled' } | { kind: 'failed' };
type Reveal = 'immediate' | 'fade';

function pictureAfter(phase: PicturePhase, event: PictureEvent): PicturePhase {
  if (phase === 'visible' || phase === 'failed') return phase;
  switch (event.kind) {
    case 'loaded': return phase === 'decoding' ? event.moving ? 'deferred' : 'visible' : phase;
    case 'settled': return phase === 'deferred' ? 'visible' : phase;
    case 'failed': return 'failed';
  }
}

export function FrameIdleThumbnail({ thumbnail, reveal = 'fade', onDecodeFailed }: { thumbnail: string | null; reveal?: Reveal; onDecodeFailed?: () => void }): React.JSX.Element | null {
  return thumbnail === null ? null : <FrameIdlePicture key={thumbnail} thumbnail={thumbnail} reveal={reveal} onDecodeFailed={onDecodeFailed} />;
}

function FrameIdlePicture({ thumbnail, reveal, onDecodeFailed }: { thumbnail: string; reveal: Reveal; onDecodeFailed?: () => void }): React.JSX.Element {
  const [phase, transition] = useReducer(pictureAfter, 'decoding');
  const image = useRef<HTMLImageElement | null>(null);
  const moving = useCameraMotion((state) => state.moving);
  useEffect(() => { if (!moving) transition({ kind: 'settled' }); }, [moving]);
  useLayoutEffect(() => {
    for (const animation of image.current?.getAnimations?.() ?? []) {
      if (moving) animation.pause();
      else animation.play();
    }
  }, [moving]);
  // It takes pointer input: over a waking guest the live page is mounted and clickable under it, so a press
  // on what the user sees would land on a page they cannot see (ONL-2987).
  return (
    <img
      ref={image}
      src={thumbnail}
      alt=""
      className="frame-idle-thumbnail"
      data-testid="frame-idle-thumbnail"
      onLoad={() => {
        transition({ kind: 'loaded', moving: useCameraMotion.getState().moving });
      }}
      // A picture the browser cannot draw is invisible, so the Frame takes it down rather than cover its page with it (ONL-3414).
      onError={() => { transition({ kind: 'failed' }); onDecodeFailed?.(); }}
      style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'contain', objectPosition: 'left top', opacity: phase === 'visible' ? 1 : 0, ...(reveal === 'immediate' ? { transition: 'none' } : {}) }}
    />
  );
}
