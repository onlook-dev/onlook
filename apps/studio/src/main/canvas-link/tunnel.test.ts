import { describe, expect, it } from 'bun:test';
import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { openTunnel, type TunnelOptions } from './tunnel.js';

type Start = NonNullable<TunnelOptions['start']>;

function cloudflared() {
  const stderr = new PassThrough();
  const seen = { args: [] as readonly string[], kills: 0 };
  const child = Object.assign(new EventEmitter(), { stderr, kill: () => { seen.kills += 1; return true; } }) as unknown as ChildProcess;
  const start = ((_bin: string, args: readonly string[]): ChildProcess => {
    seen.args = args;
    return child;
  }) as Start;
  const say = async (line: string): Promise<void> => {
    stderr.write(`${line}\n`);
    await new Promise(setImmediate);
  };
  return { seen, child, start, say };
}

const options = (start: Start, signal = new AbortController().signal): TunnelOptions => ({ env: {}, signal, start });

describe('a quick tunnel', () => {
  it('answers with its address only once a connection is registered', async () => {
    const process = cloudflared();
    let url: string | undefined;
    const opening = openTunnel('cloudflared', 'http://localhost:5173', options(process.start)).then((tunnel) => { url = tunnel.url; return tunnel; });

    await process.say('INF |  https://quiet-hill-lamp.trycloudflare.com  |');
    expect(url).toBeUndefined();
    await process.say('INF Registered tunnel connection connIndex=0');
    const tunnel = await opening;
    expect(url).toBe('https://quiet-hill-lamp.trycloudflare.com');
    expect(process.seen.args).toContain('localhost:5173');
    expect(process.seen.kills).toBe(0);
    tunnel.close();
    expect(process.seen.kills).toBe(1);
  });

  it('keeps the Host a dev server knows while connecting to a name that resolves', async () => {
    const process = cloudflared();
    const opening = openTunnel('cloudflared', 'https://shop.localhost:3000', options(process.start));
    await process.say('https://a-b.trycloudflare.com\nRegistered tunnel connection');
    await opening;
    expect(process.seen.args.join(' ')).toContain('--url https://localhost:3000 --http-host-header shop.localhost:3000 --no-tls-verify');
  });

  it('fails when the process gives up, and never takes the service’s own address for the tunnel', async () => {
    const process = cloudflared();
    const opening = openTunnel('cloudflared', 'http://localhost:1', options(process.start));
    await process.say('ERR failed to request quick Tunnel: Post "https://api.trycloudflare.com/tunnel"\nRegistered tunnel connection');
    process.child.emit('exit', 1);
    await expect(opening).rejects.toThrow('stopped before');
  });

  it('is killed when sharing is abandoned before it connected', async () => {
    const process = cloudflared();
    const abandon = new AbortController();
    const opening = openTunnel('cloudflared', 'http://localhost:1', options(process.start, abandon.signal));
    abandon.abort();
    process.child.emit('exit', null);
    await expect(opening).rejects.toThrow();
    expect(process.seen.kills).toBeGreaterThan(0);
  });
});
