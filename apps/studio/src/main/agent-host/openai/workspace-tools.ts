import { spawn } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { z } from 'zod';

/** The provider can only reach the project folder; every path is resolved and re-checked after symlinks. */
class OutsideProjectError extends Error {
  constructor(target: string) {
    super(`Path is outside this project: ${target}`);
    this.name = 'OutsideProjectError';
  }
}

type LocalToolKind = 'read' | 'edit' | 'delete' | 'search' | 'execute';

interface LocalToolResult {
  text: string;
  isError?: boolean;
}

export interface LocalToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  kind: LocalToolKind;
  /** Reads never ask; anything that writes, deletes or runs a shell always does. */
  approval: 'never' | 'always';
  run(args: Record<string, unknown>, signal: AbortSignal): Promise<LocalToolResult>;
}

const MAX_READ_BYTES = 200_000;
const MAX_READ_LINES = 2_000;
const MAX_TOOL_OUTPUT = 200_000;
const MAX_WALK_ENTRIES = 20_000;
const MAX_SEARCH_RESULTS = 400;
const SKIPPED_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'out', '.next', '.turbo', 'coverage']);
const SKIPPED_FILES = /\.(png|jpe?g|gif|webp|ico|bmp|pdf|zip|gz|tar|tgz|7z|woff2?|ttf|otf|eot|mp[34]|mov|avi|wasm|onnx|pt|bin|exe|dll|dylib|so|class|jar)$/i;

function schema(shape: Record<string, z.ZodTypeAny>): Record<string, unknown> {
  const converted = z.toJSONSchema(z.object(shape), { io: 'input' }) as Record<string, unknown>;
  delete converted['$schema'];
  return { ...converted, type: 'object', additionalProperties: false };
}

function realpathOfNearest(target: string): string {
  const tail: string[] = [];
  let cursor = target;
  while (!existsSync(cursor)) {
    const parent = dirname(cursor);
    if (parent === cursor) return target;
    tail.unshift(cursor.slice(parent.length).replace(/^[/\\]/, ''));
    cursor = parent;
  }
  const base = realpathSync(cursor);
  return tail.length === 0 ? base : join(base, ...tail);
}

function contained(root: string, input: unknown): string {
  const raw = typeof input === 'string' && input.trim() !== '' ? input.trim() : '.';
  const target = resolve(root, raw);
  const rel = relative(root, target);
  if (rel !== '' && (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel))) throw new OutsideProjectError(raw);
  const realRoot = realpathOfNearest(root);
  const realTarget = realpathOfNearest(target);
  const realRel = relative(realRoot, realTarget);
  if (realRel !== '' && (realRel === '..' || realRel.startsWith(`..${sep}`) || isAbsolute(realRel))) throw new OutsideProjectError(raw);
  return target;
}

function display(root: string, target: string): string {
  return relative(root, target) || '.';
}

/** A symlink anywhere on the way to a write can leave the project even when its target does not exist yet. */
function rejectSymlinkPath(root: string, target: string): void {
  const rel = relative(root, target);
  let cursor = root;
  for (const part of rel.split(sep)) {
    if (part === '') continue;
    cursor = join(cursor, part);
    try {
      if (lstatSync(cursor).isSymbolicLink()) {
        throw new Error(`Refusing to write through the symbolic link ${display(root, cursor)}.`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') break;
      throw error;
    }
  }
}

function clip(text: string): string {
  return text.length <= MAX_TOOL_OUTPUT ? text : `${text.slice(0, MAX_TOOL_OUTPUT)}\n[output truncated]`;
}

function globToRegExp(pattern: string): RegExp {
  let out = '';
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index]!;
    if (char === '*') {
      if (pattern[index + 1] === '*') {
        index += 1;
        if (pattern[index + 1] === '/') {
          index += 1;
          out += '(?:.*/)?';
        } else {
          out += '.*';
        }
      } else {
        out += '[^/]*';
      }
    } else if (char === '?') {
      out += '[^/]';
    } else if (/[.+^$(){}|[\]\\]/.test(char)) {
      out += `\\${char}`;
    } else {
      out += char;
    }
  }
  return new RegExp(`^${out}$`);
}

function* walk(root: string, start: string, depth = 8): Generator<string> {
  if (depth <= 0) return;
  let entries;
  try {
    entries = readdirSync(start, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.name === '.' || entry.name === '..') continue;
    const path = join(start, entry.name);
    if (entry.isDirectory()) {
      if (SKIPPED_DIRS.has(entry.name)) continue;
      yield* walk(root, path, depth - 1);
    } else if (entry.isFile()) {
      yield relative(root, path);
    }
  }
}

