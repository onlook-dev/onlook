import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileOf, goneSince, groupByGallery, isReportFolder, parseArgs, sampleOf, USAGE, writeReport, type Changed } from './impact.js';
import { notCaptured, splitsByCategory, type Difference } from './impact-capture.js';
import { findSamples } from './impact-find.js';
import { cropOf, pickPairs } from './impact-sheet.js';
import { viewPage } from './impact-view.js';

describe('parseArgs', () => {
  test('try takes a custom property and its value, then options', () => {
    expect(parseArgs(['try', '--color-background-card', '#2b2b2b', '--only', 'git,chat', '--pairs', '3'])).toEqual({
      command: { kind: 'try', property: '--color-background-card', value: '#2b2b2b' },
      only: ['git', 'chat'],
      pairs: 3,
      limit: 20,
      jobs: 4,
      url: undefined,
      out: undefined,
    });
  });

  test('save and against take a name', () => {
    expect(parseArgs(['save', 'before-upgrade'])).toMatchObject({ command: { kind: 'save', name: 'before-upgrade' } });
    expect(parseArgs(['against', 'before-upgrade', '--jobs', '2'])).toMatchObject({ command: { kind: 'against', name: 'before-upgrade' }, jobs: 2 });
  });

  test('find takes a name and the words to look for', () => {
    expect(parseArgs(['find', 'base', 'Starting your app', '--limit', '5'])).toMatchObject({ command: { kind: 'find', name: 'base', text: 'Starting your app' }, limit: 5 });
    expect(parseArgs(['find', 'base'])).toContain('needs the words to look for');
  });

  test('a mistake comes back as the sentence to print', () => {
    expect(parseArgs(['try', 'color-background-card', '#fff'])).toContain('Custom properties start with --');
    expect(parseArgs(['try', '--color-background-card'])).toContain('needs a property and a value');
    expect(parseArgs(['save', '../elsewhere'])).toContain('needs a name');
    expect(parseArgs(['save', '..'])).toContain('needs a name');
    expect(parseArgs(['save', 'x', '--pears', '3'])).toContain("unknown option '--pears'");
    expect(parseArgs(['save', 'x', '--jobs', '0'])).toContain('whole number above zero');
    expect(parseArgs(['save', 'x', '--out', 'here'])).toContain('takes no --out');
    expect(parseArgs(['find', 'x', 'words', '--out', 'here'])).toContain('takes no --out');
    expect(parseArgs(['compare'])).toContain("unknown command 'compare'");
  });

  test('--help prints the usage wherever it stands', () => {
    expect(parseArgs(['--help'])).toBe(USAGE);
    expect(parseArgs(['save', '--help'])).toBe(USAGE);
  });
});

describe('fileOf', () => {
  test('two ids that differ only by case get two file names that differ without it', () => {
    const upper = fileOf({ gallery: 'onboarding-ui', id: 'setup-failed-G' });
    const lower = fileOf({ gallery: 'onboarding-ui', id: 'setup-failed-g' });
    expect(upper.toLowerCase()).not.toBe(lower.toLowerCase());
  });

  test('sampleOf reads back what fileOf wrote', () => {
    for (const sample of [{ gallery: 'git', id: 'git-gallery-pill' }, { gallery: 'onboarding-ui', id: 'setup-failed-G-silent' }, { gallery: 'chat', id: 'a__b~C' }]) {
      expect(sampleOf(fileOf(sample))).toEqual(sample);
    }
  });
});

describe('goneSince', () => {
  const shots = (...ids: string[]): Map<string, Buffer> => new Map(ids.map((id) => [id, Buffer.from(id)]));

  test('a sample a trial shrinks to nothing is gone', () => {
    expect(goneSince([{ gallery: 'git', before: shots('pill', 'row'), after: shots('row') }], undefined)).toEqual([{ gallery: 'git', id: 'pill' }]);
  });

  test('a gallery deleted since the save takes its samples with it', () => {
    const saved = new Map([['git', shots('pill')], ['chat', shots('bubble')]]);
    expect(goneSince([{ gallery: 'git', before: shots('pill'), after: shots('pill') }], saved)).toEqual([{ gallery: 'chat', id: 'bubble' }]);
  });

  test('a gallery captured in several parts is judged as one', () => {
    const parts = [{ gallery: 'git', before: shots('pill'), after: shots('pill') }, { gallery: 'git', before: shots('row'), after: shots('row') }];
    expect(goneSince(parts, new Map([['git', shots('pill', 'row')]]))).toEqual([]);
  });
});

