import { execFile } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { hostPlatform, systemExecutable } from './platform.js';
import { wslProject } from './wsl.js';

// WSL's redirected list output has used both UTF-16LE (with or without BOM) and UTF-8.
export function parseWslDistributionList(output: Buffer): string[] {
  const utf16 = (output[0] === 0xff && output[1] === 0xfe) || output.includes(0);
  const names = new Map<string, string>();
  for (const line of output.toString(utf16 ? 'utf16le' : 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const name = line.trim();
    if (!name || name === '.' || name === '..' || /[<>:"|?*\\/\x00-\x1f\x7f\uFFFD]/.test(name)) continue;
    if (!names.has(name.toLowerCase())) names.set(name.toLowerCase(), name);
  }
  return [...names.values()];
}

// Only fixed host commands are run here; no project shell, no inherited WSLENV.
function runWsl(args: readonly string[]): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    execFile(systemExecutable('wsl.exe'), args, {
      encoding: 'buffer', windowsHide: true, shell: false,
      timeout: 8_000, maxBuffer: 64 * 1024,
      env: { SystemRoot: process.env['SystemRoot'], WSLENV: '', WSL_UTF8: '1' },
    }, (error, stdout) => error ? reject(error) : resolve(stdout));
  });
}

export async function listWslDistributions(platform = hostPlatform(), run = runWsl): Promise<string[]> {
  if (platform !== 'win32') return [];
  try {
    return parseWslDistributionList(await run(['--list', '--quiet']));
  } catch {
    // WSL isn't installed, has no distributions, or its service isn't answering.
    return [];
  }
}

export async function wslDirectoryExists(path: string): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      stat(path).then((entry) => entry.isDirectory(), () => false),
      new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), 5_000); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Start only the distribution the person chose. Prefer its modern UNC name, with the older share as a picker fallback. */
export async function openWslDistribution(distro: string, run = runWsl, exists = wslDirectoryExists): Promise<string | undefined> {
  try {
    await run(['--distribution', distro, '--cd', '/', '--exec', '/bin/true']);
  } catch {
    return undefined;
  }
  for (const prefix of ['wsl.localhost', 'wsl$']) {
    const root = `\\\\${prefix}\\${distro}\\`;
    if (await exists(root)) return root;
  }
  return undefined;
}

/** Called for a registered project after an explicit open, not for every distribution on app launch. */
export async function prepareWslProjectOpen(path: string, exists = wslDirectoryExists, start = openWslDistribution, project = wslProject): Promise<boolean> {
  try {
    const runtime = project(path);
    if (runtime === undefined) return false;
    if (await exists(runtime.hostPath)) return true;
    if (await start(runtime.distro) === undefined) return false;
    return await exists(runtime.hostPath);
  } catch {
    return false;
  }
}
