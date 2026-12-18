import type { StarterChildLike, StarterFork } from './runner.js';
import { EventEmitter } from 'node:events';
import { runChildOutput, signalGroup, startChild } from '../env/child.js';
import { starterPortCandidates } from './port.js';

const CHECK_PORTS = `import { createServer } from 'node:net';
const occupied = [];
for (const port of process.argv.slice(1).map(Number)) {
  const inUse = await new Promise((resolve) => {
    const server = createServer((socket) => socket.destroy());
    server.once('error', (error) => resolve(error.code === 'EADDRINUSE'));
    server.listen(port, '127.0.0.1', () => server.close(() => resolve(false)));
  });
  if (inUse) occupied.push(port);
}
process.stdout.write(JSON.stringify(occupied));`;

export async function occupiedWslStarterPorts(cwd: string, preferred: number | undefined, signal: AbortSignal, run = runChildOutput): Promise<ReadonlySet<number>> {
  const candidates = new Set(starterPortCandidates(preferred));
  const { stdout } = await run('node', ['--input-type=module', '-e', CHECK_PORTS, '--', ...Array.from(candidates, String)], {
    cwd, signal, timeout: 3_000, killSignal: 'SIGKILL', maxBuffer: 64 * 1024,
    env: { SystemRoot: process.env['SystemRoot'] },
  });
  const occupied: unknown = JSON.parse(stdout);
  if (!Array.isArray(occupied) || occupied.some((port: unknown) => typeof port !== 'number' || !candidates.has(port))) {
    throw new Error('Invalid starter port check response');
  }
  return new Set<number>(occupied);
}

const BOOTSTRAP = `import { createInterface } from 'node:readline';
import { EventEmitter } from 'node:events';
import { pathToFileURL } from 'node:url';
const channel = new EventEmitter();
process.parentPort = channel;
process.env.STARTER_PARENT_PID = String(process.ppid);
createInterface({ input: process.stdin }).on('line', (line) => {
  try {
    const data = JSON.parse(line);
    channel.emit('message', { data });
  } catch {}
});
process.stdin.on('end', () => process.exit(3));
await import(pathToFileURL(process.argv[1]).href);`;

export function forkWslStarter(modulePath: string, options: Parameters<StarterFork>[1], launch = startChild): StarterChildLike {
  const child = launch('node', ['--input-type=module', '-e', BOOTSTRAP, modulePath], { cwd: options.cwd, env: options.env, stdio: ['pipe', 'pipe', 'pipe'] });
  const events = new EventEmitter();
  let ended = false;
  const exit = (code: number): void => {
    if (ended) return;
    ended = true;
    events.emit('exit', code);
  };
  child.once('error', () => exit(1));
  child.once('exit', (code) => exit(code ?? 1));
  child.once('spawn', () => events.emit('spawn'));
  child.stdin?.on('error', () => {});
  return {
    runtime: 'wsl',
    get pid() { return child.pid; },
    stdout: child.stdout,
    stderr: child.stderr,
    on(event, listener) {
      events.on(event, listener);
      return this;
    },
    kill() { signalGroup(child, 'SIGKILL', 'signal-child'); return true; },
    postMessage(message) { child.stdin?.write(`${JSON.stringify(message)}\n`); },
  };
}
