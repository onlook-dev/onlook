import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { ROOTS, collectTestFiles } from './test-unit';

export interface Lane {
  lane: 'light' | 'full';
  reason: string;
  unit: string[];
  pty: string[];
}

const DOC = /\.md$/i;
export const TEST = /(?:[._](?:test|spec)|\.(?:pty|e2e|live))\.[cm]?[jt]sx?$/;
const SNAPSHOT = /^(?:(.*)\/)?__snapshots__\/([^/]+)\.snap$/;
const PTY_SUITE = /^apps\/studio\/src\/main\/.+\.pty\.ts$/;
const PLAIN_PATH = /^[\w@+.-]+(?:\/[\w@+.-]+)*$/;

const full = (reason: string): Lane => ({ lane: 'full', reason, unit: [], pty: [] });

function windowsSuites(root: string): string {
  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { scripts?: Record<string, string> };
  const script = manifest.scripts?.['test:windows'];
  if (!script) throw new Error('package.json has no test:windows script');
  return script;
}

export function chooseLane(changed: readonly string[], root: string): Lane {
  if (changed.length === 0) return full('no changed files');
  const windows = windowsSuites(root);
  const touched = new Set<string>();
  for (const path of changed) {
    if (!PLAIN_PATH.test(path)) return full(`${JSON.stringify(path)} is not a plain path`);
    if (windows.includes(path)) return full(`${path} runs on the Windows runner`);
    const snapshot = SNAPSHOT.exec(path);
    if (snapshot) touched.add(snapshot[1] ? `${snapshot[1]}/${snapshot[2]}` : snapshot[2]!);
    else if (TEST.test(path)) touched.add(path);
    else if (!DOC.test(path)) return full(`${path} is not a doc or a test`);
  }
  const docs = changed.filter((path) => DOC.test(path)).map((path) => basename(path));
  const unit = collectTestFiles(root, ROOTS)
    .filter((file) => touched.has(file) || docs.some((doc) => readFileSync(join(root, file), 'utf8').includes(doc)))
    .sort();
  const pty = [...touched].filter((file) => PTY_SUITE.test(file) && existsSync(join(root, file))).sort();
  return { lane: 'light', reason: 'only docs and tests changed', unit, pty };
}

function pullRequestFiles(root: string): string[] {
  const git = (...args: string[]): string => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
  git('rev-parse', '--verify', '--quiet', 'HEAD^2');
  return git('diff', '--name-only', '--no-renames', '-z', 'HEAD^1', 'HEAD').split('\0').filter(Boolean);
}

export function laneFor(event: string | undefined, root: string, changedFiles = pullRequestFiles): Lane {
  if (event !== 'pull_request') return full(`a ${event ?? 'local'} run`);
  try {
    return chooseLane(changedFiles(root), root);
  } catch (error) {
    return full(`the changed files could not be read: ${error instanceof Error ? error.message : String(error)}`);
  }
}

if (import.meta.main) {
  const result = laneFor(process.env['GITHUB_EVENT_NAME'], join(import.meta.dirname, '..'));
  console.log(`${result.lane} lane: ${result.reason}`);
  for (const file of [...result.unit, ...result.pty]) console.log(`  ${file}`);
  const output = process.env['GITHUB_OUTPUT'];
  if (output) appendFileSync(output, `lane=${result.lane}\nunit=${result.unit.join(' ')}\npty=${result.pty.join(' ')}\n`);
}
