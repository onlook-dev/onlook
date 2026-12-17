import { describe, expect, test } from 'bun:test';
import { realpathSync } from 'node:fs';
import { hostname, userInfo } from 'node:os';
import { createServer, type Server } from 'node:http';
import { findListener, lookupLimiter, ownListener, parseDistros, parseHolders, parseLsof, parseNetstat, parseProcNet, parseTasklist, readableName, type LookupSystem, type Run } from './listener.js';

async function listening(host: string): Promise<{ server: Server; port: number }> {
  const server = createServer((_req, res) => res.end());
  await new Promise<void>((resolve) => server.listen(0, host, resolve));
  return { server, port: (server.address() as { port: number }).port };
}

describe('what lsof says', () => {
  test('names each socket on the port with its process, owner and address', () => {
    const out = 'p95130\ncnode\nu501\nf12\ntIPv4\nn127.0.0.1:60944\nf13\ntIPv6\nn*:60944\np88\ncsshd\nu0\nf3\ntIPv4\nn*:6094\n';
    expect(parseLsof(out, 60944, 501)).toEqual([
      { pid: 95130, name: 'node', isOwn: true, address: '127.0.0.1' },
      { pid: 95130, name: 'node', isOwn: true, address: '::1' },
    ]);
    expect(parseLsof('p7\ncroot-thing\nu0\nf4\ntIPv4\nn[::1]:80\n', 80, 501)).toEqual([{ pid: 7, name: 'root-thing', isOwn: false, address: '::1' }]);
  });
});

describe('what Windows says', () => {
  const netstat = [
    '',
    'Active Connections',
    '',
    '  Proto  Local Address          Foreign Address        State           PID',
    '  TCP    0.0.0.0:135            0.0.0.0:0              LISTENING       1984',
    '  TCP    127.0.0.1:5555         0.0.0.0:0              ABHÖREN         7300',
    '  TCP    127.0.0.1:5555         127.0.0.1:50122        ESTABLISHED     7300',
    '  TCP    [::1]:5555             [::]:0                 LISTENING       7300',
    '  UDP    0.0.0.0:5555           *:*                                    44',
  ].join('\r\n');

  test('netstat’s listening sockets are read by their all-zero remote end, in any language', () => {
    expect(parseNetstat(netstat, 5555)).toEqual([
      { pid: 7300, address: '127.0.0.1' },
      { pid: 7300, address: '::1' },
    ]);
    expect(parseNetstat(netstat, 135)).toEqual([{ pid: 1984, address: '127.0.0.1' }]);
  });

  test('tasklist gives the image without .exe and the owner', () => {
    expect(parseTasklist('"claude.exe","7300","Console","1","8,112 K","Running","DESKTOP-BSKS1NT\\Joel","0:00:00","N/A"\r\n')).toEqual({ name: 'claude', user: 'DESKTOP-BSKS1NT\\Joel' });
    expect(parseTasklist('INFO: No tasks are running which match the specified criteria.\r\n')).toBeUndefined();
  });
});

describe.if(process.platform === 'darwin')('this Mac', () => {
  test('finds this process listening on a loopback port, and nothing on a closed one', async () => {
    const { server, port } = await listening('127.0.0.1');
    try {
      const found = await ownListener(port);
      const executable = realpathSync(process.execPath);
      expect(found).toEqual({ pid: process.pid, address: '127.0.0.1', executable, name: readableName(executable, ''), isWsl: false, distro: '' });
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
    expect(await ownListener(port)).toEqual({ refused: 'no-row' });
  });
});

/** UTF-16LE with its byte-order mark, as Node reads it into a UTF-8 string. */
const utf16 = (text: string): string => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]).toString('utf8');
const NETSTAT_HEAD = 'Active Connections\r\n\r\n  Proto  Local Address          Foreign Address        State           PID\r\n  TCP    0.0.0.0:135            0.0.0.0:0              LISTENING       1984\r\n';
const PORT = 5555;
const TCP_HEAD = '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode';
const TCP6_HEAD = '  sl  local_address                         remote_address                        st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode';
const V4_LOOPBACK = '0100007F';
const V6_LOOPBACK = '00000000000000000000000001000000';
const V6_ANY = '00000000000000000000000000000000';
/** A listening row as the kernel prints it, measured on WSL 2 (Ubuntu 22.04). */
const ROW = (local: string, port: number, inode: number, uid = 1000): string =>
  `   3: ${local}:${port.toString(16).toUpperCase().padStart(4, '0')} ${local.length === 8 ? '00000000' : V6_ANY}:0000 0A 00000000:00000000 00:00000000 00000000 ${String(uid).padStart(5)}        0 ${String(inode)} 1 0000000000000000 100 0 0 10 0                   `;
