import { afterEach, expect, it, mock, spyOn } from 'bun:test';
import { withDeadline } from './with-deadline.js';

let expire = (): void => {};
const cleared: unknown[] = [];
let scheduled = 0;
let unreferenced = 0;
let delay = 0;
const timer = { unref: () => { unreferenced += 1; } };

function clock() {
  cleared.length = 0;
  scheduled = 0;
  unreferenced = 0;
  spyOn(globalThis, 'setTimeout').mockImplementation(((callback: () => void, milliseconds: number) => {
    scheduled += 1;
    delay = milliseconds;
    expire = callback;
    return timer;
  }) as unknown as typeof setTimeout);
  spyOn(globalThis, 'clearTimeout').mockImplementation(((value: unknown) => { cleared.push(value); }) as typeof clearTimeout);
}

afterEach(() => mock.restore());

it('deadline completion cancels exactly one timer without expiring', async () => {
  clock();
  let expirations = 0;
  expect(await withDeadline(Promise.resolve('answer'), 37, () => { expirations += 1; return 'expired'; })).toBe('answer');
  expect(scheduled).toBe(1);
  expect(delay).toBe(37);
  expect(cleared).toEqual([timer]);
  expect(expirations).toBe(0);
  expect(unreferenced).toBe(0);
});

it('deadline rejection preserves the error and cancels exactly one timer', async () => {
  clock();
  const failure = new Error('operation failed');
  await expect(withDeadline(Promise.reject(failure), 50, () => null)).rejects.toBe(failure);
  expect(scheduled).toBe(1);
  expect(cleared).toEqual([timer]);
});

it('deadline expiry returns the fallback once and ignores a late result', async () => {
  clock();
  let finish!: (value: string) => void;
  let expirations = 0;
  const pending = withDeadline(new Promise<string>((resolve) => { finish = resolve; }), 50, () => {
    expirations += 1;
    return null;
  }, { unref: true });
  expire();
  expect(await pending).toBeNull();
  finish('late');
  expect(await pending).toBeNull();
  expect(expirations).toBe(1);
  expect(unreferenced).toBe(1);
  expect(cleared).toEqual([timer]);
});

it('deadline expiry preserves a thrown error and consumes a late rejection', async () => {
  clock();
  let fail!: (error: Error) => void;
  const failure = new Error('deadline reached');
  const pending = withDeadline(new Promise<never>((_resolve, reject) => { fail = reject; }), 50, () => { throw failure; });
  expire();
  await expect(pending).rejects.toBe(failure);
  fail(new Error('late failure'));
  await Promise.resolve();
  expect(cleared).toEqual([timer]);
});
