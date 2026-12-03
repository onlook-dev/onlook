import { isAbsolute, relative, resolve, sep } from 'node:path';
import { STARTER_SERVER_FILE } from '../starter/scaffold.js';
import { isEnvFile } from '../workspace/env-files.js';

export const FILE_LIMIT_BYTES = 1_000_000;
export const FIRST_PAGE_FILE_LIMIT = 10;
export const FIRST_PAGE_ENTRY = 'index.html';

type Checked = { ok: true; relative: string } | { ok: false; reason: string };

const QUOTES = '"\'`“”‘’';

function quotedName(asked: string): string | undefined {
  const part = asked.split(/[\\/]/).find((name) => name.length > 0 && (QUOTES.includes(name[0]!) || QUOTES.includes(name[name.length - 1]!)));
  if (part === undefined) return undefined;
  const bare = [...QUOTES].reduce((name, quote) => name.split(quote).join(''), asked);
  return `${asked} has quote marks in the name ${part}, so it would make a file no page loads. Name it ${bare}.`;
}

function leftAlone(relativePath: string): string | undefined {
  const parts = relativePath.split(sep);
  if (parts.includes('.git')) return `${relativePath} is inside .git, which Onlook's file tools leave alone.`;
  if (isEnvFile(parts.join('/'))) return `${relativePath} is an environment file, which Onlook's file tools leave alone: it may hold secrets.`;
  return undefined;
}

function relativeProjectPath(asked: string): Checked {
  if (asked.includes('\0')) return { ok: false, reason: 'The path holds a NUL character.' };
  const quoted = quotedName(asked);
  if (quoted !== undefined) return { ok: false, reason: quoted };
  if (isAbsolute(asked)) return { ok: false, reason: `${asked} is absolute; give a path relative to the Project.` };
  const step = relative('/project', resolve('/project', asked));
  if (step.startsWith('..') || isAbsolute(step)) return { ok: false, reason: `${asked} leads out of the Project.` };
  const alone = leftAlone(step);
  if (alone !== undefined) return { ok: false, reason: alone };
  return { ok: true, relative: step };
}

export function checkFirstPage(files: Readonly<Record<string, string>>): { ok: true; paths: string[] } | { ok: false; reason: string } {
  const names = Object.keys(files);
  if (names.length === 0 || names.length > FIRST_PAGE_FILE_LIMIT) {
    return { ok: false, reason: `files holds ${String(names.length)} files; a first page takes 1 to ${String(FIRST_PAGE_FILE_LIMIT)}.` };
  }
  const total = Object.values(files).reduce((sum, content) => sum + Buffer.byteLength(content, 'utf8'), 0);
  if (total > FILE_LIMIT_BYTES) return { ok: false, reason: `files holds ${String(total)} bytes; a first page takes up to ${String(FILE_LIMIT_BYTES)} in all.` };
  const paths: string[] = [];
  for (const name of names) {
    const checked = relativeProjectPath(name);
    if (!checked.ok) return checked;
    if (checked.relative === '') return { ok: false, reason: `${name} names the folder itself, not a file.` };
    if (checked.relative === STARTER_SERVER_FILE) return { ok: false, reason: `${STARTER_SERVER_FILE} is Onlook's server for the folder; leave it out of files.` };
    paths.push(checked.relative);
  }
  if (!paths.includes(FIRST_PAGE_ENTRY)) {
    return { ok: false, reason: `files has no ${FIRST_PAGE_ENTRY} at the top of the folder, and that is the page the Frame opens. Add one.` };
  }
  return { ok: true, paths };
}