const ME = `"claude.exe","7300","Console","1","8,112 K","Running","${hostname()}\\${userInfo().username}","0:00:00","N/A"\r\n`;

/** Answers each tool by its name and arguments, and records every call. */
function system(platform: NodeJS.Platform, answers: Record<string, string | undefined>, hasWsl = true): LookupSystem & { calls: string[] } {
  const calls: string[] = [];
  const run: Run = (file, args) => {
    const script = args.at(-1) ?? '';
    const named = args.includes('-c') ? [...args.slice(0, -4), script.includes('/proc/net/tcp') ? 'sockets' : `holders ${/^for i in ([\d ]+); do /.exec(script)?.[1] ?? script}`] : args;
    const call = [file.split(/[\\/]/).pop()?.replace(/\.exe$/, ''), ...named].join(' ');
    calls.push(call);
    const out = answers[call];
    return Promise.resolve(out === undefined ? { code: 1, out: '' } : { code: 0, out });
  };
  return { platform, run, wsl: hasWsl ? 'C:\\Windows\\System32\\wsl.exe' : undefined, calls };
}

describe('what WSL says', () => {
  test('the running distros, read from UTF-16 or UTF-8, and nothing from text that isn’t a list', () => {
    expect(parseDistros(utf16('Ubuntu-24.04\r\ndocker-desktop\r\n'))).toEqual(['Ubuntu-24.04', 'docker-desktop']);
    expect(parseDistros('Debian\n')).toEqual(['Debian']);
    expect(parseDistros('')).toEqual([]);
    expect(parseDistros(utf16('Windows Subsystem for Linux has no installed distributions.\r\n'))).toBeUndefined();
  });

  test('the kernel’s listening loopback sockets on the port, by inode; a socket elsewhere or not listening is no one’s concern', () => {
    const out = [
      ROW(V4_LOOPBACK, PORT, 41),
      ROW(V6_ANY, PORT, 42, 0),
      ROW(V6_LOOPBACK, PORT, 43, 33),
      ROW('0401A8C0', PORT, 44),
      ROW(V4_LOOPBACK, PORT + 1, 45),
      ROW(V4_LOOPBACK, PORT, 46).replace(' 0A ', ' 01 '),
      ROW('0000000000000000FFFF00000100007F', PORT, 47),
    ].join('\n');
    expect(parseProcNet(`${TCP_HEAD}\n${TCP6_HEAD}\n${out}\n`, PORT)).toEqual([
      { inode: 41, address: '127.0.0.1' },
      { inode: 42, address: '::1' },
      { inode: 43, address: '::1' },
      { inode: 47, address: '127.0.0.1' },
    ]);
  });

  test('a line that isn’t a whole row, or an inode listed twice, is no answer', () => {
    expect(parseProcNet(`${ROW(V4_LOOPBACK, PORT, 41)}\n${ROW(V6_LOOPBACK, PORT, 41)}\n`, PORT)).toBeUndefined();
    expect(parseProcNet(`${ROW(V4_LOOPBACK, PORT, 41)}\nLISTEN 0 511 [::1]:${String(PORT)} [::]:* uid:33 ino:43 sk:2 cgroup:/x ino:41 sk:1 <->\n`, PORT)).toBeUndefined();
    expect(parseProcNet(`${ROW(V4_LOOPBACK, PORT, 41).slice(0, 40)}\n`, PORT)).toBeUndefined();
  });

  test('a holder is the inode, pid, real uid and the file it runs, one line each; any other line is no answer', () => {
    expect(parseHolders('41 812 1000 /usr/bin/python3.12\n42 9 0 \n')).toEqual([
      { inode: 41, pid: 812, uid: 1000, executable: '/usr/bin/python3.12' },
      { inode: 42, pid: 9, uid: 0, executable: '' },
    ]);
    expect(parseHolders('41 812 1000 /usr/bin/claude\nnot a holder\n')).toBeUndefined();
    expect(parseHolders('41 812  /usr/bin/claude\n')).toBeUndefined();
  });
});

