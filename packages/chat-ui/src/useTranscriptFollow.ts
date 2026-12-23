/** Keeps the transcript at its end while the reader is there, and where the reader put it when they are not. Nothing else may move it: a second writer makes the view jump. */

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';

/** For `ChatLayout`'s `scrollRef`. The library glides to the end, a frame at a time from a position of its own, and there is no other way to turn that off (`@astryxdesign/core` 0.7.31). */
export const LIBRARY_SCROLLS_NOTHING: React.RefObject<HTMLElement | null> = { current: null };

/** A reader who stops this close to the end is back at it. */
const AT_END = 10;
/** Past this, the button back to the end shows. */
const AWAY = 100;
/** How long an upward scroll still belongs to the wheel, key or press that came last. */
const READER_MS = 300;
const KEYS_UP: ReadonlySet<string> = new Set(['ArrowUp', 'PageUp', 'Home', ' ']);

function distanceToEnd(el: HTMLElement): number {
  return el.scrollHeight - el.scrollTop - el.clientHeight;
}

export interface TranscriptFollow {
  /** Goes on `ChatLayout`, whose root is the scroll container. */
  scrollerRef: React.RefObject<HTMLDivElement | null>;
  isVisible: boolean;
  hasNewMessages: boolean;
  scrollToEnd: () => void;
}

function observeTranscriptSize(element: HTMLElement, observer: ResizeObserver): () => void {
  const observeChildren = (): void => {
    observer.disconnect();
    observer.observe(element);
    for (const child of Array.from(element.children)) observer.observe(child);
  };
  observeChildren();
  const children = new MutationObserver(observeChildren);
  children.observe(element, { childList: true });
  return () => { children.disconnect(); observer.disconnect(); };
}

export function useTranscriptFollow(messageCount: number): TranscriptFollow {
  const scrollerRef = useRef<HTMLDivElement>(null);
  const isFollowing = useRef(true);
  const seen = useRef({ top: 0, scrollHeight: 0, clientHeight: 0 });
  const [isAway, setIsAway] = useState(false);
  const [hasNewMessages, setHasNewMessages] = useState(false);
  const isAwayRef = useRef(false);
  const lastCountRef = useRef(messageCount);

  /** Runs after every scroll and every change of size. */
  const settle = useCallback((canMove: boolean) => {
    const el = scrollerRef.current;
    if (!el) return;
    if (distanceToEnd(el) < 1) isFollowing.current = true;
    else if (isFollowing.current && canMove) el.scrollTop = el.scrollHeight - el.clientHeight;
    seen.current = { top: el.scrollTop, scrollHeight: el.scrollHeight, clientHeight: el.clientHeight };

    const away = distanceToEnd(el) > AWAY;
    if (away === isAwayRef.current) return;
    isAwayRef.current = away;
    setIsAway(away);
    if (!away) setHasNewMessages(false);
  }, []);

  useLayoutEffect(() => {
    /* An emptied conversation is a new one about to arrive; it opens at its own end, however far the last one was scrolled. */
    if (messageCount === 0) isFollowing.current = true;
    settle(true);
  }, [messageCount, settle]);

  useEffect(() => {
    const el = scrollerRef.current;
    if (!el) return;

    let readerAt = -Infinity;
    const onReader = (event: Event): void => {
      const isUp = event instanceof WheelEvent ? event.deltaY < 0
        : event instanceof KeyboardEvent ? KEYS_UP.has(event.key)
        // A press on the scrollbar lands on the scroller itself.
        : event.type === 'touchmove' || event.target === el;
      readerAt = isUp ? performance.now() : -Infinity;
    };
    const onScroll = (): void => {
      const { top, scrollHeight, clientHeight } = seen.current;
      const isResized = el.scrollHeight !== scrollHeight || el.clientHeight !== clientHeight;
      if (el.scrollTop < top && distanceToEnd(el) >= 1) {
        /* A finished reply is laid out again, and while it is short the browser pulls the view up with no reader. */
        if (isResized && performance.now() - readerAt > READER_MS) return settle(true);
        isFollowing.current = false;
      } else if (el.scrollTop > top && distanceToEnd(el) <= AT_END) {
        isFollowing.current = true;
      }
      settle(false);
    };
    const onScrollEnd = (): void => {
      if (distanceToEnd(el) <= AT_END) isFollowing.current = true;
    };
    el.addEventListener('wheel', onReader, { passive: true });
    el.addEventListener('touchmove', onReader, { passive: true });
    el.addEventListener('pointerdown', onReader, { passive: true });
    el.addEventListener('keydown', onReader, { passive: true });
    el.addEventListener('scroll', onScroll, { passive: true });
    el.addEventListener('scrollend', onScrollEnd);

    const stopObserving = observeTranscriptSize(el, new ResizeObserver(() => settle(true)));

    return () => {
      el.removeEventListener('wheel', onReader);
      el.removeEventListener('touchmove', onReader);
      el.removeEventListener('pointerdown', onReader);
      el.removeEventListener('keydown', onReader);
      el.removeEventListener('scroll', onScroll);
      el.removeEventListener('scrollend', onScrollEnd);
      stopObserving();
    };
  }, [settle]);

  useEffect(() => {
    if (messageCount > lastCountRef.current && isAwayRef.current) setHasNewMessages(true);
    lastCountRef.current = messageCount;
  }, [messageCount]);

  const scrollToEnd = useCallback(() => {
    isFollowing.current = true;
    setHasNewMessages(false);
    settle(true);
  }, [settle]);

  return { scrollerRef, isVisible: isAway || hasNewMessages, hasNewMessages, scrollToEnd };
}
