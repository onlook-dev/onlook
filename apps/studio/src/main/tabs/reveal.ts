export interface RevealFacts {
  ready: boolean;
  /** Home has no rails, and is no worse bare. */
  isParked: boolean;
}

/** Having a spare is not the test: one promoted before its own paint shows the same bare ground (ONL-2318). */
export function revealsOnPaint(facts: RevealFacts): boolean {
  return facts.isParked && !facts.ready;
}
