import { describe, expect, it } from 'bun:test';
import {
  bailoutKey,
  compare,
  compiledSources,
  countBailouts,
  formatBaseline,
  oneLine,
  parseBaseline,
  prunedBaseline,
  scan,
  type Bailout,
  type Scan,
  type Violation,
} from './check-react-compiler.js';

const REFS: Bailout = {
  file: 'packages/git-ui/src/GitStatusPill.tsx',
  line: 41,
  fn: 'GitStatusPill',
  category: 'Refs',
  reason: 'Cannot access refs during render',
};

const KEY = bailoutKey(REFS);

function kinds(violations: readonly Violation[]): string[] {
  return violations.map((violation) => violation.kind);
}

describe('a bail-out key', () => {
  it('names the function and leaves the line out, so moving a component does not rewrite the baseline', () => {
    expect(bailoutKey(REFS)).toBe(bailoutKey({ ...REFS, line: 900 }));
    expect(KEY).toBe(
      'packages/git-ui/src/GitStatusPill.tsx | GitStatusPill | Refs | Cannot access refs during render',
    );
    expect(bailoutKey({ ...REFS, fn: 'Reveal' })).not.toBe(KEY);
  });

  it('writes one sorted line per key, with how many bail-outs it stands for', () => {
    expect(formatBaseline(new Map([[KEY, 2], ['a | f | Todo | x', 1]]))).toBe(`a | f | Todo | x | 1\n${KEY} | 2\n`);
    expect(parseBaseline(formatBaseline(new Map([[KEY, 3]])))).toEqual(new Map([[KEY, 3]]));
    expect(parseBaseline('')).toEqual(new Map());
    expect(() => parseBaseline(`${KEY}\n`)).toThrow('count');
  });

  it('sums a key written twice, so a duplicated line loses no count', () => {
    expect(parseBaseline(`${KEY} | 1\n${KEY} | 2\n`)).toEqual(new Map([[KEY, 3]]));
  });

  it('keeps a reason on one line and free of the field separator', () => {
    expect(oneLine('Cannot read | the ref\n  during render')).toBe('Cannot read / the ref during render');
    expect(parseBaseline(`a | f | Throw | ${oneLine('broke | here')} | 1\n`).size).toBe(1);
  });
});

describe('the baseline', () => {
  it('holds when every bail-out is listed, as often as it happens', () => {
    expect(compare([REFS], new Map([[KEY, 1]]))).toEqual([]);
    expect(compare([REFS, REFS], new Map([[KEY, 2]]))).toEqual([]);
  });

  it('refuses a bail-out it does not list, once per key, and says how often it happens', () => {
    const violations = compare([REFS, { ...REFS, line: 12 }], new Map());
    expect(kinds(violations)).toEqual(['new']);
    expect(violations[0]).toMatchObject({ found: 2 });
  });

  it('refuses a second bail-out of the same kind in a file it already lists', () => {
    const violations = compare([REFS, { ...REFS, line: 88 }], new Map([[KEY, 1]]));
    expect(kinds(violations)).toEqual(['more']);
    expect(violations[0]).toMatchObject({ listed: 1, found: 2 });
  });

  it('names the first occurrence the baseline does not cover, not the one already listed', () => {
    const violations = compare([REFS, { ...REFS, line: 88 }, { ...REFS, line: 99 }], new Map([[KEY, 1]]));
    expect(violations[0]).toMatchObject({ kind: 'more', bailout: { line: 88 } });
  });

  it('refuses a bail-out in another function of a file it already lists', () => {
    expect(kinds(compare([{ ...REFS, fn: 'Reveal' }], new Map([[KEY, 1]])))).toEqual(['new', 'stale']);
  });

  it('refuses a line whose bail-out is gone, so the list only shrinks', () => {
    expect(kinds(compare([], new Map([[KEY, 1]])))).toEqual(['stale']);
  });

  it('refuses a count that is higher than what remains', () => {
    const violations = compare([REFS], new Map([[KEY, 2]]));
    expect(kinds(violations)).toEqual(['fewer']);
  });

  it('prunes a count down to what remains and never up', () => {
    expect(prunedBaseline(new Map([[KEY, 3]]), countBailouts([REFS]))).toEqual(new Map([[KEY, 1]]));
    expect(prunedBaseline(new Map([[KEY, 1]]), countBailouts([REFS, REFS]))).toEqual(new Map([[KEY, 1]]));
    expect(prunedBaseline(new Map([[KEY, 1]]), countBailouts([]))).toEqual(new Map());
  });
});

describe('the scan', () => {
  it('reads the gated sources, and the compiler itself says what bailed, in which function', async () => {
    const sources = compiledSources();
    expect(sources).toContain('apps/studio/src/renderer/src/App.tsx');
    expect(sources).toContain('packages/chat-ui/src/ChatPanel.tsx');
    expect(sources.some((file) => file.endsWith('.test.tsx'))).toBe(false);

    const found: Scan = await scan([REFS.file, 'packages/chat-ui/src/ChatPanel.tsx']);
    expect(found.files).toBe(2);
    expect(found.compiled).toBeGreaterThan(0);
    expect(found.bailouts.map(bailoutKey)).toContain(KEY);
    expect(found.bailouts.every((bailout) => bailout.fn !== '(anonymous)')).toBe(true);
    // The count is the point: this one function reads refs in render more than once.
    expect(countBailouts(found.bailouts).get(KEY)).toBeGreaterThan(1);
  });
});
