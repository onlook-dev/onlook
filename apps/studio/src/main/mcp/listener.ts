import { execFile } from 'node:child_process';
import { hostname, userInfo } from 'node:os';
import { join } from 'node:path';

/** A process waiting for connections on a loopback port, owned by the person running Onlook. */
export interface Listener {
  pid: number;
  /** A name a person can read: the app bundle, or the executable without a version for a name (`claude` from `…/claude/versions/2.1.337`). */
  name: string;
  /** The executable's path as the system knows it, never the process's own argv; empty where the system gives none. */
  executable: string;
  /** The address it listens on, to deliver to exactly that socket. */
  address: string;
}

const LOOKUP_TIMEOUT_MS = 3_000;
const MAX_LOOKUPS = 4;
const MAX_QUEUED = 16;

/** By full path where the system keeps them, so a packaged app's short PATH can't hide them. */
const lsofPath = (): string => (process.platform === 'darwin' ? '/usr/sbin/lsof' : 'lsof');
const windowsTool = (name: 'netstat' | 'tasklist'): string => {
  const root = process.env['SystemRoot'];
  return root === undefined || root === '' ? name : join(root, 'System32', `${name}.exe`);
};

function run(file: string, args: readonly string[]): Promise<{ code: number; out: string } | undefined> {
  return new Promise((resolve) => {
    execFile(file, [...args], { timeout: LOOKUP_TIMEOUT_MS, windowsHide: true, maxBuffer: 1024 * 1024 }, (error, stdout) => {
      if (error !== null && typeof error.code !== 'number') return resolve(undefined);
      resolve({ code: error === null ? 0 : (error.code as number), out: String(stdout) });
    });
  });
}

interface Seen {
  pid: number;
  name: string;
  isOwn: boolean;
  address: string;
}

const ANY: Record<string, string> = { IPv4: '127.0.0.1', IPv6: '::1' };

/** `lsof -F pcutn` output: a `p` line per process, then `c` and `u`, then `t` and `n` per socket. */
export function parseLsof(out: string, port: number, uid: number): Seen[] {
  const seen: Seen[] = [];
  let pid = 0;
  let name = '';
  let owner = -1;
  let type = '';
  for (const line of out.split('\n')) {
    const value = line.slice(1);
    switch (line[0]) {
      case 'p':
        pid = Number(value);
        break;
      case 'c':
        name = value;
        break;
      case 'u':
        owner = Number(value);
        break;
      case 't':
        type = value;
        break;
      case 'n': {
        const at = value.lastIndexOf(':');
        if (Number(value.slice(at + 1)) !== port) break;
        const host = value.slice(0, at).replace(/^\[|\]$/g, '');
        seen.push({ pid, name, isOwn: owner === uid, address: host === '*' ? (ANY[type] ?? '127.0.0.1') : host });
        break;
      }
    }
  }
  return seen;
}

/** `netstat -ano` rows listening on the port: a listening socket is the one whose remote end is all zeros, whatever language the state column is in. */
export function parseNetstat(out: string, port: number): { pid: number; address: string }[] {
  const rows: { pid: number; address: string }[] = [];
  for (const line of out.split(/\r?\n/)) {
    const cols = line.trim().split(/\s+/);
    if (cols[0] !== 'TCP' || cols.length < 5) continue;
    const local = cols[1] ?? '';
    const remote = cols[2] ?? '';
    if (remote !== '0.0.0.0:0' && remote !== '[::]:0') continue;
    const at = local.lastIndexOf(':');
    if (Number(local.slice(at + 1)) !== port) continue;
    const host = local.slice(0, at).replace(/^\[|\]$/g, '');
    rows.push({ pid: Number(cols[cols.length - 1]), address: host === '0.0.0.0' ? '127.0.0.1' : host === '::' ? '::1' : host });
  }
  return rows;
}

/** `tasklist /V /FO CSV /NH` for one process: image name first, user name seventh. */
export function parseTasklist(out: string): { name: string; user: string } | undefined {
  const cells = [...(out.trim().split(/\r?\n/)[0] ?? '').matchAll(/"((?:[^"]|"")*)"/g)].map((match) => (match[1] ?? '').replaceAll('""', '"'));
  const name = cells[0];
  const user = cells[6];
  return name === undefined || user === undefined ? undefined : { name: name.replace(/\.exe$/i, ''), user };
}

function isWindowsUser(owner: string): boolean {
  const [domain, user] = owner.includes('\\') ? (owner.split('\\', 2) as [string, string]) : ['', owner];
  const me = userInfo().username.toLowerCase();
  const domains = [hostname(), process.env['USERDOMAIN'] ?? '', process.env['COMPUTERNAME'] ?? ''].map((name) => name.toLowerCase()).filter((name) => name !== '');
  return user.toLowerCase() === me && (domain === '' || domains.includes(domain.toLowerCase()));
}

