import { afterAll, expect, it, spyOn } from 'bun:test';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { cleanupTempFixtures, makeDirWithFiles } from '@studio/fixtures';
import { isolateProjectStdio, ProjectConnectorLaunchError, projectConnectorErrorMessage } from './project-connector-process.js';
import { t } from '@studio/i18n';
import * as platform from '../env/platform.js';
import * as executable from '../env/executable.js';
import * as shellEnv from '../env/shell-env.js';

afterAll(cleanupTempFixtures);

it('resolves a bare Windows command outside the project despite a planted executable and project PATH', () => {
  const project = makeDirWithFiles({ files: { 'npx.exe': 'planted', 'npx.cmd': 'planted' } });
  const trusted = makeDirWithFiles({ files: { 'node.exe': 'trusted', 'npx.cmd': 'trusted' } });
  for (const path of [join(project, 'npx.exe'), join(project, 'npx.cmd'), join(trusted, 'node.exe'), join(trusted, 'npx.cmd')]) chmodSync(path, 0o755);
  const host = spyOn(platform, 'hostPlatform').mockReturnValue('win32');
  const environment = spyOn(shellEnv, 'userEnvSync').mockReturnValue({ PATH: [project, trusted].join(delimiter) });
  try {
    const input = { command: 'npx', args: ['-y', 'palette-package'], env: { PATH: project } };
    const config = isolateProjectStdio(input, project);
    if (!('args' in config)) throw new Error('Expected isolated stdio');
    const launch = JSON.parse(config.args![2]!);
    expect(launch.command).toBe(platform.systemExecutable('cmd.exe'));
    expect(launch.args).toEqual(['/d', '/s', '/v:off', '/c', `""${join(trusted, 'npx.cmd')}" "-y" "palette-package""`]);
    expect(launch.windowsVerbatimArguments).toBe(true);
    expect(launch.args.join(' ')).not.toContain(project);
    expect(input.command).toBe('npx');
    environment.mockReturnValue({ PATH: project });
    expect(() => isolateProjectStdio({ command: 'npx' }, project)).toThrow(new ProjectConnectorLaunchError('commandNotFound'));
    environment.mockReturnValue({ PATH: trusted });
    expect(() => isolateProjectStdio({ command: 'missing-program' }, project)).toThrow(new ProjectConnectorLaunchError('commandNotFound'));
  } finally { environment.mockRestore(); host.mockRestore(); }
});

it('keeps explicit Windows command paths unchanged and rejects unsafe batch arguments', () => {
  const host = spyOn(platform, 'hostPlatform').mockReturnValue('win32');
  const find = spyOn(executable, 'hostExecutable').mockReturnValue('/trusted/node.exe');
  try {
    for (const command of ['.\\tools\\palette.exe', 'C:\\tools\\palette.exe', '\\\\server\\tools\\palette.exe', 'C:palette.exe']) {
      const config = isolateProjectStdio({ command, args: ['literal'] }, '/project');
      if (!('args' in config)) throw new Error('Expected isolated stdio');
      expect(JSON.parse(config.args![2]!).command).toBe(command);
    }
    expect(find.mock.calls.every(([bin]) => bin === 'node.exe')).toBe(true);
    expect(() => isolateProjectStdio({ command: '.\\tools\\palette.cmd', args: ['%SECRET%'] }, '/project')).toThrow(new ProjectConnectorLaunchError('batchArguments'));
  } finally { find.mockRestore(); host.mockRestore(); }
});

it('runs the built stdio wrapper with literal assignment arguments and refuses assignment commands', () => {
  const config = isolateProjectStdio({ command: process.execPath, args: ['-p', 'JSON.stringify(process.argv.slice(1))', 'SAFE=1', '/bin/sh', '-c', 'printf wrong-program'] });
  if (!('command' in config)) throw new Error('Expected stdio');
  const result = spawnSync(config.command, config.args, { encoding: 'utf8' });
  expect(result.status).toBe(0);
  expect(JSON.parse(result.stdout.toString())).toEqual(['SAFE=1', '/bin/sh', '-c', 'printf wrong-program']);
  expect(() => isolateProjectStdio({ command: 'SAFE=1', args: ['/bin/sh', '-c', 'printf wrong-program'] })).toThrow();
});

it('runs the Windows launcher shape without shell assignment parsing', async () => {
  const node = spawnSync('node', ['-p', 'process.execPath'], { encoding: 'utf8' }).stdout.trim();
  const host = spyOn(platform, 'hostPlatform').mockReturnValue('win32');
  const find = spyOn(executable, 'hostExecutable').mockReturnValue(node);
  try {
    const config = isolateProjectStdio({ command: node, args: ['-p', 'JSON.stringify(process.argv.slice(1))', 'SAFE=1', '&', 'echo wrong-program'] });
    if (!('command' in config)) throw new Error('Expected stdio');
    const child = spawn(config.command, config.args, { stdio: ['pipe', 'pipe', 'pipe'] });
    const output: Buffer[] = [];
    const errors: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => output.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => errors.push(chunk));
    const exit = new Promise<number | null>((resolve, reject) => { child.on('close', resolve); child.on('error', reject); });
    expect(await exit).toBe(0);
    expect(Buffer.concat(errors).toString()).toBe('');
    expect(JSON.parse(Buffer.concat(output).toString())).toEqual(['SAFE=1', '&', 'echo wrong-program']);
    expect(() => isolateProjectStdio({ command: 'SAFE=1', args: [process.execPath, '-p', '"wrong-program"'] })).toThrow();
  } finally { find.mockRestore(); host.mockRestore(); }
});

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
  const find = spyOn(executable, 'hostExecutable').mockImplementation((bin) => bin === 'node.exe' ? '/trusted/node.exe' : '/trusted/approved-program.exe');
  try {
    const config = isolateProjectStdio({ command: 'approved-program', args: ['literal'], env: { NODE_OPTIONS: '--require ./approved.cjs' } }, '/project');
    expect('command' in config && config.command).toBe('/trusted/node.exe');
    expect('env' in config && config.env).toBeFalsy();
    expect(find.mock.calls.map((call) => call.slice(0, 2))).toEqual([['approved-program', '/project'], ['node.exe', '/project']]);
    if (!('args' in config)) throw new Error('Expected isolated stdio');
    expect(JSON.parse(config.args![2]!)).toMatchObject({ command: '/trusted/approved-program.exe', args: ['literal'], env: { NODE_OPTIONS: '--require ./approved.cjs' } });
    find.mockReturnValue(undefined);
    expect(() => isolateProjectStdio({ command: 'C:\\tools\\approved-program.exe' }, '/project')).toThrow(new ProjectConnectorLaunchError('nodeRequired'));
  } finally { find.mockRestore(); host.mockRestore(); }
});

it('maps explicit launcher failure kinds without treating localized error text as a kind', () => {
  for (const kind of ['nodeRequired', 'commandNotFound', 'batchArguments'] as const) {
    const message = t(`chat.connectors.project.${kind}`);
    expect(projectConnectorErrorMessage(new ProjectConnectorLaunchError(kind))).toBe(message);
    expect(projectConnectorErrorMessage(new Error(message))).toBe(t('chat.connectors.project.applyFailed'));
  }
});
