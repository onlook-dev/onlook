const shownIn = new Set<number>();

/** A Tab's renderer says whether its Settings modal is open. */
export function noteSettingsShown(contentsId: number, isOpen: boolean): void {
  if (isOpen) shownIn.add(contentsId);
  else shownIn.delete(contentsId);
}

export function settingsShownIn(contentsId: number): boolean {
  return shownIn.has(contentsId);
}