function readText(target: string): string {
  const info = statSync(target);
  if (!info.isFile()) throw new Error(`${display(dirname(target), target)} is not a file.`);
  if (info.size > MAX_READ_BYTES) throw new Error(`File is larger than ${MAX_READ_BYTES} bytes.`);
  return readFileSync(target, 'utf8');
}

async function listTool(root: string, args: Record<string, unknown>): Promise<LocalToolResult> {
  const target = contained(root, args['path']);
  const entries = readdirSync(target, { withFileTypes: true }).slice(0, 500);
  const lines = entries.map((entry) => {
    if (entry.isDirectory()) return `${entry.name}/`;
    try {
      return `${entry.name}\t${statSync(join(target, entry.name)).size}`;
    } catch {
      return entry.name;
    }
  });
  return { text: `${display(root, target)}:\n${lines.join('\n')}` };
}

async function readTool(root: string, args: Record<string, unknown>): Promise<LocalToolResult> {
  const target = contained(root, args['file_path']);
  const text = readText(target);
  const offset = Math.max(0, typeof args['offset'] === 'number' ? Math.floor(args['offset']) : 0);
  const limit = typeof args['limit'] === 'number' ? Math.max(1, Math.min(MAX_READ_LINES, Math.floor(args['limit']))) : MAX_READ_LINES;
  const lines = text.split('\n');
  const slice = lines.slice(offset, offset + limit);
  const numbered = slice.map((line, index) => `${offset + index + 1}\t${line}`).join('\n');
  return { text: `${display(root, target)} (${lines.length} lines)\n${numbered}` };
}

async function globTool(root: string, args: Record<string, unknown>): Promise<LocalToolResult> {
  const pattern = typeof args['pattern'] === 'string' ? args['pattern'] : '**/*';
  const start = contained(root, args['path']);
  const matcher = globToRegExp(pattern);
  const matches: string[] = [];
  let seen = 0;
  for (const path of walk(root, start)) {
    seen += 1;
    if (seen > MAX_WALK_ENTRIES) break;
    if (matcher.test(path)) matches.push(path);
    if (matches.length >= MAX_SEARCH_RESULTS) break;
  }
  return { text: matches.length === 0 ? `No files matched ${pattern}.` : matches.join('\n') };
}

async function grepTool(root: string, args: Record<string, unknown>): Promise<LocalToolResult> {
  const pattern = typeof args['pattern'] === 'string' ? args['pattern'] : '';
  const start = contained(root, args['path']);
  let regex: RegExp;
  try {
    regex = new RegExp(pattern, 'i');
  } catch (error) {
    return { text: `Invalid pattern: ${(error as Error).message}`, isError: true };
  }
  const include = typeof args['include'] === 'string' && args['include'] !== '' ? globToRegExp(args['include']) : undefined;
  const results: string[] = [];
  let seen = 0;
  for (const path of walk(root, start)) {
    if (include !== undefined && !include.test(path)) continue;
    if (SKIPPED_FILES.test(path)) continue;
    seen += 1;
    if (seen > MAX_WALK_ENTRIES) break;
    let text: string;
    try {
      const info = statSync(join(root, path));
      if (info.size > MAX_READ_BYTES) continue;
      text = readFileSync(join(root, path), 'utf8');
    } catch {
      continue;
    }
    const lines = text.split('\n');
    for (let index = 0; index < lines.length; index += 1) {
      if (!regex.test(lines[index]!)) continue;
      results.push(`${path}:${index + 1}:${lines[index]}`);
      if (results.length >= MAX_SEARCH_RESULTS) break;
    }
    if (results.length >= MAX_SEARCH_RESULTS) break;
  }
  return { text: results.length === 0 ? `No matches for ${pattern}.` : results.join('\n') };
}

async function writeTool(root: string, args: Record<string, unknown>): Promise<LocalToolResult> {
  const target = contained(root, args['file_path']);
  rejectSymlinkPath(root, target);
  const content = typeof args['content'] === 'string' ? args['content'] : '';
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content, 'utf8');
  return { text: `Wrote ${content.length} characters to ${display(root, target)}.` };
}

async function editTool(root: string, args: Record<string, unknown>): Promise<LocalToolResult> {
  const target = contained(root, args['file_path']);
  rejectSymlinkPath(root, target);
  const oldString = typeof args['old_string'] === 'string' ? args['old_string'] : '';
  const newString = typeof args['new_string'] === 'string' ? args['new_string'] : '';
  if (oldString === '') return { text: 'old_string must not be empty.', isError: true };
  const text = readText(target);
  const count = text.split(oldString).length - 1;
  if (count === 0) return { text: `old_string was not found in ${display(root, target)}.`, isError: true };
  if (count > 1 && args['replace_all'] !== true) {
    return { text: `old_string appears ${count} times; pass replace_all or a longer old_string.`, isError: true };
  }
  const next = args['replace_all'] === true ? text.split(oldString).join(newString) : text.replace(oldString, newString);
  writeFileSync(target, next, 'utf8');
  return { text: `Edited ${display(root, target)} (${count} replacement${count === 1 ? '' : 's'}).` };
}

