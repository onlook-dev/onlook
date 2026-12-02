import { describe, expect, it } from 'bun:test';
import {
  bailoutKey,
  compare,
  compiledSources,
  formatBaseline,
  parseBaseline,
  scan,
  type Bailout,
  type Scan,
  type Violation,
} from './check-react-compiler.js';

const REFS: Bailout = {
  file: 'packages/git-ui/src/GitStatusPill.tsx',
  line: 41,
  category: 'Refs',
  reason: 'Cannot access refs during render',
};

function kinds(violations: readonly Violation[]): string[] {
  return violations.map((violation) => violation.kind);
}

describe('a bail-out key', () => {
  it('leaves the line out, so moving a component does not rewrite the baseline', () => {
    expect(bailoutKey(REFS)).toBe(bailoutKey({ ...REFS, line: 900 }));
    expect(bailoutKey(REFS)).toBe(
      'packages/git-ui/src/GitStatusPill.tsx | Refs | Cannot access refs during render',
    );
  });

  it('writes one sorted line per key', () => {
    const key = bailoutKey(REFS);
    expect(formatBaseline([key, 'a | Todo | x', key])).toBe(`a | Todo | x\n${key}\n`);
    expect(parseBaseline(formatBaseline([key]))).toEqual([key]);
    expect(parseBaseline('')).toEqual([]);
  });
});

describe('the baseline', () => {
  it('holds when every bail-out is listed', () => {
    expect(compare([REFS], [bailoutKey(REFS)])).toEqual([]);
  });

  it('refuses a bail-out it does not list, once per key', () => {
    const violations = compare([REFS, { ...REFS, line: 12 }], []);
    expect(kinds(violations)).toEqual(['new']);
  });

  it('refuses a line whose bail-out is gone, so the list only shrinks', () => {
    expect(kinds(compare([], [bailoutKey(REFS)]))).toEqual(['stale']);
  });
});

describe('the scan', () => {
  it('reads the gated sources, and the compiler itself says what bailed', async () => {
    const sources = compiledSources();
    expect(sources).toContain('apps/studio/src/renderer/src/App.tsx');
    expect(sources).toContain('packages/chat-ui/src/ChatPanel.tsx');
    expect(sources.some((file) => file.endsWith('.test.tsx'))).toBe(false);

    const found: Scan = await scan([REFS.file, 'packages/chat-ui/src/ChatPanel.tsx']);
    expect(found.files).toBe(2);
    expect(found.compiled).toBeGreaterThan(0);
    expect(found.bailouts.map(bailoutKey)).toContain(bailoutKey(REFS));
  });
});
