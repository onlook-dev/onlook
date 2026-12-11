import assert from 'node:assert/strict';
import { homedir, tmpdir } from 'node:os';
import { describe, it } from 'node:test';
import { spawn as spawnPty } from 'node-pty';
import { authorizeUrlIn, holdTerminal, spawnTerminalSignIn } from './agent-app-host.js';

const ORIGIN = 'http://127.0.0.1:47820';
const URL_PRINTED = `${ORIGIN}/authorize?response_type=code&state=s1`;

describe('a sign-in Onlook answers in a terminal of its own', () => {
  it('gets a terminal, prints where to sign in, and keeps waiting for the answer instead of reading an end of input', async () => {
    const waiting = `process.stdout.write('tty:' + process.stdin.isTTY + '\\n${URL_PRINTED}\\nPaste the URL: '); process.stdin.on('end', () => process.exit(3)); process.stdin.resume();`;
    const child = spawnTerminalSignIn(process.execPath, ['-e', waiting], { cwd: tmpdir(), env: { HOME: homedir(), PATH: process.env['PATH'] ?? '' } });
    let output = '';
    child.stdout?.on('data', (chunk) => {
      output += String(chunk);
    });
    const exited = new Promise<number | null>((resolve) => child.once('exit', resolve));
    const started = Date.now();
    while (authorizeUrlIn(output, ORIGIN) === undefined && Date.now() - started < 10_000) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.match(output, /tty:true/);
    assert.equal(authorizeUrlIn(output, ORIGIN), URL_PRINTED);
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(child.exitCode, null);
    assert.equal(child.kill(), true);
    assert.notEqual(await exited, 3);
  });
});

describe('an answer typed into that terminal', () => {
  it('reaches the CLI as the line it reads at its prompt', async () => {
    const reading = `process.stdout.write('Paste the URL: '); let line = ''; process.stdin.on('data', (d) => { line += d; if (line.includes('\\r') || line.includes('\\n')) { process.stdout.write('\\ngot:' + line.trim() + '\\n'); process.exit(0); } }); process.stdin.resume();`;
    const child = spawnTerminalSignIn(process.execPath, ['-e', reading], { cwd: tmpdir(), env: { HOME: homedir(), PATH: process.env['PATH'] ?? '' } });
    let output = '';
    child.stdout?.on('data', (chunk) => {
      output += String(chunk);
    });
    const exited = new Promise<number | null>((resolve) => child.once('exit', resolve));
    const started = Date.now();
    while (!output.includes('Paste the URL:') && Date.now() - started < 10_000) await new Promise((resolve) => setTimeout(resolve, 20));
    child.write?.('http://127.0.0.1:5555/callback?code=c&state=s1\r');
    assert.equal(await exited, 0);
    assert.match(output, /got:http:\/\/127\.0\.0\.1:5555\/callback\?code=c&state=s1/);
  });
});

describe('a terminal Onlook holds', () => {
  it('keeps an error on its socket, and a write after the CLI has gone, out of main’s uncaught errors', async () => {
    const terminal = spawnPty(process.execPath, ['-e', ''], { cols: 80, rows: 10, cwd: tmpdir(), env: { HOME: homedir(), PATH: process.env['PATH'] ?? '' } });
    const write = holdTerminal(terminal);
    await new Promise<void>((resolve) => terminal.onExit(() => resolve()));
    write('late\r');
    assert.doesNotThrow(() => (terminal as unknown as { emit: (event: string, error: Error) => void }).emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' })));
  });
});