describe('a lookup on Windows', () => {
  const ask = (distro: string): string => `wsl -d ${distro} sockets`;
  const hold = (distro: string, inodes = '41'): string => `wsl -d ${distro} holders ${inodes}`;
  const LISTENING = `${TCP_HEAD}\n${ROW(V4_LOOPBACK, PORT, 41)}\n`;
  const lookup = (answers: Record<string, string>): Promise<unknown> => findListener(PORT, system('win32', { 'netstat -ano': NETSTAT_HEAD, 'wsl -l --running -q': utf16('Ubuntu\r\nDebian\r\ndocker-desktop\r\n'), ...answers }));

  test('with no netstat row finds the one Linux program holding the socket, by the file it runs and its Linux pid, though every running distro sees the socket', async () => {
    const win = system('win32', {
      'netstat -ano': NETSTAT_HEAD,
      'wsl -l --running -q': utf16('Ubuntu\r\nDebian\r\ndocker-desktop\r\n'),
      [ask('Ubuntu')]: `1000\n${LISTENING}`,
      [ask('Debian')]: `1000\n${LISTENING}`,
      [ask('docker-desktop')]: `0\n${LISTENING}`,
      [hold('Ubuntu')]: '41 812 1000 /usr/bin/python3.12\n41 812 1000 /usr/bin/python3.12\n',
      [hold('Debian')]: '',
      [hold('docker-desktop')]: '',
    });
    expect(await findListener(PORT, win)).toEqual({ pid: 812, name: 'python3.12', executable: '/usr/bin/python3.12', address: '127.0.0.1', isWsl: true, distro: 'Ubuntu' });
  });

  test('only integers enter the scripts: the sockets script is the same for every port, and the holders script names inodes alone', async () => {
    const scripts: string[] = [];
    const win = system('win32', { 'netstat -ano': NETSTAT_HEAD, 'wsl -l --running -q': 'Ubuntu\n', [ask('Ubuntu')]: `1000\n${LISTENING}${ROW(V6_LOOPBACK, PORT, 2638410)}\n` });
    const run: Run = (file, args) => {
      if (args.includes('-c')) scripts.push(args.at(-1)!);
      return win.run(file, args);
    };
    await findListener(PORT + 1, { ...win, run });
    await findListener(PORT, { ...win, run });
    expect(scripts[0]).toBe(scripts[1]);
    expect(scripts[2]).toStartWith('for i in 41 2638410; do ');
  });

  test('finds a root agent in a distro whose default user is root, and refuses another user’s socket there', async () => {
    expect(await lookup({ [ask('Ubuntu')]: `0\n${LISTENING}`, [hold('Ubuntu')]: '41 812 0 /usr/local/bin/claude\n' })).toMatchObject({ pid: 812, name: 'claude', distro: 'Ubuntu' });
    expect(await lookup({ [ask('Ubuntu')]: `0\n${LISTENING}`, [hold('Ubuntu')]: '41 812 33 /usr/bin/python3.12\n' })).toEqual({ refused: 'other-user' });
  });

  test('another user’s socket beside the agent’s refuses the sign-in, never stands for the agent’s', async () => {
    const beside = `${LISTENING}${ROW(V6_LOOPBACK, PORT, 43, 33)}\n`;
    expect(await lookup({ [ask('Ubuntu')]: `1000\n${beside}`, [ask('Debian')]: `1000\n${beside}`, [hold('Ubuntu', '41 43')]: '41 812 1000 /usr/bin/claude\n', [hold('Debian', '41 43')]: '' })).toEqual({ refused: 'other-user' });
  });

  test('refuses a read it can’t trust: a socket listed twice, one socket at two addresses, a holder line it can’t read, or a holder of a socket it didn’t ask about', async () => {
    const twice = `${LISTENING}${ROW(V6_LOOPBACK, PORT, 41)}\n`;
    expect(await lookup({ [ask('Ubuntu')]: `1000\n${twice}`, [hold('Ubuntu')]: '41 812 1000 /usr/bin/claude\n' })).toEqual({ refused: 'lookup-failed' });
    expect(await lookup({ [ask('Ubuntu')]: `1000\n${LISTENING}`, [ask('Debian')]: `1000\n${ROW(V6_LOOPBACK, PORT, 41)}\n`, [hold('Ubuntu')]: '41 812 1000 /usr/bin/claude\n' })).toEqual({ refused: 'lookup-failed' });
    expect(await lookup({ [ask('Ubuntu')]: `1000\n${LISTENING}`, [hold('Ubuntu')]: '41 812 1000 /tmp/a\nnot a holder\n' })).toEqual({ refused: 'lookup-failed' });
    expect(await lookup({ [ask('Ubuntu')]: `1000\n${LISTENING}`, [hold('Ubuntu')]: '41 812 1000 /tmp/a\n99 999 1000 /usr/bin/claude\n' })).toEqual({ refused: 'lookup-failed' });
  });

  test('refuses when nothing listens, two programs hold the port, a socket is no one’s it can see, or the file can’t be read', async () => {
    expect(await lookup({})).toEqual({ refused: 'no-wsl-match' });
    const both = `${LISTENING}${ROW(V6_LOOPBACK, PORT, 42)}\n`;
    expect(await lookup({ [ask('Ubuntu')]: `1000\n${both}`, [ask('Debian')]: `1000\n${both}`, [hold('Ubuntu', '41 42')]: '41 812 1000 /usr/bin/claude\n', [hold('Debian', '41 42')]: '42 812 1000 /usr/bin/claude\n' })).toEqual({ refused: 'two-owners' });
    expect(await lookup({ [ask('Ubuntu')]: `1000\n${LISTENING}`, [hold('Ubuntu')]: '41 812 1000 /usr/bin/claude\n41 813 1000 /usr/bin/claude\n' })).toEqual({ refused: 'two-owners' });
    expect(await lookup({ [ask('Ubuntu')]: `1000\n${LISTENING}`, [ask('Debian')]: `1000\n${LISTENING}`, [hold('Ubuntu')]: '', [hold('Debian')]: '' })).toEqual({ refused: 'other-user' });
    expect(await lookup({ [ask('Ubuntu')]: `1000\n${LISTENING}`, [hold('Ubuntu')]: '41 812 1000 \n' })).toEqual({ refused: 'lookup-failed' });
  });

  test('on a Windows with no distro running, or no WSL at all, asks no distro', async () => {
    const stopped = system('win32', { 'netstat -ano': NETSTAT_HEAD });
    expect(await findListener(PORT, stopped)).toEqual({ refused: 'no-row' });
    expect(stopped.calls).toEqual(['netstat -ano', 'wsl -l --running -q']);
    const empty = system('win32', { 'netstat -ano': NETSTAT_HEAD, 'wsl -l --running -q': '' });
    expect(await findListener(PORT, empty)).toEqual({ refused: 'no-row' });
    const stub = system('win32', { 'netstat -ano': NETSTAT_HEAD, 'wsl -l --running -q': utf16('Windows Subsystem for Linux is not installed.\r\n') });
    expect(await findListener(PORT, stub)).toEqual({ refused: 'no-row' });
    expect(stub.calls).toHaveLength(2);
    const none = system('win32', { 'netstat -ano': NETSTAT_HEAD }, false);
    expect(await findListener(PORT, none)).toEqual({ refused: 'no-row' });
    expect(none.calls).toEqual(['netstat -ano']);
    const failed = system('win32', { 'netstat -ano': NETSTAT_HEAD });
    expect(await findListener(PORT, { ...failed, run: (file, args) => (file.endsWith('wsl.exe') ? Promise.resolve(undefined) : failed.run(file, args)) })).toEqual({ refused: 'lookup-failed' });
  });

  test('a netstat row is never passed to WSL: its owner must be readable and this user', async () => {
    const row = `${NETSTAT_HEAD}  TCP    127.0.0.1:5555         0.0.0.0:0              LISTENING       7300\r\n`;
    const unreadable = system('win32', { 'netstat -ano': row });
    expect(await findListener(PORT, unreadable)).toEqual({ refused: 'lookup-failed' });
    expect(unreadable.calls.some((call) => call.startsWith('wsl'))).toBe(false);
    const someoneElse = system('win32', { 'netstat -ano': row, 'tasklist /V /FO CSV /NH /FI PID eq 7300': ME.replace(userInfo().username, 'Someone') });
    expect(await findListener(PORT, someoneElse)).toEqual({ refused: 'other-user' });
    const mine = system('win32', { 'netstat -ano': row, 'tasklist /V /FO CSV /NH /FI PID eq 7300': ME });
    expect(await findListener(PORT, mine)).toEqual({ pid: 7300, name: 'claude', executable: '', address: '127.0.0.1', isWsl: false, distro: '' });
  });
});

