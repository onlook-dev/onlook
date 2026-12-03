import { expect, test } from 'bun:test';
import { createOffscreenOwner } from './offscreen-owner.js';

test('reuses one idle renderer and invalidates cancelled leases', async () => {
  let created = 0;
  let destroyed = 0;
  const pool = createOffscreenOwner(() => {
    created += 1;
    let dead = false;
    return { isDestroyed: () => dead, destroy: () => { dead = true; destroyed += 1; } };
  }, 10);
  const first = pool.acquire('artifact');
  expect(() => pool.acquire('artifact')).toThrow('busy');
  first.release(true);
  const second = pool.acquire('artifact');
  expect(created).toBe(1);
  expect(first.active()).toBe(false);
  first.release(false);
  expect(second.active()).toBe(true);
  second.release(false);
  expect(destroyed).toBe(1);
  const third = pool.acquire('text');
  third.release(true);
  await Bun.sleep(25);
  expect(pool.phase()).toBe('torn-down');
  expect(destroyed).toBe(2);
});

test('never reuses an incompatible session or failed renderer', () => {
  let created = 0;
  const pool = createOffscreenOwner(() => { created += 1; return { destroy() {}, isDestroyed: () => false }; });
  pool.acquire('artifact-1x').release(true);
  pool.acquire('artifact-2x').release(false);
  pool.acquire('text').release(false);
  expect(created).toBe(3);
  expect(pool.phase()).toBe('torn-down');
});
