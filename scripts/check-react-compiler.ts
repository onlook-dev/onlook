import { execFile } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { availableParallelism } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { parseAsync, transformAsync, traverse, type Node, type PluginItem } from '@babel/core';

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
  readonly fn: string;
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
  fnLoc?: { start?: { line?: number; index?: number } } | null;
  detail?: (CompilerDiagnostic & { options?: CompilerDiagnostic }) | null;
}

/** The renderer's own compiler, so the scan and the build can never disagree about which version decided (ONL-3452). */
function reactCompiler(): PluginItem {
  const resolve = createRequire(join(repoRoot, 'apps/studio/package.json'));
  return resolve('babel-plugin-react-compiler') as PluginItem;
}

export function bailoutKey(bailout: Bailout): string {
  return [bailout.file, bailout.fn, bailout.category, bailout.reason].join(FIELD);
}

export type Baseline = ReadonlyMap<string, number>;

export function countBailouts(bailouts: readonly Bailout[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const bailout of bailouts) {
    const key = bailoutKey(bailout);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

export function parseBaseline(text: string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const line of text.split('\n')) {
    if (line === '') continue;
    const fields = line.split(FIELD);
    const count = Number(fields.pop());
    if (fields.length !== 4 || !Number.isInteger(count) || count < 1) {
      throw new Error(`check-react-compiler: ${BASELINE} holds a line that is not 'file | function | category | reason | count': ${line}`);
    }
    // Summed, not set: a merge that duplicates a line would otherwise drop a count.
    const key = fields.join(FIELD);
    counts.set(key, (counts.get(key) ?? 0) + count);
  }
  return counts;
}

export function formatBaseline(baseline: Baseline): string {
  return [...baseline]
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([key, count]) => `${key}${FIELD}${String(count)}\n`)
    .join('');
}

function readBaseline(): Baseline {
  const path = join(repoRoot, BASELINE);
  return existsSync(path) ? parseBaseline(readFileSync(path, 'utf8')) : new Map();
}

export type Violation =
  | { readonly kind: 'new'; readonly bailout: Bailout; readonly found: number }
  | { readonly kind: 'more'; readonly bailout: Bailout; readonly listed: number; readonly found: number }
  | { readonly kind: 'stale'; readonly key: string }
  | { readonly kind: 'fewer'; readonly key: string; readonly listed: number; readonly found: number };

export function compare(bailouts: readonly Bailout[], baseline: Baseline): Violation[] {
  const occurrences = new Map<string, { readonly first: Bailout; readonly all: Bailout[] }>();
  for (const bailout of bailouts) {
    const key = bailoutKey(bailout);
    const held = occurrences.get(key);
    if (held === undefined) occurrences.set(key, { first: bailout, all: [bailout] });
    else held.all.push(bailout);
  }
  const byKey = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);
  const violations: Violation[] = [];
  for (const [key, { first, all }] of [...occurrences].sort(([left], [right]) => byKey(left, right))) {
    const listed = baseline.get(key) ?? 0;
    if (listed === 0) violations.push({ kind: 'new', bailout: first, found: all.length });
    // Named by the first occurrence the baseline does not cover, which is the one to go and read.
    else if (all.length > listed) violations.push({ kind: 'more', bailout: all[listed] ?? first, listed, found: all.length });
  }
  for (const key of [...baseline.keys()].sort(byKey)) {
    const listed = baseline.get(key) ?? 0;
    const count = occurrences.get(key)?.all.length ?? 0;
    if (count === 0) violations.push({ kind: 'stale', key });
    else if (count < listed) violations.push({ kind: 'fewer', key, listed, found: count });
  }
  return violations;
}

