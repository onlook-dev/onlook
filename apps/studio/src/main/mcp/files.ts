import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync, unlinkSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { writeAtomicFile } from '../fs-atomic.js';
import { STARTER_SERVER_FILE } from '../starter/scaffold.js';
import type { OutsideAgentErrorReason } from '../telemetry/events.js';
import { macFor } from './clients.js';
import { opensAsItsOwnProject } from './nested.js';
import type { WhyNot } from './blank-projects.js';
import { isWindowsDeviceName } from '../workspace/naming.js';

export const FILE_LIMIT_BYTES = 1_000_000;
export const FIRST_PAGE_FILE_LIMIT = 10;
export const FIRST_PAGE_ENTRY = 'index.html';
export const PAGE_FILE_TYPES = ['html', 'css', 'js', 'svg', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'ico', 'txt'] as const;
const LIST_LIMIT = 500;
const READ_LINE_LIMIT = 2_000;
const NAME_LIMIT = 64;
const DEPTH_LIMIT = 8;
const FOLDER_NAME = /^[a-z0-9_][a-z0-9_-]*$/;
const FILE_NAME = /^[a-z0-9_][a-z0-9_-]*(\.[a-z0-9_-]+)*$/;

type Refused = { ok: false } & WhyNot;
type Checked = { ok: true; relative: string } | Refused;

export type FileReach = { kind: 'page' } | { kind: 'project'; keepsOnlookServer: boolean };

export const PAGE_FILES: FileReach = { kind: 'page' };

const NAME_RULE =
  "Onlook's file tools take names of ASCII letters, digits, - and _ that don't start with -, with dots only in a file's name and only between its parts, " +
  `and files of these types: ${PAGE_FILE_TYPES.join(', ')}.`;

function nameRefusal(name: string, kind: 'folder' | 'file'): string | undefined {
  const lower = name.toLowerCase();
  if (name.length > NAME_LIMIT || !(kind === 'folder' ? FOLDER_NAME : FILE_NAME).test(lower) || isWindowsDeviceName(lower)) {
    return `${JSON.stringify(name)} is not a plain ${kind} name.`;
  }
  if (lower === 'node_modules') return 'node_modules is left alone: code is loaded from there.';
  return undefined;
}

function fileRefusal(name: string): string | undefined {
  const lower = name.toLowerCase();
  if (!PAGE_FILE_TYPES.some((type) => lower.endsWith(`.${type}`))) return `${name} is not a type of file a static page is made of.`;
  if (lower.includes('.config.')) return `${name} is a tool's config, which that tool runs.`;
  return undefined;
}

const GIT_REPOSITORY_NAMES = new Set(['.git', 'git~1']);

function namesGitRepository(name: string): boolean {
  return GIT_REPOSITORY_NAMES.has(name.toLowerCase().split(':')[0]!.replace(/[. ]+$/, ''));
}

function projectPartRefusal(part: string): string | undefined {
  if (part === '..') return 'It leads out of the Project.';
  if (part.includes('\0')) return `${JSON.stringify(part)} is not a name a file can have.`;
  if (namesGitRepository(part)) return "It is in the Project's git repository, which Onlook's file tools don't reach.";
  return undefined;
}

function checkParts(parts: readonly string[], file: boolean, reach: FileReach): string | undefined {
  if (reach.kind === 'project') {
    if (file && parts.length === 0) return 'It names no file.';
    for (const part of parts) {
      const refused = projectPartRefusal(part);
      if (refused !== undefined) return refused;
    }
    return undefined;
  }
  if (parts.length > DEPTH_LIMIT) return `It is more than ${String(DEPTH_LIMIT)} folders deep.`;
  const folders = file ? parts.slice(0, -1) : parts;
  for (const folder of folders) {
    const refused = nameRefusal(folder, 'folder');
    if (refused !== undefined) return refused;
  }
  if (!file) return undefined;
  const leaf = parts.at(-1);
  return leaf === undefined ? 'It names no file.' : nameRefusal(leaf, 'file') ?? fileRefusal(leaf);
}

const partsOf = (path: string): string[] => path.split(/[\\/]/).filter((part) => part !== '' && part !== '.');
const namesFolder = (asked: string): boolean => /[\\/]$/.test(asked);

function keepsOnlookServer(relativePath: string, reach: FileReach): boolean {
  return reach.kind === 'project' && reach.keepsOnlookServer && relativePath.toLowerCase() === STARTER_SERVER_FILE;
}

