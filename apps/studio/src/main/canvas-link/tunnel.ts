import { startChild } from '../env/child.js';
import type { Env } from '../env/shell-env.js';

export interface Tunnel {
  url: string;
  close(): void;
}

const ADDRESS = /https:\/\/(?!api\.)[a-z0-9-]+\.trycloudflare\.com/;
const CONNECTED = 'Registered tunnel connection';
const START_MS = 45_000;

function argumentsFor(origin: string): string[] {
  const local = new URL(origin);
  const host = local.host;
  // These name this computer to a dev server, but cloudflared can't look them up.
  if (local.hostname === '0.0.0.0' || local.hostname.endsWith('.localhost')) local.hostname = 'localhost';
  return [
    'tunnel', '--no-autoupdate', '--url', local.origin,
    // Dev servers refuse a Host they don't know, which the tunnel's own name would be.
    '--http-host-header', host,
    ...(local.protocol === 'https:' ? ['--no-tls-verify'] : []),
  ];
}

export interface TunnelOptions {
  env: Env;
  signal: AbortSignal;
  start?: typeof startChild;
}

/** A Cloudflare quick tunnel to one local origin, open until `close`. */
export function openTunnel(executable: string, origin: string, { env, signal, start = startChild }: TunnelOptions): Promise<Tunnel> {
  signal.throwIfAborted();
  const child = start(executable, argumentsFor(origin), { env, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
  const close = (): void => { child.kill(); };
  signal.addEventListener('abort', close, { once: true });

  const { promise, resolve, reject } = Promise.withResolvers<Tunnel>();
  let heard = '';
  let settled = false;
  const settle = (result: Tunnel | Error): void => {
    if (settled) return;
    settled = true;
    heard = '';
    clearTimeout(timer);
    if (result instanceof Error) {
      close();
      reject(result);
    } else resolve(result);
  };
  const timer = setTimeout(() => settle(new Error('the tunnel did not connect in time')), START_MS);
  child.stderr?.setEncoding('utf8');
  // Read to the end of the process's life: an undrained pipe would stall it.
  child.stderr?.on('data', (chunk: string) => {
    if (settled) return;
    heard += chunk;
    const url = ADDRESS.exec(heard)?.[0];
    // The address is printed before anything answers on it.
    if (url !== undefined && heard.includes(CONNECTED)) settle({ url, close });
  });
  child.once('error', (error) => settle(error));
  child.once('exit', () => settle(new Error('cloudflared stopped before the tunnel connected')));
  return promise;
}
