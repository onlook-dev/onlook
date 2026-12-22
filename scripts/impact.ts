import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';
import { captureShowroom, measure, REPO_ROOT, startLab, survey, type Capture, type Difference, type Sample, type Shots } from './impact-capture.js';
import { findSamples } from './impact-find.js';
import { pickPairs, renderSheet, sizeOf } from './impact-sheet.js';
import { viewPage } from './impact-view.js';

export interface Changed extends Sample {
  readonly difference: Difference;
  readonly before: Buffer;
  readonly after: Buffer;
}

export type Command =
  | { readonly kind: 'try'; readonly property: string; readonly value: string }
  | { readonly kind: 'save'; readonly name: string }
  | { readonly kind: 'against'; readonly name: string }
  | { readonly kind: 'find'; readonly name: string; readonly text: string };

export interface Options {
  readonly command: Command;
  readonly only: readonly string[] | undefined;
  readonly pairs: number;
  readonly limit: number;
  readonly jobs: number;
  readonly url: string | undefined;
  readonly out: string | undefined;
}

export const USAGE = `bun run impact try <property> <value>   render every showroom sample, set the custom property, and report what changed
bun run impact save <name>              keep a shot of every sample as the tree is now
bun run impact against <name>           compare the tree now with the shots kept under <name>
bun run impact find <name> <text>       search the samples kept under <name> by the words they show

  --only <gallery,gallery>   limit the run to these galleries
  --pairs <n>                before and after pairs on the sheet (default 6)
  --limit <n>                samples find prints (default 20)
  --jobs <n>                 galleries rendered at once (default 4)
  --url <lab url>            use a design lab that is already running
  --out <dir>                where the report goes (default .scratch/impact/try, or .scratch/impact/against/<name>)`;

export function parseArgs(argv: readonly string[]): Options | string {
  if (argv.includes('--help')) return USAGE;
  const [verb, ...rest] = argv;
  const positional: string[] = [];
  const flags = new Map<string, string>();
  const wanted = verb === 'try' || verb === 'find' ? 2 : 1;
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i] as string;
    if (positional.length < wanted) {
      positional.push(arg);
      continue;
    }
    const value = rest[i + 1];
    if (!['--only', '--pairs', '--limit', '--jobs', '--url', '--out'].includes(arg)) return `impact: unknown option '${arg}'.`;
    if (value === undefined) return `impact: ${arg} needs a value.`;
    flags.set(arg, value);
    i += 1;
  }
  const [first, second] = positional;
  let command: Command;
  if (verb === 'try') {
    if (first === undefined || second === undefined) return 'impact: try needs a property and a value, such as `try --color-background-card "#2b2b2b"`.';
    if (!first.startsWith('--')) return `impact: '${first}' is not a custom property. Custom properties start with --.`;
    command = { kind: 'try', property: first, value: second };
  } else if (verb === 'save' || verb === 'against' || verb === 'find') {
    if (first === undefined || !/^\w[\w.-]*$/.test(first)) return `impact: ${verb} needs a name made of letters, digits, dots, dashes or underscores, and not starting with a dot or a dash.`;
    if (verb !== 'find') command = { kind: verb, name: first };
    else if (second === undefined || second.trim() === '') return 'impact: find needs the words to look for, such as `find base "Starting your app"`.';
    else command = { kind: 'find', name: first, text: second };
  } else {
    return verb === undefined ? USAGE : `impact: unknown command '${verb}'.`;
  }
  if (flags.has('--out') && (verb === 'save' || verb === 'find')) return `impact: ${verb} writes no report, so it takes no --out.`;
  const count = (flag: string, fallback: number): number | string => {
    const raw = flags.get(flag);
    if (raw === undefined) return fallback;
    const n = Number(raw);
    return Number.isInteger(n) && n > 0 ? n : `impact: ${flag} needs a whole number above zero.`;
  };
  const pairs = count('--pairs', 6);
  if (typeof pairs === 'string') return pairs;
  const limit = count('--limit', 20);
  if (typeof limit === 'string') return limit;
  const jobs = count('--jobs', 4);
  if (typeof jobs === 'string') return jobs;
  return { command, only: flags.get('--only')?.split(',').filter(Boolean), pairs, limit, jobs, url: flags.get('--url'), out: flags.get('--out') };
}

