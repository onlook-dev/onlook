import { useEffect } from 'react';
import { useLatestRef } from '../useLatestRef.js';
import { isInteractiveTarget } from './isInteractiveTarget.js';
import { isModalOpen, type ModalQuery } from './isModalOpen.js';
import { matchesHotkey, parseHotkey, type KeyStroke, type ParsedHotkey } from './matchHotkey.js';
import { SHORTCUTS, type ShortcutId } from './registry.js';
import type { ShortcutEntry } from './types.js';

export interface UseShortcutOptions {
  enabled?: boolean;
}

export interface ShortcutContext {
  allowRepeat: boolean;
  suppressInEditable: boolean;
  doc: ModalQuery | null;
}

interface ShortcutHost {
  addEventListener(
    type: 'keydown',
    listener: (event: KeyboardEvent) => void,
    options: { capture: boolean },
  ): void;
  removeEventListener(
    type: 'keydown',
    listener: (event: KeyboardEvent) => void,
    options: { capture: boolean },
  ): void;
  reportError(error: unknown): void;
}

interface Subscription {
  parsed: ParsedHotkey;
  context: ShortcutContext;
  handler: (event: KeyboardEvent) => void;
}

interface ShortcutPhase {
  capture: boolean;
  state: 'idle' | 'listening';
  subscriptions: Set<Subscription>;
  listener: (event: KeyboardEvent) => void;
}

export function shouldFireShortcut(
  event: KeyStroke & { repeat?: boolean; isComposing?: boolean; target?: EventTarget | null },
  parsed: ParsedHotkey,
  context: ShortcutContext,
): boolean {
  // Auto-repeat strobed the chrome toggle ~30 times a second; a stepped binding opts in with `allowRepeat`.
  if (event.repeat === true && !context.allowRepeat) return false;
  // A composing keystroke belongs to the input method.
  if (event.isComposing === true) return false;
  if (!matchesHotkey(event, parsed)) return false;
  if (context.suppressInEditable && isInteractiveTarget(event.target ?? null)) return false;
  // A button inside the dialog is not editable, so the editable check above misses it and the canvas would act behind the dialog (ONL-2350).
  if (isModalOpen(context.doc)) return false;
  return true;
}

export function createShortcutDispatcher(host: ShortcutHost, doc: ModalQuery) {
  function dispatch(phase: ShortcutPhase, event: KeyboardEvent): void {
    const subscriptions = [...phase.subscriptions];
    let immediateStopped = false;
    const previous = Object.getOwnPropertyDescriptor(event, 'stopImmediatePropagation');
    const stopImmediatePropagation = event.stopImmediatePropagation;
    Object.defineProperty(event, 'stopImmediatePropagation', {
      configurable: true,
      writable: true,
      value: () => {
        immediateStopped = true;
        stopImmediatePropagation.call(event);
      },
    });
    try {
      for (const subscription of subscriptions) {
        if (!phase.subscriptions.has(subscription)) continue;
        try {
          if (!shouldFireShortcut(event, subscription.parsed, subscription.context)) continue;
          event.preventDefault();
          event.stopPropagation();
          subscription.handler(event);
        } catch (error) {
          host.reportError(error);
        }
        if (immediateStopped) break;
      }
    } finally {
      if (previous) Object.defineProperty(event, 'stopImmediatePropagation', previous);
      else Reflect.deleteProperty(event, 'stopImmediatePropagation');
    }
  }

  function createPhase(capture: boolean): ShortcutPhase {
    const phase: ShortcutPhase = {
      capture,
      state: 'idle',
      subscriptions: new Set(),
      listener: (event) => dispatch(phase, event),
    };
    return phase;
  }

  const capturePhase = createPhase(true);
  const bubblePhase = createPhase(false);

  return {
    subscribe(
      entry: Pick<ShortcutEntry, 'keys' | 'allowRepeat' | 'suppressInEditable' | 'capture'>,
      handler: (event: KeyboardEvent) => void,
    ): () => void {
      const phase = entry.capture === true ? capturePhase : bubblePhase;
      const subscription: Subscription = {
        parsed: parseHotkey(entry.keys),
        context: {
          allowRepeat: entry.allowRepeat === true,
          suppressInEditable: entry.suppressInEditable ?? true,
          doc,
        },
        handler,
      };
      phase.subscriptions.add(subscription);
      if (phase.state === 'idle') {
        host.addEventListener('keydown', phase.listener, { capture: phase.capture });
        phase.state = 'listening';
      }
      return () => {
        if (!phase.subscriptions.delete(subscription)) return;
        if (phase.subscriptions.size === 0 && phase.state === 'listening') {
          host.removeEventListener('keydown', phase.listener, { capture: phase.capture });
          phase.state = 'idle';
        }
      };
    },
  };
}

let dispatcher: ReturnType<typeof createShortcutDispatcher> | undefined;

export function useShortcut(
  id: ShortcutId,
  handler: (event: KeyboardEvent) => void,
  options?: UseShortcutOptions,
): void {
  const entry: ShortcutEntry = SHORTCUTS[id];
  const enabled = options?.enabled ?? true;
  const suppressInEditable = entry.suppressInEditable ?? true;
  const capture = entry.capture === true;
  const allowRepeat = entry.allowRepeat === true;

  const handlerRef = useLatestRef(handler);

  useEffect(() => {
    if (!enabled) return;

    if (dispatcher === undefined) dispatcher = createShortcutDispatcher(window, document);
    return dispatcher.subscribe(
      { keys: entry.keys, allowRepeat, suppressInEditable, capture },
      (event) => handlerRef.current(event),
    );
  }, [enabled, entry.keys, allowRepeat, suppressInEditable, capture, handlerRef]);
}
