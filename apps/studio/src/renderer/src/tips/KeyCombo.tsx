import { comboCaps, type ComboStyle } from '../shortcuts/combo.js';

/** `Kbd` notation drawn as the guide's own key caps. */
export function KeyCombo({ keys, style }: { keys: string; style: ComboStyle }): React.JSX.Element {
  return (
    <span>
      {comboCaps(keys, style).map((part, i) => (
        <kbd key={`${part}-${i}`} className="tips-kbd">
          {part}
        </kbd>
      ))}
    </span>
  );
}