/** One process may hold the port; anything else is refused before tasklist runs, so a lookup is at most two processes. */
async function windowsListeners(port: number): Promise<Seen[] | undefined> {
  const netstat = await run(windowsTool('netstat'), ['-ano']);
  if (netstat === undefined || netstat.code !== 0) return undefined;
  const rows = parseNetstat(netstat.out, port);
  const pid = rows[0]?.pid;
  if (pid === undefined) return [];
  if (rows.some((row) => row.pid !== pid)) return undefined;
  const task = await run(windowsTool('tasklist'), ['/V', '/FO', 'CSV', '/NH', '/FI', `PID eq ${String(pid)}`]);
  const owner = task === undefined ? undefined : parseTasklist(task.out);
  return rows.map((row) => ({ pid, name: owner?.name ?? '', isOwn: owner !== undefined && isWindowsUser(owner.user), address: row.address }));
}

async function unixListeners(port: number): Promise<Seen[] | undefined> {
  const uid = process.getuid?.();
  if (uid === undefined) return undefined;
  const lsof = await run(lsofPath(), ['-nP', `-iTCP:${String(port)}`, '-sTCP:LISTEN', '-Fpcutn']);
  if (lsof === undefined || (lsof.code !== 0 && lsof.out.trim() !== '')) return undefined;
  return parseLsof(lsof.out, port, uid);
}

/** The file the process runs, from the kernel's open text file: a process can set its own argv, not this. */
async function executableOf(pid: number): Promise<string> {
  if (process.platform === 'win32') return '';
  const lsof = await run(lsofPath(), ['-a', '-p', String(pid), '-d', 'txt', '-Fn']);
  return lsof?.out.split('\n').find((line) => line.startsWith('n'))?.slice(1) ?? '';
}

const UNSHOWABLE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;
const isVersion = (part: string): boolean => /^v?\d+(?:\.\d+)+(?:[-+.][\w.-]*)?$/.test(part);

/** `Docker` for `/Applications/Docker.app/Contents/MacOS/com.docker.backend`, `claude` for `…/claude/versions/2.1.337`, else the file's own name. */
export function readableName(executable: string, fallback: string): string {
  const parts = executable.split(/[\\/]/).filter((part) => part !== '');
  const macOS = parts.length >= 3 && parts[parts.length - 2] === 'MacOS' && parts[parts.length - 3] === 'Contents' ? parts[parts.length - 4] : undefined;
  const named = macOS?.endsWith('.app') === true ? macOS.slice(0, -'.app'.length) : [...parts].reverse().find((part) => !isVersion(part) && part.toLowerCase() !== 'versions');
  const clean = (name: string): string => name.replace(/\.exe$/i, '').replace(UNSHOWABLE, '').trim().slice(0, 60);
  return clean(named ?? '') || clean(fallback);
}

/** At most `max` lookups run at once and `queue` wait; past that a lookup answers `none`, so a flood of sign-ins can't start a process each. */
export function lookupLimiter(max: number, queue: number): <T>(lookup: () => Promise<T>, none: T) => Promise<T> {
  let active = 0;
  const waiting: (() => void)[] = [];
  return async (lookup, none) => {
    if (active < max) active += 1;
    else if (waiting.length < queue) await new Promise<void>((resolve) => waiting.push(resolve));
    else return none;
    try {
      return await lookup();
    } finally {
      const next = waiting.shift();
      if (next === undefined) active -= 1;
      else next();
    }
  };
}

const limited = lookupLimiter(MAX_LOOKUPS, MAX_QUEUED);

/**
 * The process of this user listening on the port, or undefined: none, one of another user's sharing it,
 * or no way to look on this system (the check fails closed). lsof sees only this user's processes unless run as root.
 */
export function ownListener(port: number): Promise<Listener | undefined> {
  if (!Number.isInteger(port) || port <= 0 || port > 65_535) return Promise.resolve(undefined);
  return limited(async () => {
    const seen = process.platform === 'win32' ? await windowsListeners(port) : await unixListeners(port);
    if (seen === undefined || seen.length === 0 || seen.some((socket) => !socket.isOwn)) return undefined;
    const first = seen[0]!;
    if (seen.some((socket) => socket.pid !== first.pid)) return undefined;
    const executable = await executableOf(first.pid);
    return { pid: first.pid, name: readableName(executable, first.name), executable, address: first.address };
  }, undefined);
}
