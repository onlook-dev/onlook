import { describe, expect, test } from 'bun:test';
import { LAST_READING_FIELDS, READING_FIELDS_PARTITIONED, RESOURCE_MEASURES, SUMMED_READING_FIELDS, type FieldPartition } from './perf.js';

describe('the fold rules a resource reading partitions into', () => {
  test('every field of a reading belongs to exactly one rule', () => {
    expect(READING_FIELDS_PARTITIONED).toBe(true);
  });

  test('no field is named by two rules', () => {
    const named = [...RESOURCE_MEASURES, ...SUMMED_READING_FIELDS, ...LAST_READING_FIELDS];
    const once = named.filter((field, index) => named.indexOf(field) === index);
    expect(named).toEqual(once);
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
