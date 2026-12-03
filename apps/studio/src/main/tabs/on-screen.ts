export interface OnScreenFacts {
  isActive: boolean;
  isWindowFocused: boolean;
  isPinned: boolean;
}

/** In front of the person: the active tab of the focused window. A visible but unfocused window does not count (ONL-2960). */
export function tabOnScreen({ isActive, isWindowFocused, isPinned }: OnScreenFacts): boolean {
  return isPinned || (isActive && isWindowFocused);
}

/** Drawn by the window: the active tab, focused or not. An unfocused window still shows its tab, so work the person can see keys off this, not `tabOnScreen` (ONL-3440). */
export function tabShown({ isActive, isPinned }: Omit<OnScreenFacts, 'isWindowFocused'>): boolean {
  return isPinned || isActive;
}
