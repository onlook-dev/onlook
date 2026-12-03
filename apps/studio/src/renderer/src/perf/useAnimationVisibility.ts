import { useCallback } from 'react';

export function observeAnimationVisibility(element: HTMLElement): () => void {
  let phase: 'visible' | 'offscreen' | 'disposed' = 'visible';
  const apply = (): void => {
    if (phase === 'disposed') return;
    element.style.setProperty('--studio-animation-state', document.hidden || phase === 'offscreen' ? 'paused' : 'running');
  };
  const observer = new IntersectionObserver((entries) => {
    if (phase === 'disposed') return;
    for (const entry of entries) if (entry.target === element) phase = entry.isIntersecting ? 'visible' : 'offscreen';
    apply();
  });
  apply();
  observer.observe(element);
  document.addEventListener('visibilitychange', apply);
  return () => {
    phase = 'disposed';
    observer.disconnect();
    document.removeEventListener('visibilitychange', apply);
    element.style.removeProperty('--studio-animation-state');
  };
}

export function useAnimationVisibility<ElementType extends HTMLElement>(): React.RefCallback<ElementType> {
  return useCallback((element: ElementType | null) => {
    if (element !== null) return observeAnimationVisibility(element);
  }, []);
}