const SCRATCH = join(REPO_ROOT, '.scratch', 'impact');

/** A capital is spelled `~` and its small letter, so two ids that differ only by case stay two files on a disk that ignores case. */
export const fileOf = (sample: Sample): string => `${sample.gallery}__${sample.id.replace(/[A-Z~]/g, (letter) => `~${letter.toLowerCase()}`)}.png`;

export function sampleOf(file: string): Sample {
  const stem = file.slice(0, -'.png'.length);
  const cut = stem.indexOf('__');
  return { gallery: stem.slice(0, cut), id: stem.slice(cut + 2).replace(/~(.)/g, (_, letter: string) => (letter === '~' ? '~' : letter.toUpperCase())) };
}
const nameOf = (sample: Sample): string => `${sample.gallery}/${sample.id}`;
const UNSTEADY_FILE = 'unsteady.json';
const WORDS_FILE = 'words.json';
const WORDS_SHOWN = 160;

function find(dir: string, name: string, text: string, limit: number): number {
  if (!existsSync(join(dir, WORDS_FILE))) {
    console.error(`impact: no words are saved under '${name}'. Run \`bun run impact save ${name}\` to record them.`);
    return 1;
  }
  const found = findSamples(JSON.parse(readFileSync(join(dir, WORDS_FILE), 'utf8')) as Record<string, string>, text);
  const samples = found.slice(0, limit).map(({ sample, words }) => {
    const [gallery = '', ...rest] = sample.split('/');
    const shot = join(dir, fileOf({ gallery, id: rest.join('/') }));
    return { sample, words: words.length > WORDS_SHOWN ? `${words.slice(0, WORDS_SHOWN)}…` : words, shot: existsSync(shot) ? shot : null };
  });
  console.log(JSON.stringify({ find: text, in: name, matches: found.length, samples }, null, 2));
  return 0;
}

export interface Report {
  readonly change: { readonly property: string; readonly from: string; readonly to: string } | { readonly against: string };
  readonly samples: number;
  readonly changed: number;
  readonly same: number;
  readonly unsteady: readonly string[];
  readonly empty: readonly string[];
  readonly added: readonly string[];
  readonly removed: readonly string[];
  readonly byGallery: Readonly<Record<string, readonly string[]>>;
  readonly sheet: string | null;
  readonly view: string | null;
  readonly shots: string;
}

export function groupByGallery(samples: readonly Sample[]): Record<string, string[]> {
  const groups: Record<string, string[]> = {};
  for (const sample of samples) (groups[sample.gallery] ??= []).push(sample.id);
  return groups;
}

/** Samples that drew something before and draw nothing now, whether they were deleted or shrank to no size. */
export function goneSince(captures: readonly Pick<Capture, 'gallery' | 'before' | 'after'>[], saved: ReadonlyMap<string, Shots> | undefined): Sample[] {
  const now = new Set(captures.flatMap(({ gallery, after }) => [...after.keys()].map((id) => nameOf({ gallery, id }))));
  const earlier = saved === undefined ? captures.map(({ gallery, before }) => [gallery, before] as const) : [...saved];
  return earlier.flatMap(([gallery, shots]) => [...shots.keys()].map((id) => ({ gallery, id }))).filter((sample) => !now.has(nameOf(sample)));
}

const REPORT_SIDES = ['before', 'after'];
const REPORT_ENTRIES = [...REPORT_SIDES, 'sheet.png', 'view.html', 'report.json'];

/** Other tools write a report.json too, so ours says whose it is. */
const REPORT_MARK = { writtenBy: 'bun run impact' };

function isOurReport(file: string): boolean {
  try {
    return (JSON.parse(readFileSync(file, 'utf8')) as Partial<typeof REPORT_MARK>).writtenBy === REPORT_MARK.writtenBy;
  } catch {
    return false;
  }
}

const heldIn = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir).filter((name) => name !== '.DS_Store') : []);
const isShot = (name: string): boolean => name.includes('__') && name.endsWith('.png');

