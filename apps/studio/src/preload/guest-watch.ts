/** One ResizeObserver shared by every outline: an element two outlines track stays observed until both let it go. */
export interface SizeWatch<E> {
  watch: (element: E) => void;
  unwatch: (element: E) => void;
  /** Moves one outline's hold from one element to another. */
  swap: (from: E | null, to: E | null) => void;
}

export function createSizeWatch<E>(observer: { observe: (element: E) => void; unobserve: (element: E) => void } | null): SizeWatch<E> {
  const holds = new Map<E, number>();
  const watch = (element: E): void => {
    const count = holds.get(element) ?? 0;
    holds.set(element, count + 1);
    if (count === 0) observer?.observe(element);
  };
  const unwatch = (element: E): void => {
    const count = holds.get(element) ?? 0;
    if (count === 0) return;
    if (count > 1) {
      holds.set(element, count - 1);
      return;
    }
    holds.delete(element);
    observer?.unobserve(element);
  };
  return {
    watch,
    unwatch,
    swap(from, to) {
      if (from === to) return;
      if (to !== null) watch(to);
      if (from !== null) unwatch(from);
    },
  };
}