test('isReportFolder is false for a folder that holds something else', () => {
  const dir = mkdtempSync(join(tmpdir(), 'impact-out-'));
  try {
    expect(isReportFolder(join(dir, 'new'))).toBe(true);
    expect(isReportFolder(dir)).toBe(true);
    mkdirSync(join(dir, 'before'));
    expect(isReportFolder(dir)).toBe(false);
    for (const theirs of ['{}', 'null', 'not json', '{"writtenBy":"another tool"}']) {
      writeFileSync(join(dir, 'report.json'), theirs);
      expect(isReportFolder(dir)).toBe(false);
    }
    writeReport(dir);
    expect(isReportFolder(dir)).toBe(true);
    writeReport(dir, { changed: 2 });
    writeFileSync(join(dir, 'before', 'settings__row.png'), '');
    expect(isReportFolder(dir)).toBe(true);
    writeFileSync(join(dir, 'before', 'photo.jpg'), '');
    expect(isReportFolder(dir)).toBe(false);
    rmSync(join(dir, 'before', 'photo.jpg'));
    writeFileSync(join(dir, 'notes.txt'), '');
    expect(isReportFolder(dir)).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('notCaptured names the alone stories no capture holds, and counts one that drew nothing as held', () => {
  const part = (gallery: string, drawn: string[], empty: string[] = []): { gallery: string; after: Map<string, Buffer>; empty: string[] } => ({ gallery, after: new Map(drawn.map((id) => [id, Buffer.from(id)])), empty });
  const alone = ['usage/panel/calm', 'usage/panel/warn', 'chat/panel/calm'];
  expect(notCaptured(alone, [part('usage', ['calm']), part('usage', [], ['warn'])])).toEqual(['chat/panel/calm']);
  expect(notCaptured(alone, [])).toEqual(alone);
});

test('groupByGallery keeps each gallery’s ids in order', () => {
  expect(groupByGallery([{ gallery: 'git', id: 'a' }, { gallery: 'chat', id: 'b' }, { gallery: 'git', id: 'c' }])).toEqual({ git: ['a', 'c'], chat: ['b'] });
});

describe('splitsByCategory', () => {
  test('a small gallery is captured on one page', () => {
    expect(splitsByCategory(40, 6)).toBe(false);
  });

  test('a large gallery is captured a category at a time', () => {
    expect(splitsByCategory(210, 35)).toBe(true);
  });

  test('a gallery of one-sample categories stays on one page, where splitting would load a page per sample', () => {
    expect(splitsByCategory(100, 100)).toBe(false);
  });

  test('one category is never split', () => {
    expect(splitsByCategory(500, 1)).toBe(false);
  });
});

const PNG = Buffer.alloc(0);
const pixels = (gallery: string, id: string, difference: Partial<Extract<Difference, { kind: 'pixels' }>>): Changed => ({
  gallery,
  id,
  before: PNG,
  after: PNG,
  difference: { kind: 'pixels', pixels: 100, box: { x: 0, y: 0, width: 10, height: 10 }, size: { width: 1000, height: 400 }, ...difference },
});

describe('cropOf', () => {
  test('a change that covers most of a sample shows the whole sample', () => {
    expect(cropOf(pixels('git', 'a', { box: { x: 0, y: 0, width: 900, height: 300 } }))).toEqual({ x: 0, y: 0, width: 1000, height: 400 });
  });

  test('a small change is cropped to itself with a margin, inside the sample', () => {
    expect(cropOf(pixels('git', 'a', { box: { x: 10, y: 100, width: 200, height: 50 } }))).toEqual({ x: 0, y: 72, width: 238, height: 106 });
  });

  test('a sample that changed size shows whole, at the larger of its two sizes', () => {
    const resized: Changed = { gallery: 'git', id: 'a', before: PNG, after: PNG, difference: { kind: 'resized', before: { width: 800, height: 200 }, after: { width: 820, height: 180 } } };
    expect(cropOf(resized)).toEqual({ x: 0, y: 0, width: 820, height: 200 });
  });
});

describe('pickPairs', () => {
  const wide = { box: { x: 0, y: 0, width: 1000, height: 400 } };

  test('each gallery gets a pair before any gallery gets a second', () => {
    const changed = [
      pixels('git', 'git-most', { ...wide, pixels: 900 }),
      pixels('git', 'git-next', { ...wide, pixels: 800 }),
      pixels('chat', 'chat-least', { ...wide, pixels: 100 }),
    ];
    expect(pickPairs(changed, 2).map((pair) => pair.sample.id)).toEqual(['git-most', 'chat-least']);
  });

  test('spare room goes to the next largest change', () => {
    const changed = [pixels('git', 'git-most', { ...wide, pixels: 900 }), pixels('git', 'git-next', { ...wide, pixels: 800 })];
    expect(pickPairs(changed, 2).map((pair) => pair.sample.id)).toEqual(['git-most', 'git-next']);
  });

  test('a crop too narrow to read is shown only when nothing else is left', () => {
    const changed = [
      pixels('git', 'narrow', { pixels: 5000, size: { width: 200, height: 400 }, box: { x: 0, y: 0, width: 200, height: 400 } }),
      pixels('chat', 'readable', { ...wide, pixels: 100 }),
    ];
    expect(pickPairs(changed, 1).map((pair) => pair.sample.id)).toEqual(['readable']);
    expect(pickPairs(changed, 2).map((pair) => pair.sample.id)).toEqual(['readable', 'narrow']);
  });
});

describe('viewPage', () => {
  test('each pair points at its two shots beside the page, at the size the showroom drew them', () => {
    const size = { width: 880, height: 278 };
    const page = viewPage([{ name: 'git/Pill <A>', before: { file: 'git__~pill a.png', size }, after: { file: 'git__~pill a.png', size } }]);
    expect(page).toContain('src="before/git__~pill%20a.png" width="440" height="139"');
    expect(page).toContain('src="after/git__~pill%20a.png" width="440" height="139"');
    expect(page).toContain('<span>git/Pill &lt;A></span>');
  });
});

describe('findSamples', () => {
  const words = {
    'canvas/frame-covers': 'agent-starting The agent is starting your app studio-starting Starting your app not-started',
    'canvas/frame-loading': 'Starting your app',
    'app-run/starting': 'Your app is starting',
    'git/pill-local-only': 'Local Only Local Only',
  };

  test('the whole phrase ranks first, and among those the sample that says least besides it', () => {
    expect(findSamples(words, 'starting your app').map((found) => found.sample)).toEqual(['canvas/frame-loading', 'canvas/frame-covers', 'app-run/starting']);
  });

  test('a term may match the name of a sample, and every term must match', () => {
    expect(findSamples(words, 'pill local').map((found) => found.sample)).toEqual(['git/pill-local-only']);
    expect(findSamples(words, 'local merged')).toEqual([]);
    expect(findSamples(words, '  ')).toEqual([]);
  });
});
