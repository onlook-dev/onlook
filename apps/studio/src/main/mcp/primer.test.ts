import { expect, it } from 'bun:test';
import { PRIMER } from './primer.js';

it('the primer fits in the instructions a client keeps', () => {
  expect(PRIMER.length).toBeLessThanOrEqual(4_096);
});
