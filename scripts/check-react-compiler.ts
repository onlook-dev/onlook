import { execFile } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { availableParallelism } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { transformAsync, type PluginItem } from '@babel/core';

const repoRoot = join(import.meta.dirname, '..');

const BASELINE = 'scripts/check-react-compiler.baseline.txt';
const FIELD = ' | ';

/** The sources the renderer build hands to the React Compiler, minus its dependencies and its tests. */
const ROOTS = [
  'apps/studio/src/renderer/src',
  'apps/studio/src/renderer/lab',
  'packages/chat-ui/src',
  'packages/events/src',
  'packages/git-ui/src',
  'packages/i18n/src',
  'packages/onboarding-ui/src',
];
const COMPILED = /\.(ts|tsx)$/;
const SKIP = /(\.d\.ts|\.test\.ts|\.test\.tsx|\.pty\.ts)$/;
/** The compiler's own words for "this function keeps its renders"; every other event it logs is progress. */
const BAILED = new Set(['CompileError', 'CompileDiagnostic', 'CompileSkip', 'PipelineError']);

export interface Bailout {
  readonly file: string;
  readonly line: number;
  readonly category: string;
  readonly reason: string;
}

export interface Scan {
  readonly files: number;
  readonly compiled: number;
  readonly bailouts: readonly Bailout[];
}

interface CompilerDiagnostic {
  category?: string;
  reason?: string;
  description?: string;
}

interface CompilerEvent {
  kind: string;
  fnLoc?: { start?: { line?: number } } | null;
  detail?: (CompilerDiagnostic & { options?: CompilerDiagnostic }) | null;
}

/** The renderer's own compiler, so the scan and the build can never disagree about which version decided (ONL-3452). */
function reactCompiler(): PluginItem {
  const resolve = createRequire(join(repoRoot, 'apps/studio/package.json'));
  return resolve('babel-plugin-react-compiler') as PluginItem;
}

export function bailoutKey(bailout: Bailout): string {
  return [bailout.file, bailout.category, bailout.reason].join(FIELD);
}

export function parseBaseline(text: string): string[] {
  return text.split('\n').filter((line) => line !== '');
}

export function formatBaseline(keys: readonly string[]): string {
  return [...new Set(keys)].sort().map((key) => `${key}\n`).join('');
}

function readBaseline(): string[] {
  const path = join(repoRoot, BASELINE);
  return existsSync(path) ? parseBaseline(readFileSync(path, 'utf8')) : [];
}

export type Violation =
  | { readonly kind: 'new'; readonly bailout: Bailout }
  | { readonly kind: 'stale'; readonly key: string };

export function compare(bailouts: readonly Bailout[], baseline: readonly string[]): Violation[] {
  const listed = new Set(baseline);
  const found = new Set(bailouts.map(bailoutKey));
  const violations: Violation[] = [];
  const reported = new Set<string>();
  for (const bailout of bailouts) {
    const key = bailoutKey(bailout);
    if (listed.has(key) || reported.has(key)) continue;
    reported.add(key);
    violations.push({ kind: 'new', bailout });
  }
  for (const key of [...listed].sort()) {
    if (!found.has(key)) violations.push({ kind: 'stale', key });
  }
  return violations;
}

function sourceFiles(dir: string, out: string[]): string[] {
  for (const entry of readdirSync(dir)) {
    if (entry.startsWith('.')) continue;
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) sourceFiles(path, out);
    else if (COMPILED.test(entry) && !SKIP.test(entry)) out.push(path);
  }
  return out;
}

export function compiledSources(): string[] {
  const files = ROOTS.flatMap((root) => sourceFiles(join(repoRoot, root), []))
    .map((path) => path.slice(repoRoot.length + 1))
    .sort();
  if (files.length === 0) throw new Error('check-react-compiler: the compiled sources came back empty');
  return files;
}

function diagnostic(event: CompilerEvent, file: string): Bailout {
  const detail = event.detail ?? {};
  const options = detail.options ?? detail;
  const text = options.reason ?? options.description ?? detail.reason ?? event.kind;
  return {
    file,
    line: event.fnLoc?.start?.line ?? 0,
    category: options.category ?? (event.kind === 'CompileSkip' ? 'Skip' : event.kind),
    reason: text.replace(/\s+/g, ' ').replaceAll('|', '/').trim().slice(0, 140),
  };
}

