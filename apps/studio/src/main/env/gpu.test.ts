import { expect, test } from 'bun:test';
import { gpuSwitch } from './gpu.js';

test.each([
  ['darwin', 'x64', 'force_high_performance_gpu'],
  ['darwin', 'arm64', undefined],
  ['win32', 'x64', undefined],
  ['win32', 'arm64', undefined],
  ['linux', 'x64', undefined],
  ['linux', 'arm64', undefined],
] as const)('GPU selection for %s %s', (platform, arch, expected) => {
  expect(gpuSwitch(platform, arch)).toBe(expected);
});

test('an x64 build under Rosetta leaves Apple Silicon GPU selection unchanged', () => {
  expect(gpuSwitch('darwin', 'x64', true)).toBeUndefined();
});
