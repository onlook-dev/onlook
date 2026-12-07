import { copyFile, mkdir, mkdtemp, open, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir, uptime } from 'node:os';
import { dirname, join } from 'node:path';
import { wslArgument, wslProject } from '../env/wsl.js';
import type { git } from './git.js';

const PATHSPEC = ['--', '.', ':(exclude,glob)**/node_modules/**'];
const BOOT_TIME = Date.now() - uptime() * 1000;

function running(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== 'ESRCH'; }
}

export async function removeAbandonedIndexes(parent: string): Promise<void> {
  const entries = await readdir(parent, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const match = /^studio-(?:private|copy)-index-([1-9]\d*)-[A-Za-z0-9]{6}$/.exec(entry.name);
    const legacy = /^studio-copy-index-[A-Za-z0-9]{6}$/.test(entry.name);
    if (match === null && !legacy) continue;
    const directory = join(parent, entry.name);
    try {
      if (match !== null) {
        const pid = Number(match[1]);
        if (!Number.isSafeInteger(pid) || pid > 2147483647 || running(pid)) continue;
        if (await readFile(join(directory, 'owner'), 'utf8') !== match[1]) continue;
      } else {
        if ((await stat(directory)).mtimeMs >= BOOT_TIME) continue;
        const files = await readdir(directory, { withFileTypes: true });
        if (!files.some(file => file.name === 'index') || files.some(file => !file.isFile() || !/^(?:index(?:\.lock)?|sharedindex\.[a-f0-9]{40,64})$/.test(file.name))) continue;
        const index = await open(join(directory, 'index'), 'r');
        try {
          const signature = Buffer.alloc(4);
          await index.read(signature, 0, signature.length, 0);
          if (signature.toString() !== 'DIRC') continue;
        } finally { await index.close(); }
      }
      await rm(directory, { recursive: true, force: true });
    } catch {}
  }
}

export interface PrivateIndex {
  run: (args: string[]) => Promise<string>;
  capture: (renormalize?: boolean) => Promise<string>;
  close: () => Promise<void>;
}

export async function createPrivateIndex(cwd: string, execute: typeof git, privateObjects: boolean): Promise<PrivateIndex> {
  const project = wslProject(cwd);
  const parent = project === undefined ? tmpdir() : dirname(cwd);
  await Promise.all([...new Set([tmpdir(), dirname(cwd)])].map(removeAbandonedIndexes));
  const directory = await mkdtemp(join(parent, `studio-private-index-${process.pid}-`));
  const environment: Record<string, string> = { GIT_INDEX_FILE: join(directory, 'index') };
  const close = () => rm(directory, { recursive: true, force: true });
  const run = async (args: string[]): Promise<string> => {
    const config = privateObjects ? ['-c', 'core.looseCompression=0', '-c', 'core.splitIndex=false', '-c', 'core.ignoreStat=false'] : [];
    const result = await execute(cwd, [...config, ...args], { env: environment });
    if (!result.ok) throw new Error(result.err || 'Cannot read project files');
    return result.out;
  };
  try {
    await writeFile(join(directory, 'owner'), String(process.pid));
    if (privateObjects) {
      const objects = await run(['rev-parse', '--path-format=absolute', '--git-path', 'objects']);
      environment['GIT_OBJECT_DIRECTORY'] = join(directory, 'objects');
      await mkdir(join(environment['GIT_OBJECT_DIRECTORY'], 'info'), { recursive: true });
      await writeFile(join(environment['GIT_OBJECT_DIRECTORY'], 'info', 'alternates'), `${project === undefined ? objects : wslArgument(project, objects)}\n`);
    }
    const sourceIndex = await execute(cwd, ['rev-parse', '--path-format=absolute', '--git-path', 'index']);
    if (!sourceIndex.ok) throw new Error(sourceIndex.err || 'Cannot read project index');
    try { await copyFile(sourceIndex.out, environment['GIT_INDEX_FILE']!); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      await run(['read-tree', 'HEAD']);
    }
    if (privateObjects) {
      await run(['update-index', '--no-split-index']);
      const entries = (await run(['ls-files', '-v', '-z'])).split('\0').filter(entry => entry !== '');
      const flagPaths = [
        ['--no-assume-unchanged', entries.filter(entry => entry[0] === entry[0]?.toLowerCase()).map(entry => entry.slice(2))],
        ['--no-skip-worktree', entries.filter(entry => entry[0] === 'S' || entry[0] === 's').map(entry => entry.slice(2))],
      ] as const;
      for (const [flag, paths] of flagPaths) {
        for (let index = 0; index < paths.length; index += 32) {
          await run(['update-index', flag, '--', ...paths.slice(index, index + 32)]);
        }
      }
      await run(['rm', '-r', '--cached', '--ignore-unmatch', '--', ':(glob)**/node_modules/**']);
    }
    return {
      run, close,
      capture: async (renormalize = false) => {
        await run(['add', '-A', ...PATHSPEC]);
        if (renormalize) await run(['add', '--renormalize', ...PATHSPEC]);
        if (!privateObjects) await run(['rm', '-r', '--cached', '--ignore-unmatch', '--', ':(glob)**/node_modules/**']);
        return run(['write-tree']);
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}
