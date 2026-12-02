import { useState } from 'react';

/** A hover seen under one set of tabs, or before the window lost focus, is dropped: neither change sends a mouseleave. */
export function useStripHover(stripKey: string, isWindowFocused = true): readonly [string | undefined, (id: string | undefined) => void] {
  const [hover, setHover] = useState<{ stripKey: string; id?: string }>({ stripKey });
  if (hover.stripKey !== stripKey) setHover({ stripKey });
  if (!isWindowFocused && hover.id !== undefined) setHover({ stripKey });
  const set = (id: string | undefined): void => setHover(id === undefined ? { stripKey } : { stripKey, id });
  return [hover.stripKey === stripKey ? hover.id : undefined, set];
}