/** Each key at the smaller of what it lists and what the scan found: pruning lowers a count and never raises one. */
export function prunedBaseline(baseline: Baseline, found: ReadonlyMap<string, number>): Baseline {
  const pruned = new Map<string, number>();
  for (const [key, listed] of baseline) {
    const count = Math.min(listed, found.get(key) ?? 0);
    if (count > 0) pruned.set(key, count);
  }
  return pruned;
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

interface FunctionSpan {
  readonly start: number;
  readonly end: number;
  readonly name: string;
}

function nameOf(node: Node, parent: Node | null): string | undefined {
  if ((node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression') && node.id) return node.id.name;
  if (parent?.type === 'VariableDeclarator' && parent.id.type === 'Identifier') return parent.id.name;
  if ((parent?.type === 'ObjectProperty' || parent?.type === 'ClassProperty') && parent.key.type === 'Identifier') return parent.key.name;
  if ((node.type === 'ClassMethod' || node.type === 'ObjectMethod') && node.key.type === 'Identifier') return node.key.name;
  return undefined;
}

/** A compile error names only where the function is, so the names come from a parse of the same source. */
async function functionSpans(code: string, file: string): Promise<FunctionSpan[]> {
  const ast = await parseAsync(code, {
    filename: file,
    babelrc: false,
    configFile: false,
    parserOpts: { plugins: ['jsx', 'typescript'] },
  });
  if (!ast) return [];
  const spans: FunctionSpan[] = [];
  traverse(ast, {
    Function(path) {
      const { start, end } = path.node;
      if (start === null || start === undefined || end === null || end === undefined) return;
      spans.push({ start, end, name: nameOf(path.node, path.parent) ?? '(anonymous)' });
    },
  });
  return spans;
}

/** The innermost function containing the compiler's location. */
function nameAt(spans: readonly FunctionSpan[], index: number): string | undefined {
  let held: FunctionSpan | undefined;
  for (const span of spans) {
    if (index < span.start || index > span.end) continue;
    if (held === undefined || span.end - span.start < held.end - held.start) held = span;
  }
  return held?.name;
}

/** One line, no `|`: the baseline's fields are split on it, and a line it cannot parse fails every later run. */
export function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').replaceAll('|', '/').trim().slice(0, 140);
}

function diagnostic(event: CompilerEvent, file: string, spans: readonly FunctionSpan[]): Bailout {
  const detail = event.detail ?? {};
  const options = detail.options ?? detail;
  const text = options.reason ?? options.description ?? detail.reason ?? event.kind;
  const index = event.fnLoc?.start?.index;
  const fn = index === undefined ? undefined : nameAt(spans, index);
  // A name that silently became '(anonymous)' would merge every bail-out in the file back into one key.
  if (fn === undefined) {
    throw new Error(`check-react-compiler: ${file} reported ${event.kind} at a location no function covers; the compiler's event shape changed`);
  }
  return {
    file,
    line: event.fnLoc?.start?.line ?? 0,
    fn,
    category: options.category ?? (event.kind === 'CompileSkip' ? 'Skip' : event.kind),
    reason: oneLine(text),
  };
}

export async function scan(files: readonly string[]): Promise<Scan> {
  const plugin = reactCompiler();
  const bailouts: Bailout[] = [];
  let compiled = 0;
  for (const file of files) {
    const events: CompilerEvent[] = [];
    const code = readFileSync(join(repoRoot, file), 'utf8');
    try {
      await transformAsync(code, {
        filename: file,
        babelrc: false,
        configFile: false,
        parserOpts: { plugins: ['jsx', 'typescript'] },
        plugins: [
          [plugin, { target: '19', logger: { logEvent: (_file: unknown, event: CompilerEvent) => events.push(event) } }],
        ],
      });
      const bailed = events.filter((event) => BAILED.has(event.kind));
      // Only where something bailed.
      const spans = bailed.length === 0 ? [] : await functionSpans(code, file);
      compiled += events.filter((event) => event.kind === 'CompileSuccess').length;
      for (const event of bailed) bailouts.push(diagnostic(event, file, spans));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      bailouts.push({ file, line: 0, fn: '(whole file)', category: 'Throw', reason: oneLine(message.split('\n')[0] ?? '') });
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
      }).then(
        ({ stdout }) => JSON.parse(stdout) as Scan,
        (error: unknown) => {
          throw new Error(`check-react-compiler: shard ${String(index)} of ${String(total)} failed: ${error instanceof Error ? error.message : String(error)}`);
        },
      ),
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

    if (process.argv.includes('--prune-baseline')) {
      const pruned = prunedBaseline(readBaseline(), countBailouts(found.bailouts));
      writeFileSync(join(repoRoot, BASELINE), formatBaseline(pruned));
    }

    const violations = compare(found.bailouts, readBaseline());
    const prune = 'bun run check:react-compiler --prune-baseline';
    if (violations.length === 0) {
      console.log(
        `check-react-compiler: ${String(found.compiled)} function(s) compiled across ${String(found.files)} file(s); ${String(found.bailouts.length)} baselined bail-out(s) held.`,
      );
    } else {
      console.log(`check-react-compiler: ${String(violations.length)} bail-out violation(s):`);
      for (const violation of violations) {
        if (violation.kind === 'stale') {
          console.log(`  ${BASELINE}`);
          console.log(`    lists '${violation.key}', a bail-out that is gone`);
          console.log(`    drop the line: ${prune}`);
          continue;
        }
        if (violation.kind === 'fewer') {
          console.log(`  ${BASELINE}`);
          console.log(`    lists '${violation.key}' ${String(violation.listed)} time(s), and ${String(violation.found)} remain(s)`);
          console.log(`    lower the count: ${prune}`);
          continue;
        }
        const { bailout } = violation;
        console.log(`  ${bailout.file}:${String(bailout.line)} — ${bailout.fn}`);
        console.log(`    does not compile — ${bailout.category}: ${bailout.reason}`);
        if (violation.kind === 'more') {
          console.log(`    happens ${String(violation.found)} time(s) there; ${BASELINE} lists ${String(violation.listed)}, and only shrinks`);
        } else {
          console.log(`    not in ${BASELINE}, which only shrinks; it happens ${String(violation.found)} time(s)`);
        }
      }
      process.exitCode = 1;
    }
  }
}