describe.if(process.platform !== 'win32')('a lookup on a Mac', () => {
  test('reads lsof alone and never asks WSL', async () => {
    const uid = process.getuid!();
    const mac = system('darwin', {
      'lsof -nP -iTCP:5555 -sTCP:LISTEN -Fpcutn': `p812\ncnode\nu${String(uid)}\nf3\ntIPv4\nn127.0.0.1:5555\n`,
      'lsof -a -p 812 -d txt -Fn': 'p812\nn/opt/homebrew/bin/node\n',
    });
    expect(await findListener(5555, mac)).toEqual({ pid: 812, name: 'node', executable: '/opt/homebrew/bin/node', address: '127.0.0.1', isWsl: false, distro: '' });
    expect(await findListener(5556, mac)).toEqual({ refused: 'no-row' });
    expect(mac.calls.some((call) => call.startsWith('wsl'))).toBe(false);
  });
});

describe('lookups at once', () => {
  test('run at most four, let sixteen wait, and answer none past that', async () => {
    const limited = lookupLimiter(4, 16);
    let running = 0;
    let most = 0;
    const releases: (() => void)[] = [];
    const lookup = (): Promise<string> => {
      running += 1;
      most = Math.max(most, running);
      return new Promise((resolve) => releases.push(() => {
        running -= 1;
        resolve('found');
      }));
    };
    const all = Array.from({ length: 30 }, () => limited(lookup, 'none'));
    await Promise.resolve();
    while (releases.length > 0) {
      releases.shift()!();
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    const answers = await Promise.all(all);
    expect(most).toBe(4);
    expect(answers.filter((answer) => answer === 'found')).toHaveLength(20);
    expect(answers.filter((answer) => answer === 'none')).toHaveLength(10);
  });
});

describe('the name a person reads', () => {
  test('is the app or the executable, never a version number or an argument', () => {
    expect(readableName('/srv/agent/.local/share/claude/versions/2.1.337', '2.1.337')).toBe('claude');
    expect(readableName('/Applications/Docker.app/Contents/MacOS/com.docker.backend', 'com.docker.backe')).toBe('Docker');
    expect(readableName('/Applications/OrbStack.app/Contents/Frameworks/OrbStack Helper.app/Contents/MacOS/OrbStack Helper', 'OrbStack')).toBe('OrbStack Helper');
    expect(readableName('/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex', 'codex')).toBe('codex');
    expect(readableName('/opt/homebrew/Cellar/node/24.1.0/bin/node', 'node')).toBe('node');
    expect(readableName('C:\\Tools\\agent\\bin\\claude.exe', 'claude')).toBe('claude');
    expect(readableName('/tmp/Codex\u202Exe.ssob', 'x')).toBe('Codexxe.ssob');
    expect(readableName('', 'claude')).toBe('claude');
  });
});
