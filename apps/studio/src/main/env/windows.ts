import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathExecutable } from './executable.js';
import { hostPlatform, isWindows, systemExecutable } from './platform.js';
import type { Env } from './shell-env.js';

export function executableCommand(bin: string, args: string[], platform: NodeJS.Platform = hostPlatform()): {
  bin: string; args: string[]; windowsVerbatimArguments?: boolean;
} {
  if (!isWindows(platform) || !/\.(cmd|bat)$/i.test(bin)) return { bin, args };
  if ([bin, ...args].some((value) => /[%"\r\n]/.test(value))) throw new Error('Cannot safely launch a batch file with percent signs, quotes or newlines in its arguments.');
  const command = [bin, ...args].map((value) => `"${value}"`).join(' ');
  return { bin: systemExecutable('cmd.exe'), args: ['/d', '/s', '/v:off', '/c', `"${command}"`], windowsVerbatimArguments: true };
}

export async function terminateWindowsTree(pid: number): Promise<void> {
  if (!Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid) throw new Error('Refusing to terminate an invalid process tree');
  await new Promise<void>((resolve, reject) => {
    execFile(systemExecutable('taskkill.exe'), ['/PID', String(pid), '/T', '/F'], {
      timeout: 5_000, encoding: 'utf8', windowsHide: true,
    }, (error) => {
      if (error && (error as { code?: string | number }).code !== 128) reject(error);
      else resolve();
    });
  });
}

const SHIM_HEAD = '@ECHO off\nGOTO start\n:find_dp0\nSET dp0=%~dp0\nEXIT /b\n:start\nSETLOCAL\nCALL :find_dp0\n';
const SCRIPT_SHIM = /^\nIF EXIST "%dp0%\\node\.exe" \(\n {2}SET "_prog=%dp0%\\node\.exe"\n\) ELSE \(\n {2}SET "_prog=node"\n {2}SET PATHEXT=%PATHEXT:;\.JS;=;%\n\)\n\nendLocal & goto #_undefined_# 2>NUL \|\| title %COMSPEC% & "%_prog%" {2}"%dp0%\\([^"%\n]+)" %\*\n?$/;
const NATIVE_SHIM = /^"%dp0%\\([^"%\n]+)" {3}%\*\n?$/;

export type NpmShim = { kind: 'script'; script: string } | { kind: 'native'; exe: string };

/** The program an npm-written `.cmd` shim runs; undefined for any other batch file. */
export function npmShim(text: string, shimPath: string): NpmShim | undefined {
  const lines = text.replaceAll('\r\n', '\n');
  if (!lines.startsWith(SHIM_HEAD)) return undefined;
  const rest = lines.slice(SHIM_HEAD.length);
  const at = (target: string): string => join(dirname(shimPath), ...target.split('\\'));
  const script = SCRIPT_SHIM.exec(rest)?.[1];
  if (script !== undefined) return { kind: 'script', script: at(script) };
  const exe = NATIVE_SHIM.exec(rest)?.[1];
  return exe === undefined ? undefined : { kind: 'native', exe: at(exe) };
}

export interface WindowsLaunch {
  bin: string;
  args: string[];
  windowsVerbatimArguments?: boolean;
  isThroughCmd: boolean;
}

const isExe = (path: string): boolean => /\.exe$/i.test(path);

function shimText(path: string): string {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return '';
  }
}

/** An npm shim runs its target with no shell, so arguments arrive as written and a kill reaches the program; any other batch file goes through cmd.exe (ONL-3687). */
export function windowsLaunch(bin: string, args: string[], env: Env, platform: NodeJS.Platform = hostPlatform()): WindowsLaunch {
  if (!isWindows(platform) || !/\.(cmd|bat)$/i.test(bin)) return { bin, args, isThroughCmd: false };
  const shim = npmShim(shimText(bin), bin);
  if (shim?.kind === 'native' && isExe(shim.exe) && existsSync(shim.exe)) return { bin: shim.exe, args, isThroughCmd: false };
  if (shim?.kind === 'script' && existsSync(shim.script)) {
    const beside = join(dirname(bin), 'node.exe');
    const node = existsSync(beside) ? beside : pathExecutable('node', env, platform);
    if (node !== undefined && isExe(node)) return { bin: node, args: [shim.script, ...args], isThroughCmd: false };
  }
  return { ...executableCommand(bin, args, platform), isThroughCmd: true };
}
