/**
 * One capture per Frame at a time, cancellable. A leaf: both the IPC service and the Project
 * teardown reach it without either importing the other.
 */

const flights = new Map<string, AbortController>();

function key(cwd: string, frameId: string): string {
  return `${cwd}\u0000${frameId}`;
}

/** False when that Frame already has a capture running. */
export function beginFlight(cwd: string, frameId: string): AbortController | null {
  const id = key(cwd, frameId);
  if (flights.has(id)) return null;
  const controller = new AbortController();
  flights.set(id, controller);
  return controller;
}

export function endFlight(cwd: string, frameId: string): void {
  flights.delete(key(cwd, frameId));
}

export function isBusy(cwd: string, frameId: string): boolean {
  return flights.has(key(cwd, frameId));
}

export function cancelFlight(cwd: string, frameId: string): void {
  flights.get(key(cwd, frameId))?.abort();
}

/** Stops every capture running for a Project, as closing it does. */
export function cancelFlightsFor(cwd: string): void {
  for (const [id, controller] of flights) {
    if (id.startsWith(`${cwd}\u0000`)) controller.abort();
  }
}

export function resetFlightsForTesting(): void {
  for (const controller of flights.values()) controller.abort();
  flights.clear();
}
