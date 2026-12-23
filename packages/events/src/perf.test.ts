import { describe, expect, test } from 'bun:test';
import { READING_FIELDS_PARTITIONED, type FieldPartition } from './perf.js';

describe('the fold rules a resource reading partitions into', () => {
  test('every field of a reading belongs to exactly one rule', () => {
    expect(READING_FIELDS_PARTITIONED).toBe(true);
  });

  test('a field no rule names fails the partition', () => {
    const uncategorised: FieldPartition<'alpha' | 'beta', 'alpha', never, never> = false;
    expect(uncategorised).toBe(false);
  });

  test('a field two rules name fails the partition', () => {
    const doubled: FieldPartition<'alpha' | 'beta', 'alpha' | 'beta', 'beta', never> = false;
    expect(doubled).toBe(false);
  });
});