function checkRelative(asked: string, file: boolean, reach: FileReach = PAGE_FILES): Checked {
  if (file && namesFolder(asked)) return { ok: false, errorReason: 'invalid_input', reason: `${asked} names a folder, not a file.` };
  const parts = partsOf(asked);
  const refused = checkParts(parts, file, reach);
  if (refused !== undefined) return { ok: false, errorReason: parts.length === 0 ? 'invalid_input' : 'not_allowed', reason: `Onlook refused ${JSON.stringify(asked)}. ${refused}${reach.kind === 'page' ? ` ${NAME_RULE}` : ''}` };
  const relativePath = parts.join('/');
  if (keepsOnlookServer(relativePath, reach)) return { ok: false, errorReason: 'not_allowed', reason: `${STARTER_SERVER_FILE} is the server Onlook serves this Project with; leave it as it is.` };
  return { ok: true, relative: relativePath };
}

export function checkFirstPage(files: Readonly<Record<string, string>>, mac = macFor('local')): { ok: true; files: Record<string, string> } | Refused {
  const names = Object.keys(files);
  if (names.length === 0 || names.length > FIRST_PAGE_FILE_LIMIT) {
    return { ok: false, errorReason: 'not_allowed', reason: `files holds ${String(names.length)} files; a first page takes 1 to ${String(FIRST_PAGE_FILE_LIMIT)}.` };
  }
  const total = Object.values(files).reduce((sum, content) => sum + Buffer.byteLength(content, 'utf8'), 0);
  if (total > FILE_LIMIT_BYTES) return { ok: false, errorReason: 'not_allowed', reason: `files holds ${String(total)} bytes; a first page takes up to ${String(FILE_LIMIT_BYTES)} in all.` };
  const checkedFiles: Record<string, string> = {};
  const seen = new Map<string, string>();
  for (const name of names) {
    const checked = isAbsolute(name) ? { ok: false as const, errorReason: 'invalid_input' as const, reason: `${name} is absolute; give a path relative to the Project.` } : checkRelative(name, true);
    if (!checked.ok) return checked;
    const key = checked.relative.toLowerCase();
    const earlier = seen.get(key);
    if (earlier !== undefined) return { ok: false, errorReason: 'invalid_input', reason: `${earlier} and ${name} name the same file on ${mac}; give each file once.` };
    seen.set(key, name);
    checkedFiles[checked.relative] = files[name]!;
  }
  if (!(FIRST_PAGE_ENTRY in checkedFiles)) {
    return { ok: false, errorReason: 'invalid_input', reason: `files has no ${FIRST_PAGE_ENTRY} at the top of the folder, and that is the page the Frame opens. Add one.` };
  }
  return { ok: true, files: checkedFiles };
}

type ProjectPath = { ok: true; path: string; relative: string; resolved: string; onDisk: string } | Refused;

function inside(outer: string, inner: string): boolean {
  return inner === outer || inner.startsWith(outer.endsWith(sep) ? outer : outer + sep);
}

function deepestExisting(path: string): string {
  let current = path;
  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return current;
}

function projectRoot(project: string): string | undefined {
  try {
    return realpathSync.native(project);
  } catch {
    return undefined;
  }
}

function folderOnTheWayRefusal(root: string, target: string, asked: string): string | undefined {
  for (let folder = dirname(target); folder !== root && inside(root, folder); folder = dirname(folder)) {
    const found = lstatSync(folder, { throwIfNoEntry: false });
    if (found === undefined) continue;
    const followed = statSync(folder, { throwIfNoEntry: false });
    if (followed === undefined) return `${asked} leads through a link to a folder that doesn't exist.`;
    if (!followed.isDirectory()) return `${asked} goes through ${relative(root, folder)}, which is a file, not a folder.`;
  }
  return undefined;
}

