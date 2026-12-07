import { copyFile, mkdir, mkdtemp, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { git } from '../workspace/git.js';
import { wslArgument, wslProject } from '../env/wsl.js';

type IndexState = { phase: 'idle' } | { phase: 'busy'; pending: Promise<unknown> } | { phase: 'closed'; pending: Promise<void> };

export class TurnFileIndex {
  private state: IndexState = { phase: 'idle' };
  private directory: string | undefined;
  private environment: Record<string, string> | undefined;
  private initialization: 'empty' | 'ready' | 'unavailable' = 'empty';
  private readonly cwd: string;
  private readonly execute: typeof git;

  constructor(cwd: string, execute: typeof git = git) {
    this.cwd = cwd;
    this.execute = execute;
  }

  private async run(args: string[]): Promise<string> {
    const configured = args[0] === 'rev-parse' ? args : ['-c', 'core.looseCompression=0', '-c', 'core.splitIndex=false', '-c', 'core.ignoreStat=false', ...args];
    const result = await this.execute(this.cwd, configured, { env: this.environment });
    if (!result.ok) throw new Error('Cannot read turn files');
    return result.out;
  }

  private async initialize(): Promise<void> {
    if (this.initialization === 'ready') return;
    if (this.initialization === 'unavailable') throw new Error('Turn files unavailable');
    try {
      await this.createIndex();
      this.initialization = 'ready';
    } catch (error) {
      this.initialization = 'unavailable';
      throw error;
    }
  }

  private async createIndex(): Promise<void> {
    const directory = await mkdtemp(join(wslProject(this.cwd) === undefined ? tmpdir() : dirname(this.cwd), 'studio-turn-files-'));
    this.directory = directory;
    const objects = join(directory, 'objects');
    await mkdir(objects);
    const sourceObjects = await this.run(['rev-parse', '--path-format=absolute', '--git-path', 'objects']);
    const sourceIndex = await this.run(['rev-parse', '--path-format=absolute', '--git-path', 'index']);
    const index = join(directory, 'index');
    this.environment = { GIT_INDEX_FILE: index, GIT_OBJECT_DIRECTORY: objects };
    await mkdir(join(objects, 'info'));
    const project = wslProject(this.cwd);
    await writeFile(join(objects, 'info', 'alternates'), `${project === undefined ? sourceObjects : wslArgument(project, sourceObjects)}\n`);
    try {
      await copyFile(sourceIndex, index);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      await this.run(['read-tree', '--empty']);
    }
    const seed = await this.run(['write-tree']);
    await unlink(index);
    await this.run(['read-tree', seed]);
    await this.run(['rm', '-r', '--cached', '--ignore-unmatch', '--', ':(glob)**/node_modules/**']);
  }

  private enqueue<Value>(run: () => Promise<Value>): Promise<Value> {
    const owner = this.state;
    if (owner.phase === 'closed') return Promise.reject(new Error('Turn files closed'));
    const pending = (owner.phase === 'busy' ? owner.pending.catch(() => {}) : Promise.resolve()).then(run);
    const busy: IndexState = { phase: 'busy', pending };
    this.state = busy;
    void pending.then(() => {
      if (this.state === busy) this.state = { phase: 'idle' };
    }, () => {
      if (this.state === busy) this.state = { phase: 'idle' };
    });
    return pending;
  }

  capture(): Promise<string> {
    return this.enqueue(async () => {
      await this.initialize();
      await this.run(['add', '-A', '--', '.', ':(exclude,glob)**/node_modules/**']);
      return this.run(['write-tree']);
    });
  }

  compare(before: string, after: string): Promise<string> {
    return this.enqueue(() => this.run(['diff-tree', '--no-commit-id', '--raw', '--numstat', '--no-renames', '-r', '-z', before, after, '--', '.']));
  }

  close(): Promise<void> {
    const owner = this.state;
    if (owner.phase === 'closed') return owner.pending;
    const pending = (async () => {
      if (owner.phase === 'busy') await owner.pending.catch(() => {});
      if (this.directory !== undefined) await rm(this.directory, { recursive: true, force: true });
    })();
    this.state = { phase: 'closed', pending };
    return pending;
  }
}
