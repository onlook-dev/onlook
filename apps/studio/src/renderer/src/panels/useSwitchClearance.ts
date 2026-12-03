import { useLayoutEffect, useState } from 'react';

const GAP = 12;

export interface SwitchClearance {
  /** Window x where the mode switch starts and ends, less a gap; null until measured. */
  left: number;
  right: number;
}

export function observeSwitchClearance(element: Element, onMeasure: (clearance: SwitchClearance) => void): () => void {
  let phase: 'observing' | 'disposed' = 'observing';
  const measure = (): void => {
    if (phase === 'disposed') return;
    const box = element.getBoundingClientRect();
    if (box.width === 0) return;
    onMeasure({ left: box.left - GAP, right: window.innerWidth - box.right - GAP });
  };
  measure();
  const observer = new ResizeObserver(measure);
  observer.observe(element);
  window.addEventListener('resize', measure);
  return () => {
    phase = 'disposed';
    observer.disconnect();
    window.removeEventListener('resize', measure);
  };
}

/** The Design/Preview switch's measured edges, so neither side panel can be dragged under it (ONL-2744). */
export function useSwitchClearance(): {
  clearance: SwitchClearance | null;
  switchRef: (element: HTMLDivElement | null) => void;
} {
  const [clearance, setClearance] = useState<SwitchClearance | null>(null);
  const [element, switchRef] = useState<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    if (element === null) return;
    return observeSwitchClearance(element, (next) => {
      setClearance((prev) => {
        return prev !== null && prev.left === next.left && prev.right === next.right ? prev : next;
      });
    });
  }, [element]);
  return { clearance: element === null ? null : clearance, switchRef };
}
