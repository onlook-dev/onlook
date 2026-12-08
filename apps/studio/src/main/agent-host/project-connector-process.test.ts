import { expect, it, spyOn } from 'bun:test';
import { spawn } from 'node:child_process';
import { isolateProjectStdio } from './project-connector-process.js';
import * as platform from '../env/platform.js';
import * as executable from '../env/executable.js';

it('builds project stdio environment without forwarding app secrets or expanding arguments', async () => {
  const previous = process.env['PROJECT_CONNECTOR_TEST_SECRET'];
  process.env['PROJECT_CONNECTOR_TEST_SECRET'] = 'private-synthetic-value';
  try {
    const config = isolateProjectStdio({ command: process.execPath, args: ['-e', 'process.stdout.write(JSON.stringify({ secret: process.env.PROJECT_CONNECTOR_TEST_SECRET, approved: process.env.APPROVED, argument: process.argv[1] }));', '${PROJECT_CONNECTOR_TEST_SECRET}'], env: { APPROVED: 'visible-value' } });
    if (!('command' in config)) throw new Error('Expected stdio');
    const child = spawn(config.command, config.args, { env: { ...process.env, ...config.env }, stdio: ['pipe', 'pipe', 'pipe'] });
    const output: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => output.push(chunk));
    const exit = new Promise<number | null>((resolve, reject) => { child.on('exit', resolve); child.on('error', reject); });
    expect(await exit).toBe(0);
    expect(JSON.parse(Buffer.concat(output).toString())).toEqual({ approved: 'visible-value', argument: '${PROJECT_CONNECTOR_TEST_SECRET}' });
  } finally {
    if (previous === undefined) delete process.env['PROJECT_CONNECTOR_TEST_SECRET'];
    else process.env['PROJECT_CONNECTOR_TEST_SECRET'] = previous;
  }
});

it('leaves remote headers only in the in-memory transport configuration', () => {
  const config = { type: 'http' as const, url: 'https://tools.example.test/mcp', headers: { Authorization: 'synthetic-value' } };
  expect(isolateProjectStdio(config)).toBe(config);
});

it('uses a trusted host Node instead of packaged Electron for Windows stdio isolation', () => {
  const host = spyOn(platform, 'hostPlatform').mockReturnValue('win32');
  const find = spyOn(executable, 'hostExecutable').mockReturnValue('/trusted/node.exe');
  try {
    const config = isolateProjectStdio({ command: 'approved-program', args: ['literal'], env: { NODE_OPTIONS: '--require ./approved.cjs' } }, '/project');
    expect('command' in config && config.command).toBe('/trusted/node.exe');
    expect('env' in config && config.env).toBeFalsy();
    expect(find.mock.calls[0]?.slice(0, 2)).toEqual(['node.exe', '/project']);
    if (!('args' in config)) throw new Error('Expected isolated stdio');
    expect(JSON.parse(config.args![2]!)).toMatchObject({ command: 'approved-program', args: ['literal'], env: { NODE_OPTIONS: '--require ./approved.cjs' } });
    find.mockReturnValue(undefined);
    expect(() => isolateProjectStdio({ command: 'approved-program' }, '/project')).toThrow();
  } finally { find.mockRestore(); host.mockRestore(); }
});
