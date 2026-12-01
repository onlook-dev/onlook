import { useCallback, useEffect, useMemo, useState } from 'react';

export const PENDING_NAME_MS = 3000;

type Held = Readonly<Record<string, { name: string; until: number }>>;

function without(held: Held, ids: readonly string[]): Held {
  if (ids.length === 0) return held;
  const next = { ...held };
  for (const id of ids) delete next[id];
  return next;
}

/** Committed names shown at once, each handed back when its saved name catches up, its item goes, or the rename never lands. */
export function usePendingNames(
  saved: Readonly<Record<string, string>>,
): [heldName: (id: string) => string | undefined, hold: (id: string, name: string) => void] {
  const [held, setHeld] = useState<Held>({});
  useEffect(() => {
    const ids = Object.keys(held);
    if (ids.length === 0) return;
    const now = Date.now();
    const settled = ids.filter((id) => {
      const current = saved[id];
      return current === undefined || current.trim() === held[id]!.name.trim() || now >= held[id]!.until;
    });
    if (settled.length > 0) {
      setHeld((latest) => without(latest, settled));
      return;
    }
    const soonest = Math.min(...ids.map((id) => held[id]!.until));
    const timer = setTimeout(() => {
      const at = Date.now();
      setHeld((latest) => without(latest, Object.keys(latest).filter((id) => latest[id]!.until <= at)));
    }, Math.max(0, soonest - now));
    return () => clearTimeout(timer);
  }, [held, saved]);
  const heldName = useCallback((id: string) => held[id]?.name, [held]);
  const hold = useCallback((id: string, name: string) => {
    setHeld((latest) => ({ ...latest, [id]: { name, until: Date.now() + PENDING_NAME_MS } }));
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
  /** Fires only for a non-empty trimmed name committed with Enter. */
  onCommit?: (name: string) => void;
  /** Escape, blur, or an empty commit — the edit closes with no write. */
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
          if (name.length > 0) onCommit?.(name);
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
