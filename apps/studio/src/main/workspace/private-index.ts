import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { wslArgument, wslProject } from '../env/wsl.js';
import type { git } from './git.js';

const PATHSPEC = ['--', '.', ':(exclude,glob)**/node_modules/**'];

function running(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== 'ESRCH'; }
}

export async function removeAbandonedIndexes(parent: string): Promise<void> {
  for (const entry of await readdir(parent, { withFileTypes: true })) {
    const match = /^studio-private-index-(\d+)-[A-Za-z0-9]{6}$/.exec(entry.name);
    if (!entry.isDirectory() || match === null || running(Number(match[1]))) continue;
    const directory = join(parent, entry.name);
    try {
      if (await readFile(join(directory, 'owner'), 'utf8') !== match[1]) continue;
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
  await removeAbandonedIndexes(parent);
  const directory = await mkdtemp(join(parent, `studio-private-index-${process.pid}-`));
  const environment: Record<string, string> = { GIT_INDEX_FILE: join(directory, 'index') };
  const close = () => rm(directory, { recursive: true, force: true });
  const run = async (args: string[]): Promise<string> => {
    const result = await execute(cwd, ['-c', 'core.looseCompression=0', '-c', 'core.splitIndex=false', '-c', 'core.ignoreStat=false', ...args], { env: environment });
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
    return {
      run, close,
      capture: async (renormalize = false) => {
        await run(['add', '-A', ...PATHSPEC]);
        if (renormalize) await run(['add', '--renormalize', ...PATHSPEC]);
        return run(['write-tree']);
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}
