import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { constants } from 'node:os';
import { dirname, join } from 'node:path';

interface InstallOptions {
  run?: (command: string[]) => Promise<number>;
  log?: (message: string) => void;
  heartbeatMs?: number;
  placeTerminal?: () => string | undefined;
}

/** electron-builder's rebuild empties node-pty's build/Release, and with it the conpty.dll node-pty's own postinstall puts beside conpty.node, where its Windows terminal loads it. */
export function placeConptyDll(ptyRoot: string, arch: string = process.arch): string | undefined {
  const release = join(ptyRoot, 'build', 'Release');
  const versions = join(ptyRoot, 'third_party', 'conpty');
  if (!existsSync(join(release, 'conpty.node')) || !existsSync(versions)) return undefined;
  const version = readdirSync(versions).sort().at(-1);
  if (version === undefined) return undefined;
  const source = join(versions, version, `win10-${arch}`);
  const target = join(release, 'conpty');
  mkdirSync(target, { recursive: true });
  for (const file of ['conpty.dll', 'OpenConsole.exe']) copyFileSync(join(source, file), join(target, file));
  return target;
}

function placeStudioConptyDll(): string | undefined {
  if (process.platform !== 'win32') return undefined;
  const fromStudio = createRequire(join(process.cwd(), 'package.json'));
  return placeConptyDll(dirname(fromStudio.resolve('node-pty/package.json')));
}

function runCommand(command: string[]): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(command[0]!, command.slice(1), { stdio: 'inherit' });
    const interrupt = () => { child.kill('SIGINT'); };
    const terminate = () => { child.kill('SIGTERM'); };
    process.on('SIGINT', interrupt);
    process.on('SIGTERM', terminate);
    const cleanup = () => {
      process.off('SIGINT', interrupt);
      process.off('SIGTERM', terminate);
    };
    child.once('error', (error) => { cleanup(); reject(error); });
    child.once('exit', (code, signal) => {
      cleanup();
      resolve(code ?? (signal ? 128 + constants.signals[signal] : 1));
    });
  });
}

export async function installAppDeps({
  run = runCommand,
  log = (message) => { process.stderr.write(`${message}\n`); },
  heartbeatMs = 10_000,
  placeTerminal = placeStudioConptyDll,
}: InstallOptions = {}): Promise<number> {
  const stages = [
    { label: 'Checking/downloading Electron', command: ['install-electron'] },
    { label: 'Checking/rebuilding native dependencies (node-pty)', command: ['electron-builder', 'install-app-deps'] },
  ];
  for (const stage of stages) {
    const started = performance.now();
    const elapsed = () => Math.floor((performance.now() - started) / 1000);
    log(`[install-app-deps] ${stage.label}...`);
    const timer = setInterval(() => {
      log(`[install-app-deps] ${stage.label}: still running (${elapsed()}s elapsed)`);
    }, heartbeatMs);
    try {
      const code = await run(stage.command);
      if (code !== 0) {
        log(`[install-app-deps] ${stage.label}: failed (exit ${code})`);
        return code;
      }
      log(`[install-app-deps] ${stage.label}: complete (${elapsed()}s elapsed)`);
    } catch (error) {
      log(`[install-app-deps] ${stage.label}: failed to run\n${error instanceof Error ? error.stack ?? error.message : String(error)}`);
      return 1;
    } finally {
      clearInterval(timer);
    }
  }
  try {
    const placed = placeTerminal();
    if (placed !== undefined) log(`[install-app-deps] Placed node-pty's conpty.dll in ${placed}`);
  } catch (error) {
    log(`[install-app-deps] Could not place node-pty's conpty.dll; Windows sign-ins in a terminal will fail\n${error instanceof Error ? error.message : String(error)}`);
  }
  return 0;
}

if (import.meta.main) process.exitCode = await installAppDeps();
