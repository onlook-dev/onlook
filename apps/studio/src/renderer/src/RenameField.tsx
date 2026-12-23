import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

export const PENDING_NAME_MS = 3000;

export type PendingNameState = { phase: 'saved' } | { phase: 'pending'; requestId: number; name: string; until: number };
type Held = Readonly<Record<string, PendingNameState>>;

export function settlePendingName(state: PendingNameState, requestId: number): PendingNameState {
  return state.phase === 'pending' && state.requestId === requestId ? { phase: 'saved' } : state;
}

/** Committed names shown at once, each handed back when its saved name catches up, its item goes, or the rename never lands. */
export function usePendingNames(
  saved: Readonly<Record<string, string>>,
): [heldName: (id: string) => string | undefined, hold: (id: string, name: string) => void] {
  const [held, setHeld] = useState<Held>({});
  const version = useRef(0);
  useEffect(() => {
    const pending = Object.entries(held).filter((entry): entry is [string, Extract<PendingNameState, { phase: 'pending' }>] => entry[1].phase === 'pending');
    if (pending.length === 0) return;
    const now = Date.now();
    const settled = pending.filter(([id, state]) => {
      const current = saved[id];
      return current === undefined || current.trim() === state.name.trim() || now >= state.until;
    });
    const settle = (entries: typeof pending): void => setHeld((latest) => {
      const next = { ...latest };
      for (const [id, owner] of entries) {
        const state = settlePendingName(latest[id] ?? { phase: 'saved' }, owner.requestId);
        if (state.phase === 'saved') delete next[id];
        else next[id] = state;
      }
      return next;
    });
    if (settled.length > 0) {
      settle(settled);
      return;
    }
    const soonest = Math.min(...pending.map(([, state]) => state.until));
    const timer = setTimeout(() => {
      settle(pending.filter(([, state]) => state.until <= Date.now()));
    }, Math.max(0, soonest - now));
    return () => clearTimeout(timer);
  }, [held, saved]);
  const heldName = useCallback((id: string) => {
    const state = held[id];
    return state?.phase === 'pending' ? state.name : undefined;
  }, [held]);
  const hold = useCallback((id: string, name: string) => {
    if (name.trim().length === 0) return;
    const requestId = ++version.current;
    setHeld((latest) => ({ ...latest, [id]: { phase: 'pending', requestId, name, until: Date.now() + PENDING_NAME_MS } }));
  }, []);
  return [heldName, hold];
}

const ONLY = 'only';

/** One item's name, held the same way as `usePendingNames`. */
export function usePendingName(saved: string): [shown: string, hold: (name: string) => void] {
  const savedById = useMemo(() => ({ [ONLY]: saved }), [saved]);
  const [heldName, holdById] = usePendingNames(savedById);
  const hold = useCallback((name: string) => holdById(ONLY, name), [holdById]);
  return [heldName(ONLY) ?? saved, hold];
}

/* A native input, not Astryx `TextInput`: the surrounding name slot IS the field
   container, and the library control paints a second bordered field inside it. */

const FIELD: React.CSSProperties = {
  width: '100%',
  minWidth: 0,
  background: 'transparent',
  border: 'none',
  outline: 'none',
  padding: 0,
  margin: 0,
  fontFamily: 'var(--font-family-body)',
  fontWeight: 'var(--font-weight-normal)',
  color: 'var(--color-text-primary)',
  caretColor: 'var(--color-text-primary)',
};

export interface RenameFieldProps {
  initialValue: string;
  label: string;
  testId: string;
  style?: React.CSSProperties;
  onKeyDown?: React.KeyboardEventHandler<HTMLInputElement>;
  /** Fires only for a non-empty trimmed name, different from the initial one, committed with Enter. */
  onCommit?: (name: string) => void;
  /** Escape, blur, or an empty or unchanged commit — the edit closes with no write. */
  onCancel?: () => void;
}

export function RenameField({
  initialValue,
  label,
  testId,
  style,
  onKeyDown,
  onCommit,
  onCancel,
}: RenameFieldProps): React.JSX.Element {
  const [draft, setDraft] = useState(initialValue);

  return (
    <input
      aria-label={label}
      value={draft}
      autoFocus
      onFocus={(event) => {
        event.currentTarget.select();
      }}
      style={style ? { ...FIELD, ...style } : FIELD}
      data-testid={testId}
      onChange={(event) => {
        setDraft(event.target.value);
      }}
      onKeyDown={(event) => {
        onKeyDown?.(event);
        if (event.defaultPrevented) return;
        if (event.key === 'Enter') {
          const name = draft.trim();
          if (name.length > 0 && name !== initialValue.trim()) onCommit?.(name);
          else onCancel?.();
        }
        if (event.key === 'Escape') onCancel?.();
      }}
      onBlur={() => {
        onCancel?.();
      }}
      // The slot sits inside click targets that open things — placing the caret
      // must not activate an ancestor.
      onClick={(event) => {
        event.stopPropagation();
      }}
      onPointerDown={(event) => {
        event.stopPropagation();
      }}
    />
  );
}