/** A folder `impact` may write over: an empty one, or one that holds an earlier report and nothing else. */
export function isReportFolder(dir: string): boolean {
  const held = heldIn(dir);
  if (held.length === 0) return true;
  if (!held.every((name) => REPORT_ENTRIES.includes(name)) || !isOurReport(join(dir, 'report.json'))) return false;
  return REPORT_SIDES.every((side) => heldIn(join(dir, side)).every(isShot));
}

export function writeReport(dir: string, report: object = {}): void {
  writeFileSync(join(dir, 'report.json'), `${JSON.stringify({ ...REPORT_MARK, ...report }, null, 2)}\n`);
}

function refuseFolder(out: string): number {
  console.error(`impact: ${out} holds something other than a report. Name an empty folder with --out.`);
  return 1;
}

function readSaved(dir: string, only: readonly string[] | undefined): Map<string, Shots> {
  const saved = new Map<string, Shots>();
  for (const file of readdirSync(dir).filter((name) => name.endsWith('.png'))) {
    const { gallery, id } = sampleOf(file);
    if (only?.includes(gallery) === false) continue;
    if (!saved.has(gallery)) saved.set(gallery, new Map());
    saved.get(gallery)?.set(id, readFileSync(join(dir, file)));
  }
  return saved;
}

async function run(options: Options): Promise<number> {
  const { command } = options;
  const savedDir = command.kind === 'try' ? undefined : join(SCRATCH, 'saved', command.name);
  if (command.kind === 'against' && (savedDir === undefined || !existsSync(savedDir))) {
    console.error(`impact: nothing is saved under '${command.name}'. Run \`bun run impact save ${command.name}\` on the tree to compare with first.`);
    return 1;
  }
  if (command.kind === 'find') return find(savedDir as string, command.name, command.text, options.limit);
  const out = resolve(options.out ?? (command.kind === 'try' ? join(SCRATCH, 'try') : join(SCRATCH, 'against', command.name)));
  if (command.kind !== 'save' && !isReportFolder(out)) return refuseFolder(out);
  const browser = await chromium.launch();
  let lab: Awaited<ReturnType<typeof startLab>> | undefined;
  try {
    lab = options.url === undefined ? await startLab() : { url: options.url.replace(/\/$/, ''), stop: (): void => undefined };
    const { url } = lab;
    const { galleries: every, value: from } = await survey(browser, url, command.kind === 'try' ? command.property : '');
    const unknown = (options.only ?? []).filter((name) => !every.includes(name));
    if (unknown.length > 0) {
      console.error(`impact: no gallery named ${unknown.map((name) => `'${name}'`).join(', ')}. The showroom has: ${every.join(', ')}.`);
      return 1;
    }
    if (command.kind === 'try' && from === '') {
      console.error(`impact: the showroom's root element has no custom property named ${command.property}. The showroom's color gallery lists every colour property.`);
      return 1;
    }
    const galleries = options.only ?? every;
    const capture = (saved?: ReadonlyMap<string, Shots>): Promise<Capture[]> =>
      captureShowroom({
        browser,
        base: url,
        galleries,
        jobs: options.jobs,
        ...(command.kind === 'try' ? { trial: { property: command.property, value: command.value } } : {}),
        ...(saved === undefined ? {} : { saved }),
      });
    const emptyIn = (captures: readonly Capture[]): string[] => captures.flatMap(({ gallery, empty: ids }) => ids.map((id) => nameOf({ gallery, id })));

    if (command.kind === 'save') {
      const dir = savedDir as string;
      const first = await capture();
      const second = await capture(new Map(galleries.map((gallery) => [gallery, new Map(first.filter((one) => one.gallery === gallery).flatMap((one) => [...one.after]))])));
      rmSync(dir, { recursive: true, force: true });
      mkdirSync(dir, { recursive: true });
      const unsteady: string[] = [];
      let count = 0;
      for (const { gallery, before, after } of second) {
        for (const [id, png] of after) {
          writeFileSync(join(dir, fileOf({ gallery, id })), png);
          count += 1;
          if (before.get(id)?.equals(png) !== true) unsteady.push(nameOf({ gallery, id }));
        }
      }
      writeFileSync(join(dir, UNSTEADY_FILE), `${JSON.stringify(unsteady, null, 2)}\n`);
      const words = Object.fromEntries(second.flatMap(({ gallery, words: shown }) => [...shown].map(([id, text]) => [nameOf({ gallery, id }), text] as const)));
      writeFileSync(join(dir, WORDS_FILE), `${JSON.stringify(words, null, 2)}\n`);
      console.log(JSON.stringify({ saved: command.name, samples: count, unsteady, empty: emptyIn(second), shots: dir }, null, 2));
      return 0;
    }

    const saved = command.kind === 'against' ? readSaved(savedDir as string, options.only) : undefined;
    const knownUnsteady = new Set<string>(command.kind === 'against' ? JSON.parse(readFileSync(join(savedDir as string, UNSTEADY_FILE), 'utf8')) as string[] : []);
    const captures = await capture(saved);
    const empty = emptyIn(captures);

    const darkroom = await (await browser.newContext()).newPage();
    const changed: Changed[] = [];
    let judged = 0;
    const unsteady: Sample[] = [];
    const added: (Sample & { readonly after: Buffer })[] = [];
    const removed = goneSince(captures, saved);
    for (const { gallery, before, after, unsteady: moving } of captures) {
      for (const [id, now] of after) {
        const earlier = before.get(id);
        const sample = { gallery, id };
        if (moving.includes(id) || knownUnsteady.has(nameOf(sample))) {
          unsteady.push(sample);
          continue;
        }
        if (earlier === undefined) {
          added.push({ ...sample, after: now });
          continue;
        }
        const difference = earlier.equals(now) ? null : await measure(darkroom, earlier, now);
        judged += 1;
        if (difference !== null) changed.push({ ...sample, difference, before: earlier, after: now });
      }
    }

    // Again, since a capture takes minutes and someone may have used the folder.
    if (!isReportFolder(out)) return refuseFolder(out);
    mkdirSync(out, { recursive: true });
    // First, so a run cut short leaves a folder the next one still knows for its own.
    writeReport(out);
    for (const side of REPORT_SIDES) {
      rmSync(join(out, side), { recursive: true, force: true });
      mkdirSync(join(out, side), { recursive: true });
    }
    for (const sample of changed) {
      writeFileSync(join(out, 'before', fileOf(sample)), sample.before);
      writeFileSync(join(out, 'after', fileOf(sample)), sample.after);
    }
    for (const sample of added) writeFileSync(join(out, 'after', fileOf(sample)), sample.after);
    const sheet = changed.length === 0 ? null : join(out, 'sheet.png');
    rmSync(join(out, 'sheet.png'), { force: true });
    if (sheet !== null) {
      writeFileSync(sheet, await renderSheet(browser, changed, options.pairs));
    }
    const view = changed.length === 0 ? null : join(out, 'view.html');
    rmSync(join(out, 'view.html'), { force: true });
    if (view !== null) {
      const pairs = pickPairs(changed, changed.length).map(({ sample }) => {
        const { difference } = sample;
        const file = fileOf(sample);
        return {
          name: nameOf(sample),
          before: { file, size: difference.kind === 'resized' ? difference.before : sizeOf(sample) },
          after: { file, size: difference.kind === 'resized' ? difference.after : sizeOf(sample) },
        };
      });
      writeFileSync(view, viewPage(pairs));
    }

    const report: Report = {
      change: command.kind === 'try' ? { property: command.property, from, to: command.value } : { against: command.name },
      samples: judged + unsteady.length + added.length,
      changed: changed.length,
      same: judged - changed.length,
      unsteady: unsteady.map(nameOf),
      empty,
      added: added.map(nameOf),
      removed: removed.map(nameOf),
      byGallery: groupByGallery(changed),
      sheet,
      view,
      shots: out,
    };
    writeReport(out, { ...report, differences: changed.map((sample) => ({ gallery: sample.gallery, id: sample.id, ...sample.difference })) });
    console.log(JSON.stringify(report, null, 2));
    return 0;
  } finally {
    await browser.close();
    lab?.stop();
  }
}

if (import.meta.main) {
  const options = parseArgs(process.argv.slice(2));
  if (typeof options === 'string') {
    console.error(options);
    process.exit(1);
  }
  process.exit(await run(options).catch((error: unknown) => {
    console.error(`impact: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }));
}
