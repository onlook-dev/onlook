import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { hostname, userInfo } from 'node:os';
import { join } from 'node:path';
import { systemExecutable } from '../env/platform.js';

/** A process waiting for connections on a loopback port, owned by the person running Onlook. */
export interface Listener {
  pid: number;
  /** A name a person can read: the app bundle, or the executable without a version for a name (`claude` from `…/claude/versions/2.1.337`). */
  name: string;
  /** The executable's path as the system knows it, never the process's own argv; empty where the system gives none. */
  executable: string;
  /** The address it listens on, to deliver to exactly that socket. */
  address: string;
  /** A Linux program in one of this user's running WSL distros, found where netstat shows no row: its pid is Linux's. */
  isWsl: boolean;
  /** The WSL distro it runs in; empty when it isn't a WSL program. */
  distro: string;
}

/** Why no listener was found, for the refusal log. */
type ListenerRefusal = 'no-row' | 'two-owners' | 'lookup-failed' | 'other-user' | 'no-wsl-match';

export interface NoListener {
  refused: ListenerRefusal;
}

export const isListener = (found: Listener | NoListener): found is Listener => !('refused' in found);

export type Run = (file: string, args: readonly string[]) => Promise<{ code: number; out: string } | undefined>;

/** Where a lookup runs: the platform, how a tool is run, and wsl.exe where Windows has it. */
export interface LookupSystem {
  platform: NodeJS.Platform;
  run: Run;
  wsl: string | undefined;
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

const run: Run = (file, args) => {
  return new Promise((resolve) => {
    execFile(file, [...args], { timeout: LOOKUP_TIMEOUT_MS, windowsHide: true, maxBuffer: 1024 * 1024 }, (error, stdout) => {
      if (error !== null && typeof error.code !== 'number') return resolve(undefined);
      resolve({ code: error === null ? 0 : (error.code as number), out: String(stdout) });
    });
  });
};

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

/**
 * `wsl.exe -l --running -q`: one distro a line, in UTF-8 or in UTF-16, which read as UTF-8 carries a NUL after each character
 * and turns a byte-order mark into two replacement characters. Anything that isn't a list of distro names is no list.
 */
export function parseDistros(out: string): string[] | undefined {
  const lines = out
    .replace(/^(?:\uFFFD\uFFFD|\uFEFF)/, '')
    .replace(/\0/g, '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '');
  return lines.every((line) => /^[\w.-]+$/.test(line)) ? lines : undefined;
}

/** `/proc/net/tcp` and `tcp6` print an address as 32-bit words in the kernel's byte order; these are the ones a connection to Windows' loopback can reach. */
const LOOPBACK = new Map([
  ['0100007F', '127.0.0.1'],
  ['00000000', '127.0.0.1'],
  ['00000000000000000000000001000000', '::1'],
  ['00000000000000000000000000000000', '::1'],
  ['0000000000000000FFFF00000100007F', '127.0.0.1'],
  ['0000000000000000FFFF000000000000', '127.0.0.1'],
]);
const PROC_NET_ROW = /^\s*\d+: ([0-9A-F]{8}|[0-9A-F]{32}):([0-9A-F]{4}) (?:[0-9A-F]{8}|[0-9A-F]{32}):[0-9A-F]{4} ([0-9A-F]{2}) [0-9A-F]{8}:[0-9A-F]{8} [0-9A-F]{2}:[0-9A-F]{8} [0-9A-F]{8} +\d+ +-?\d+ (\d+)(?: .*)?$/;
const LISTEN = '0A';

/** A loopback socket listening on the port, as the kernel lists it: which socket, and where it listens. */
export interface WslSocket {
  inode: number;
  address: string;
}

/**
 * The kernel's `/proc/net/tcp` and `tcp6`: fixed columns of hex and integers, with nothing a process names. Distros share one
 * network, so each lists every distro's sockets, by the same inode. A line that isn't a header or a whole row, or an inode
 * listed twice, is no answer.
 */
export function parseProcNet(out: string, port: number): WslSocket[] | undefined {
  const sockets: WslSocket[] = [];
  for (const line of out.split(/\r?\n/)) {
    if (line.trim() === '' || /^\s*sl\s/.test(line)) continue;
    const row = PROC_NET_ROW.exec(line);
    if (row === null) return undefined;
    const [, local = '', localPort = '', state, inode = ''] = row;
    const address = LOOPBACK.get(local);
    if (state !== LISTEN || address === undefined || Number.parseInt(localPort, 16) !== port) continue;
    if (!Number.isSafeInteger(Number(inode)) || sockets.some((socket) => socket.inode === Number(inode))) return undefined;
    sockets.push({ inode: Number(inode), address });
  }
  return sockets;
}

/** One process of the distro holding one of the sockets, from `/proc`: its real uid from `status`, and the file it runs. */
export interface WslHolder {
  inode: number;
  pid: number;
  uid: number;
  executable: string;
}

/** The holders script's lines, `<inode> <pid> <uid> <exe>`; any other line is no answer. */
export function parseHolders(out: string): WslHolder[] | undefined {
  const holders: WslHolder[] = [];
  for (const line of out.split(/\r?\n/)) {
    if (line === '') continue;
    const match = /^(\d+) (\d+) (\d+) (.*)$/.exec(line);
    const [inode, pid, uid] = [match?.[1], match?.[2], match?.[3]].map(Number);
    if (match === null || ![inode, pid, uid].every((value) => Number.isSafeInteger(value))) return undefined;
    holders.push({ inode: inode!, pid: pid!, uid: uid!, executable: match[4]!.trim() });
  }
  return holders;
}

/** Only integers enter the scripts, and what they print of a process is one line: `printf` expands no escapes, and newlines are cut from the path. */
const socketsScript = 'id -u && cat /proc/net/tcp && if [ -e /proc/net/tcp6 ]; then cat /proc/net/tcp6; fi';
const holdersScript = (inodes: readonly number[]): string =>
  `for i in ${inodes.map(String).join(' ')}; do find /proc/[0-9]*/fd -lname "socket:\\[$i\\]" 2>/dev/null | while IFS=/ read -r _ _ p _; do printf '%s %s %s %s\\n' "$i" "$p" "$(sed -n 's/^Uid:[[:space:]]*\\([0-9]*\\).*/\\1/p' /proc/$p/status)" "$(readlink /proc/$p/exe | tr -d '\\n')"; done; done; true`;

function isWindowsUser(owner: string): boolean {
  const [domain, user] = owner.includes('\\') ? (owner.split('\\', 2) as [string, string]) : ['', owner];
  const me = userInfo().username.toLowerCase();
  const domains = [hostname(), process.env['USERDOMAIN'] ?? '', process.env['COMPUTERNAME'] ?? ''].map((name) => name.toLowerCase()).filter((name) => name !== '');
  return user.toLowerCase() === me && (domain === '' || domains.includes(domain.toLowerCase()));
}

/**
 * A WSL listener answers on Windows' loopback in mirrored mode but has no netstat row. Only distros already running are asked,
 * so a lookup never starts one, and only this user's are listed. A distro that can't answer is skipped.
 */
async function wslListener(port: number, wsl: string, run: Run): Promise<Listener | ListenerRefusal> {
  const list = await run(wsl, ['-l', '--running', '-q']);
  if (list === undefined) return 'lookup-failed';
  const distros = list.code === 0 ? parseDistros(list.out) : undefined;
  if (distros === undefined || distros.length === 0) return 'no-row';
  const answers = await Promise.all(distros.map((distro) => run(wsl, ['-d', distro, '--exec', '/bin/sh', '-c', socketsScript])));
  const answering = distros.flatMap((distro, at) => {
    const [first = '', ...rest] = answers[at]?.code === 0 ? answers[at].out.split(/\r?\n/) : [];
    return /^\d+$/.test(first.trim()) ? [{ distro, defaultUid: Number(first.trim()), sockets: parseProcNet(rest.join('\n'), port) }] : [];
  });
  const sockets = new Map<number, WslSocket>();
  for (const answer of answering) {
    if (answer.sockets === undefined) return 'lookup-failed';
    for (const socket of answer.sockets) {
      if ((sockets.get(socket.inode)?.address ?? socket.address) !== socket.address) return 'lookup-failed';
      sockets.set(socket.inode, socket);
    }
  }
  if (sockets.size === 0) return 'no-wsl-match';
  const inodes = [...sockets.keys()];
  const found = await Promise.all(answering.map((answer) => run(wsl, ['-d', answer.distro, '--exec', '/bin/sh', '-c', holdersScript(inodes)])));
  const read = answering.map((answer, at) => {
    const out = found[at];
    return out?.code === 0 ? parseHolders(out.out)?.map((holder) => ({ ...holder, ...answer })) : [];
  });
  const holders = read.flatMap((each) => each ?? []);
  if (read.includes(undefined) || holders.some((holder) => !sockets.has(holder.inode))) return 'lookup-failed';
  if (inodes.some((inode) => !holders.some((holder) => holder.inode === inode))) return 'other-user';
  const holder = holders[0]!;
  if (holders.some((other) => other.distro !== holder.distro || other.pid !== holder.pid)) return 'two-owners';
  if (holder.uid !== holder.defaultUid) return 'other-user';
  if (!holder.executable.startsWith('/')) return 'lookup-failed';
  return { pid: holder.pid, name: readableName(holder.executable, ''), executable: holder.executable, address: sockets.get(holder.inode)!.address, isWsl: true, distro: holder.distro };
}

/** One process may hold the port; anything else is refused before tasklist runs, so a lookup is at most two processes. */
async function windowsListeners(port: number, system: LookupSystem): Promise<Seen[] | Listener | ListenerRefusal> {
  const netstat = await system.run(windowsTool('netstat'), ['-ano']);
  if (netstat === undefined || netstat.code !== 0) return 'lookup-failed';
  const rows = parseNetstat(netstat.out, port);
  const pid = rows[0]?.pid;
  if (pid === undefined) return system.wsl === undefined ? 'no-row' : wslListener(port, system.wsl, system.run);
  if (rows.some((row) => row.pid !== pid)) return 'two-owners';
  const task = await system.run(windowsTool('tasklist'), ['/V', '/FO', 'CSV', '/NH', '/FI', `PID eq ${String(pid)}`]);
  const owner = task === undefined ? undefined : parseTasklist(task.out);
  if (owner === undefined) return 'lookup-failed';
  return rows.map((row) => ({ pid, name: owner.name, isOwn: isWindowsUser(owner.user), address: row.address }));
}

async function unixListeners(port: number, run: Run): Promise<Seen[] | ListenerRefusal> {
  const uid = process.getuid?.();
  if (uid === undefined) return 'lookup-failed';
  const lsof = await run(lsofPath(), ['-nP', `-iTCP:${String(port)}`, '-sTCP:LISTEN', '-Fpcutn']);
  if (lsof === undefined || (lsof.code !== 0 && lsof.out.trim() !== '')) return 'lookup-failed';
  return parseLsof(lsof.out, port, uid);
}

/** The file the process runs, from the kernel's open text file: a process can set its own argv, not this. */
async function executableOf(pid: number, system: LookupSystem): Promise<string> {
  if (system.platform === 'win32') return '';
  const lsof = await system.run(lsofPath(), ['-a', '-p', String(pid), '-d', 'txt', '-Fn']);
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

/** The one process of this user listening on the port, or why not: the check fails closed, and lsof sees only this user's processes unless run as root. */
export async function findListener(port: number, system: LookupSystem): Promise<Listener | NoListener> {
  const seen = system.platform === 'win32' ? await windowsListeners(port, system) : await unixListeners(port, system.run);
  if (typeof seen === 'string') return { refused: seen };
  if (!Array.isArray(seen)) return seen;
  const first = seen[0];
  if (first === undefined) return { refused: 'no-row' };
  if (seen.some((socket) => !socket.isOwn)) return { refused: 'other-user' };
  if (seen.some((socket) => socket.pid !== first.pid)) return { refused: 'two-owners' };
  const executable = await executableOf(first.pid, system);
  return { pid: first.pid, name: readableName(executable, first.name), executable, address: first.address, isWsl: false, distro: '' };
}

function thisSystem(withWsl: boolean): LookupSystem {
  const wsl = process.platform === 'win32' && withWsl ? systemExecutable('wsl.exe') : undefined;
  return { platform: process.platform, run, wsl: wsl !== undefined && existsSync(wsl) ? wsl : undefined };
}

/** `withWsl: false` looks for a native process alone, where a WSL program could never be the answer. */
export function ownListener(port: number, options: { withWsl: boolean } = { withWsl: true }): Promise<Listener | NoListener> {
  if (!Number.isInteger(port) || port <= 0 || port > 65_535) return Promise.resolve({ refused: 'no-row' });
  return limited(() => findListener(port, thisSystem(options.withWsl)), { refused: 'lookup-failed' });
}
