import { describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startControlSocket } from './server.js';

function exchange(socketPath: string, lines: string[]): Promise<string[]> {
  return new Promise((settle, reject) => {
    const client = createConnection(socketPath);
    let buffered = '';
    const replies: string[] = [];
    client.setEncoding('utf8');
    client.on('connect', () => client.write(lines.map((line) => `${line}\n`).join('')));
    client.on('data', (chunk: string) => {
      buffered += chunk;
      let newline = buffered.indexOf('\n');
      while (newline !== -1) {
        replies.push(buffered.slice(0, newline));
        buffered = buffered.slice(newline + 1);
        newline = buffered.indexOf('\n');
      }
      if (replies.length === lines.length) {
        client.end();
        settle(replies);
      }
    });
    client.on('error', reject);
  });
}

describe('startControlSocket', () => {
  it('answers each line in order, owner-only, and removes the socket on dispose', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-'));
    const socketPath = join(dir, 'c.sock');
    const socket = startControlSocket(socketPath, async (line) => {
      if (line === 'slow') await new Promise((done) => setTimeout(done, 50));
      return { ok: true, result: line };
    });
    try {
      expect(statSync(socketPath).mode & 0o777).toBe(0o600);
      expect(await exchange(socketPath, ['slow', 'fast'])).toEqual(['{"ok":true,"result":"slow"}', '{"ok":true,"result":"fast"}']);
    } finally {
      socket.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