function projectFilePath(project: string, asked: string, file: boolean, reach: FileReach): ProjectPath {
  const root = projectRoot(project);
  if (root === undefined) return { ok: false, errorReason: 'project_gone', reason: `The Project's folder ${project} is gone.` };
  let wanted = asked;
  if (isAbsolute(asked)) {
    const absolute = resolve(asked);
    const base = inside(root, absolute) ? root : inside(project, absolute) ? project : undefined;
    if (base === undefined) return { ok: false, errorReason: 'not_allowed', reason: `${asked} is outside the Project at ${root}; Onlook's file tools reach only the Project's own files.` };
    wanted = relative(base, absolute);
  }
  const checked = checkRelative(wanted, file, reach);
  if (!checked.ok) return checked;
  const target = join(root, ...checked.relative.split('/'));
  const onTheWay = folderOnTheWayRefusal(root, target, asked);
  if (onTheWay !== undefined) return { ok: false, errorReason: 'not_found', reason: onTheWay };
  const existing = deepestExisting(target);
  let real: string;
  try {
    real = realpathSync.native(existing);
  } catch {
    return { ok: false, errorReason: 'onlook_failed', reason: `Onlook could not resolve ${asked}.` };
  }
  if (!inside(root, real)) return { ok: false, errorReason: 'not_allowed', reason: `${asked} leads through a link out of the Project.` };
  const onDiskParts = partsOf(join(relative(root, real), relative(existing, target)));
  const onDisk = checkParts(onDiskParts, file, reach) ?? (keepsOnlookServer(onDiskParts.join('/'), reach) ? `${STARTER_SERVER_FILE} is the server Onlook serves this Project with.` : undefined);
  if (onDisk !== undefined) return { ok: false, errorReason: 'not_allowed', reason: `${asked} leads through a link to a name Onlook's file tools leave alone. ${onDisk}` };
  return { ok: true, path: target, relative: checked.relative === '' ? '.' : checked.relative, resolved: existing === target ? real : target, onDisk: join(real, relative(existing, target)) };
}

/** Where `asked` lands once every link on the way is followed, or undefined when the file tools would refuse it anyway. */
export function projectFileOnDisk(project: string, asked: string, file: boolean, reach: FileReach): string | undefined {
  const found = projectFilePath(project, asked, file, reach);
  return found.ok ? found.onDisk : undefined;
}

/** `changed` is the whole path of the file a save or a delete changed. */
export type FileReply = { ok: true; text: string; changed?: string } | { ok: false; text: string; errorReason: OutsideAgentErrorReason };

function isBinary(buffer: Buffer): boolean {
  return buffer.subarray(0, 8_192).includes(0);
}

function listedEntry(name: string, rel: string, reach: FileReach): boolean {
  if (reach.kind === 'page') return nameRefusal(name, 'file') === undefined && rel !== STARTER_SERVER_FILE;
  return !namesGitRepository(name) && !keepsOnlookServer(rel.split(sep).join('/'), reach);
}

const OWN_PROJECT_MARK = '(a git worktree or repository of its own; open_folder opens it as a Project of its own)';

const opensFolder = (name: string, reach: FileReach): boolean => reach.kind === 'page' || name.toLowerCase() !== 'node_modules';

export function listFiles(project: string, asked: string, depth: number, reach: FileReach = PAGE_FILES): FileReply {
  const start = projectFilePath(project, asked, false, reach);
  if (!start.ok) return { ok: false, text: start.reason, errorReason: start.errorReason };
  if (!existsSync(start.path) || !statSync(start.path).isDirectory()) return { ok: false, errorReason: 'not_found', text: `${asked} is not a folder in the Project.` };
  const root = realpathSync.native(project);
  const lines: string[] = [];
  let truncated = false;
  const walk = (dir: string, level: number): void => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (lines.length >= LIST_LIMIT) {
        truncated = true;
        return;
      }
      const full = join(dir, entry.name);
      const rel = relative(root, full);
      if (!listedEntry(entry.name, rel, reach)) continue;
      if (entry.isSymbolicLink()) lines.push(`${rel} -> link`);
      else if (entry.isDirectory()) {
        lines.push(reach.kind === 'project' && opensAsItsOwnProject(full, root) ? `${rel}/  ${OWN_PROJECT_MARK}` : `${rel}/`);
        if (level < depth && opensFolder(entry.name, reach)) walk(full, level + 1);
      } else if (entry.isFile()) lines.push(`${rel}  ${String(lstatSync(full).size)} B`);
    }
  };
  walk(start.path, 1);
  if (lines.length === 0) return { ok: true, text: `${start.relative} is empty.` };
  return { ok: true, text: [...lines, ...(truncated ? [`(stopped at ${String(LIST_LIMIT)} entries; list a subfolder to see more)`] : [])].join('\n') };
}