export async function scan(files: readonly string[]): Promise<Scan> {
  const plugin = reactCompiler();
  const bailouts: Bailout[] = [];
  let compiled = 0;
  for (const file of files) {
    const events: CompilerEvent[] = [];
    try {
      await transformAsync(readFileSync(join(repoRoot, file), 'utf8'), {
        filename: file,
        babelrc: false,
        configFile: false,
        parserOpts: { plugins: ['jsx', 'typescript'] },
        plugins: [
          [plugin, { target: '19', logger: { logEvent: (_file: unknown, event: CompilerEvent) => events.push(event) } }],
        ],
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      bailouts.push({ file, line: 0, category: 'Throw', reason: message.split('\n')[0]?.slice(0, 140) ?? '' });
      continue;
    }
    for (const event of events) {
      if (event.kind === 'CompileSuccess') compiled += 1;
      else if (BAILED.has(event.kind)) bailouts.push(diagnostic(event, file));
    }
  }
  return { files: files.length, compiled, bailouts };
}

function shardOf(argv: readonly string[]): { index: number; total: number } | undefined {
  const flag = argv.find((arg) => arg.startsWith('--shard='))?.slice('--shard='.length);
  const [index, total] = (flag ?? '').split('/').map(Number);
  if (index === undefined || total === undefined || !Number.isInteger(index) || !Number.isInteger(total)) return undefined;
  return { index, total };
}

/** Babel holds one core per process, so the scan splits across processes rather than awaiting itself. */
async function scanInParallel(files: readonly string[]): Promise<Scan> {
  const total = Math.max(1, Math.min(8, availableParallelism() - 1));
  if (total === 1) return scan(files);
  const run = promisify(execFile);
  const self = fileURLToPath(import.meta.url);
  const shards = await Promise.all(
    Array.from({ length: total }, (_unused, index) =>
      run(process.execPath, [self, `--shard=${String(index)}/${String(total)}`], {
        cwd: repoRoot,
        maxBuffer: 64 * 1024 * 1024,
      }).then(({ stdout }) => JSON.parse(stdout) as Scan),
    ),
  );
  return {
    files: shards.reduce((sum, shard) => sum + shard.files, 0),
    compiled: shards.reduce((sum, shard) => sum + shard.compiled, 0),
    bailouts: shards.flatMap((shard) => shard.bailouts),
  };
}

// Unguarded, an import would compile the renderer inside the test run.
if (import.meta.main) {
  const files = compiledSources();
  const shard = shardOf(process.argv);
  if (shard) {
    const part = files.filter((_unused, index) => index % shard.total === shard.index);
    process.stdout.write(JSON.stringify(await scan(part)));
  } else {
    const found = await scanInParallel(files);
    const keys = found.bailouts.map(bailoutKey);

    // Drops the baseline lines whose bail-out is gone; it never adds one.
    if (process.argv.includes('--prune-baseline')) {
      const live = new Set(keys);
      writeFileSync(join(repoRoot, BASELINE), formatBaseline(readBaseline().filter((key) => live.has(key))));
    }

    const violations = compare(found.bailouts, readBaseline());
    const listed = new Set(keys).size;
    if (violations.length === 0) {
      console.log(
        `check-react-compiler: ${String(found.compiled)} function(s) compiled across ${String(found.files)} file(s); ${String(listed)} baselined bail-out(s) held.`,
      );
    } else {
      console.log(`check-react-compiler: ${String(violations.length)} bail-out violation(s):`);
      for (const violation of violations) {
        if (violation.kind === 'stale') {
          console.log(`  ${BASELINE}`);
          console.log(`    lists '${violation.key}', a bail-out that is gone`);
          console.log('    drop the line: bun run check:react-compiler --prune-baseline');
          continue;
        }
        const { bailout } = violation;
        console.log(`  ${bailout.file}:${String(bailout.line)}`);
        console.log(`    does not compile — ${bailout.category}: ${bailout.reason}`);
        console.log(`    not in ${BASELINE}, which only shrinks`);
      }
      process.exitCode = 1;
    }
  }
}
