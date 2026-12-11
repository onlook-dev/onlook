import { describe, expect, test } from 'bun:test';
import { realpathSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { lookupLimiter, ownListener, parseLsof, parseNetstat, parseTasklist, readableName } from './listener.js';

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
      expect(found).toMatchObject({ pid: process.pid, address: '127.0.0.1' });
      expect(found?.executable).toBe(realpathSync(process.execPath));
      expect(found?.name).toBe(readableName(realpathSync(process.execPath), ''));
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
    expect(await ownListener(port)).toBeUndefined();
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
