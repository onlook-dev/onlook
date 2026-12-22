import { useLayoutEffect, useRef, useState, type RefObject } from 'react';

/** A line-clamped box reports the clamped height as its own `scrollHeight`, so the text's own rect is what says it ran over (ONL-3045). */
function clamped(box: HTMLElement): boolean {
  const range = document.createRange();
  range.selectNodeContents(box);
  return range.getBoundingClientRect().height > box.clientHeight + 1;
}

/** `lines` is the box's own clamp: one line runs out sideways, more than one runs out at the bottom. */
export function useOverflows<T extends HTMLElement>(text: string, lines = 1): [RefObject<T | null>, boolean] {
  const ref = useRef<T>(null);
  const [overflows, setOverflows] = useState(false);
  useLayoutEffect(() => {
    const box = ref.current;
    if (box === null) return;
    const read = (): void => setOverflows(lines === 1 ? box.scrollWidth > box.clientWidth + 1 : clamped(box));
    read();
    const observer = new ResizeObserver(read);
    observer.observe(box);
    if (box.firstElementChild !== null) observer.observe(box.firstElementChild);
    let live = true;
    void document.fonts.ready.then(() => {
      if (live) read();
    });
    return () => {
      live = false;
      observer.disconnect();
    };
  }, [text, lines]);
  return [ref, overflows];
}