function runBash(root: string, args: Record<string, unknown>, signal: AbortSignal): Promise<LocalToolResult> {
  const command = typeof args['command'] === 'string' ? args['command'] : '';
  if (command.trim() === '') return Promise.resolve({ text: 'command must not be empty.', isError: true });
  const timeout = typeof args['timeout_ms'] === 'number' ? Math.max(1_000, Math.min(600_000, Math.floor(args['timeout_ms']))) : 120_000;
  return new Promise((resolvePromise) => {
    const child = spawn('/bin/bash', ['-lc', command], {
      cwd: root,
      env: { PATH: process.env['PATH'] ?? '/usr/local/bin:/usr/bin:/bin', HOME: process.env['HOME'] ?? root, LANG: process.env['LANG'] ?? 'en_US.UTF-8' },
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    });
    let output = '';
    const collect = (chunk: Buffer): void => {
      output += chunk.toString('utf8');
      if (output.length > MAX_TOOL_OUTPUT) output = output.slice(0, MAX_TOOL_OUTPUT);
    };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    let done = false;
    const finish = (result: LocalToolResult): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      resolvePromise(result);
    };
    const abort = (): void => {
      if (child.pid !== undefined) {
        try { process.kill(-child.pid, 'SIGTERM'); } catch { child.kill('SIGTERM'); }
      }
      finish({ text: `${clip(output)}\n[canceled]`, isError: true });
    };
    const timer = setTimeout(() => {
      if (child.pid !== undefined) {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
      }
      finish({ text: `${clip(output)}\n[timed out after ${timeout} ms]`, isError: true });
    }, timeout);
    if (signal.aborted) {
      abort();
      return;
    }
    signal.addEventListener('abort', abort, { once: true });
    child.on('error', (error) => finish({ text: `Could not run the command: ${error.message}`, isError: true }));
    child.on('close', (code) => finish({ text: clip(output) === '' ? `Exited with code ${String(code)}.` : clip(output), ...(code === 0 ? {} : { isError: true }) }));
  });
}

/** The tools a Chat Completions provider gets: its own loop has no file or shell access at all. */
export function localToolDefinitions(root: string): LocalToolDefinition[] {
  return [
    {
      name: 'list_files',
      description: 'List the files and folders at a project path. Takes no path to list the project root.',
      parameters: schema({ path: z.string().optional() }),
      kind: 'read',
      approval: 'never',
      run: (args) => listTool(root, args),
    },
    {
      name: 'Read',
      description: 'Read a text file in the project, with line numbers. Use offset and limit to page through large files.',
      parameters: schema({ file_path: z.string(), offset: z.number().int().min(0).optional(), limit: z.number().int().min(1).optional() }),
      kind: 'read',
      approval: 'never',
      run: (args) => readTool(root, args),
    },
    {
      name: 'Glob',
      description: 'Find project files whose path matches a glob such as src/**/*.tsx.',
      parameters: schema({ pattern: z.string(), path: z.string().optional() }),
      kind: 'search',
      approval: 'never',
      run: (args) => globTool(root, args),
    },
    {
      name: 'Grep',
      description: 'Search project files for a regular expression, returning path:line:text matches.',
      parameters: schema({ pattern: z.string(), path: z.string().optional(), include: z.string().optional() }),
      kind: 'search',
      approval: 'never',
      run: (args) => grepTool(root, args),
    },
    {
      name: 'Write',
      description: 'Write a file, creating parent folders. Overwrites the whole file. Prefer Edit for a change to an existing file.',
      parameters: schema({ file_path: z.string(), content: z.string() }),
      kind: 'edit',
      approval: 'always',
      run: (args) => writeTool(root, args),
    },
    {
      name: 'Edit',
      description: 'Replace an exact string in a file. old_string must appear once unless replace_all is true.',
      parameters: schema({ file_path: z.string(), old_string: z.string(), new_string: z.string(), replace_all: z.boolean().optional() }),
      kind: 'edit',
      approval: 'always',
      run: (args) => editTool(root, args),
    },
    {
      name: 'Bash',
      description: 'Run a shell command in the project folder and return its combined output. Never run an interactive command.',
      parameters: schema({ command: z.string(), timeout_ms: z.number().int().min(1000).max(600000).optional() }),
      kind: 'execute',
      approval: 'always',
      run: (args, signal) => runBash(root, args, signal),
    },
  ];
}
