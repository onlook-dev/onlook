import { createServer } from 'node:net';
import { probePort } from '../server/probe.js';
import { StarterFailure } from './failure.js';

// A range no framework defaults to, so the agent's own dev server never collides with the starter.
export const STARTER_PORT_RANGE = { first: 4700, last: 4799 } as const;

const FRAMEWORK_DEFAULTS: ReadonlySet<number> = new Set([3000, 5173, 8080, 4321, 8000]);

export function isFrameworkDefaultPort(port: number): boolean {
  return FRAMEWORK_DEFAULTS.has(port);
}

const heldPorts = new Map<number, object>();

/** A port Onlook has handed to a server it is starting, until that server's owner releases it. */
export function holdPort(port: number, owner: object): boolean {
  const held = heldPorts.get(port);
  if (held !== undefined && held !== owner) return false;
  heldPorts.set(port, owner);
  return true;
}

export function releasePort(port: number, owner: object): void {
  if (heldPorts.get(port) === owner) heldPorts.delete(port);
}

export function releasePorts(owner: object): void {
  for (const [port, held] of heldPorts) if (held === owner) heldPorts.delete(port);
}

export function isPortHeld(port: number): boolean {
  return heldPorts.has(port);
}

function bindsOnLoopback(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = createServer();
    server.unref();
    server.once('error', () => resolve(false));
    server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)));
  });
}

/** macOS lets 127.0.0.1 bind while another server listens on [::1], so a bind alone is not proof. */
export async function isPortFree(port: number): Promise<boolean> {
  if (isPortHeld(port)) return false;
  if (await probePort(port, { timeoutMs: 300 })) return false;
  return bindsOnLoopback(port);
}

export async function pickStarterPort(
  preferred?: number,
  isFree: (port: number) => Promise<boolean> = isPortFree,
): Promise<number> {
  for (const port of starterPortCandidates(preferred)) {
    if (await isFree(port)) return port;
  }
  throw new StarterFailure('no_free_port',
    `no free port between ${STARTER_PORT_RANGE.first} and ${STARTER_PORT_RANGE.last}`,
  );
}

export function* starterPortCandidates(preferred?: number): Generator<number> {
  if (
    preferred !== undefined &&
    Number.isInteger(preferred) &&
    preferred > 0 &&
    !isFrameworkDefaultPort(preferred)
  ) yield preferred;
  for (let port = STARTER_PORT_RANGE.first; port <= STARTER_PORT_RANGE.last; port += 1) {
    if (!isFrameworkDefaultPort(port)) yield port;
  }
}