export function readFile(project: string, asked: string, offset?: number, limit?: number, reach: FileReach = PAGE_FILES): FileReply {
  const target = projectFilePath(project, asked, true, reach);
  if (!target.ok) return { ok: false, text: target.reason, errorReason: target.errorReason };
  if (!existsSync(target.path) || !statSync(target.path).isFile()) return { ok: false, errorReason: 'not_found', text: `${asked} is not a file in the Project.` };
  const size = statSync(target.path).size;
  if (size > FILE_LIMIT_BYTES) return { ok: false, errorReason: 'not_allowed', text: `${asked} is ${String(size)} bytes; Onlook reads files up to ${String(FILE_LIMIT_BYTES)}.` };
  const buffer = readFileSync(target.path);
  if (isBinary(buffer)) return { ok: false, errorReason: 'not_allowed', text: `${asked} is binary; Onlook's file tools read text.` };
  const lines = buffer.toString('utf8').split('\n');
  const first = Math.max(1, offset ?? 1);
  const shown = lines.slice(first - 1, first - 1 + Math.min(limit ?? READ_LINE_LIMIT, READ_LINE_LIMIT));
  const width = String(first + shown.length).length;
  const body = shown.map((line, index) => `${String(first + index).padStart(width)}\t${line}`).join('\n');
  return { ok: true, text: `${target.relative}, lines ${String(first)}-${String(first + shown.length - 1)} of ${String(lines.length)}\n${body}` };
}

function keptMode(path: string): { mode?: number } {
  const found = statSync(path, { throwIfNoEntry: false });
  return found?.isFile() === true ? { mode: found.mode & 0o777 } : {};
}

export function writeFile(project: string, asked: string, content: string, reach: FileReach = PAGE_FILES): FileReply {
  const target = projectFilePath(project, asked, true, reach);
  if (!target.ok) return { ok: false, text: target.reason, errorReason: target.errorReason };
  const bytes = Buffer.byteLength(content, 'utf8');
  if (bytes > FILE_LIMIT_BYTES) return { ok: false, errorReason: 'not_allowed', text: `The content is ${String(bytes)} bytes; Onlook writes files up to ${String(FILE_LIMIT_BYTES)}.` };
  if (existsSync(target.path) && statSync(target.path).isDirectory()) return { ok: false, errorReason: 'invalid_input', text: `${asked} is a folder.` };
  if (reach.kind === 'project') writeAtomicFile(target.resolved, content, keptMode(target.resolved));
  else writeAtomicFile(target.path, content);
  return { ok: true, text: `Wrote ${target.relative} (${String(bytes)} bytes).`, changed: target.resolved };
}

export function editFile(project: string, asked: string, oldText: string, newText: string, replaceAll: boolean, reach: FileReach = PAGE_FILES): FileReply {
  if (oldText === '') return { ok: false, errorReason: 'invalid_input', text: 'old_text is empty; to write a whole file, use write_project_file.' };
  const read = readFile(project, asked, 1, 1, reach);
  if (!read.ok) return read;
  const target = projectFilePath(project, asked, true, reach);
  if (!target.ok) return { ok: false, text: target.reason, errorReason: target.errorReason };
  const current = readFileSync(target.path, 'utf8');
  const count = current.split(oldText).length - 1;
  if (count === 0) return { ok: false, errorReason: 'text_not_matched', text: `old_text does not appear in ${target.relative}. Read the file and copy the text exactly, whitespace included.` };
  if (count > 1 && !replaceAll) return { ok: false, errorReason: 'text_not_matched', text: `old_text appears ${String(count)} times in ${target.relative}. Give more of the text around it so it matches once, or pass replace_all.` };
  const next = replaceAll ? current.split(oldText).join(newText) : current.replace(oldText, () => newText);
  const written = writeFile(project, asked, next, reach);
  if (!written.ok) return written;
  const replaced = replaceAll ? count : 1;
  return { ok: true, text: `Edited ${target.relative}: ${String(replaced)} replacement${replaced === 1 ? '' : 's'}.`, changed: target.resolved };
}

export function deleteFile(project: string, asked: string, reach: FileReach = PAGE_FILES): FileReply {
  const target = projectFilePath(project, asked, true, reach);
  if (!target.ok) return { ok: false, text: target.reason, errorReason: target.errorReason };
  const found = lstatSync(target.path, { throwIfNoEntry: false });
  if (found?.isFile() !== true) return { ok: false, errorReason: 'not_found', text: `${asked} is not a file in the Project.` };
  unlinkSync(target.path);
  return { ok: true, text: `Deleted ${target.relative}.`, changed: target.resolved };
}
