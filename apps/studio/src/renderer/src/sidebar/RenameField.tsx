import { useRef, useState } from 'react';

import { DESIGN_LEADING_12 } from '../panels/rowGeometry.js';

/** Sized to sit exactly where the row's 12px label does. */
const RENAME_INPUT_STYLE: React.CSSProperties = {
  flex: '1 1 0',
  minWidth: 0,
  background: 'transparent',
  border: 'none',
  outline: 'none',
  padding: 0,
  margin: 0,
  color: 'var(--color-text-primary)',
  font: 'inherit',
  fontSize: 'var(--font-size-sm)',
  lineHeight: DESIGN_LEADING_12,
  caretColor: 'var(--color-text-primary)',
};

/** Enter commits the draft, Escape abandons it, and every other key belongs to the caret. */
export function renameFieldAction(key: string): 'commit' | 'cancel' | null {
  if (key === 'Enter') return 'commit';
  if (key === 'Escape') return 'cancel';
  return null;
}

export interface RenameFieldProps {
  label: string;
  name: string;
  testId: string;
  /** Enter on an empty field: a Page or Section keeps the name it had, while a Design commits the empty name for its row to resolve, a Frame to its address (ONL-3453). */
  emptyName: 'cancels' | 'commits';
  onCommit: (name: string) => void;
  onCancel: () => void;
}

export function RenameField({
  label,
  name,
  testId,
  emptyName,
  onCommit,
  onCancel,
}: RenameFieldProps): React.JSX.Element {
  const [draft, setDraft] = useState(name);
  const phase = useRef<'editing' | 'closed'>('editing');
  const finish = (action: 'commit' | 'cancel'): void => {
    if (phase.current !== 'editing') return;
    phase.current = 'closed';
    const next = draft.trim();
    if (action === 'commit' && (next.length > 0 || emptyName === 'commits')) onCommit(next);
    else onCancel();
  };
  return (
    <input
      aria-label={label}
      value={draft}
      autoFocus
      // The whole name pre-selected: typing replaces, arrows refine.
      onFocus={(event) => {
        event.currentTarget.select();
      }}
      onChange={(event) => {
        setDraft(event.target.value);
      }}
      onKeyDown={(event) => {
        const action = renameFieldAction(event.key);
        if (action !== null) finish(action);
      }}
      onBlur={() => finish('cancel')}
      data-testid={testId}
      style={RENAME_INPUT_STYLE}
    />
  );
}
