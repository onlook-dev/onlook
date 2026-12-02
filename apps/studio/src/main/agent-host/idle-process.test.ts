import { expect, test } from 'bun:test';
import { IdleProcesses } from './idle-process.js';

test('a prompt during idle teardown waits for close and restarts exactly once', async () => {
  let finish!: () => void;
  const stopped = new Promise<void>((resolve) => { finish = resolve; });
  let stops = 0;
  let starts = 0;
  const process = { cwd: '/project', isStreaming: false, isTurnLive: false };
  const book = new IdleProcesses(async () => { stops += 1; await stopped; }, async () => { starts += 1; }, 5);
  book.adopt('/project', process);
  await Bun.sleep(15);
  expect(stops).toBe(1);
  const first = book.resume('/project');
  const second = book.resume('/project');
  expect(starts).toBe(0);
  finish();
  await Promise.all([first, second]);
  expect(starts).toBe(1);
  book.dispose();
});

test('live turns and questions never cool and a forgotten process never restarts', async () => {
  let stops = 0;
  let starts = 0;
  const process = { cwd: '/project', isStreaming: false, isTurnLive: true, needsAttention: true };
  const book = new IdleProcesses(async () => { stops += 1; }, async () => { starts += 1; }, 5);
  book.adopt('/project', process);
  await Bun.sleep(15);
  expect(stops).toBe(0);
  process.isTurnLive = false;
  process.needsAttention = false;
  book.activity('/project', process);
  book.forget('/project');
  await Bun.sleep(15);
  await book.resume('/project');
  expect(stops).toBe(0);
  expect(starts).toBe(0);
});

test('a busy process that declines teardown is not replaced', async () => {
  let finish!: (stopped: boolean) => void;
  let starts = 0;
  const process = { cwd: '/project', isStreaming: false, isTurnLive: false };
  const book = new IdleProcesses(() => new Promise<boolean>((resolve) => { finish = resolve; }), async () => { starts += 1; }, 5);
  try {
    book.adopt('/project', process);
    await Bun.sleep(15);
    process.isTurnLive = true;
    const resuming = book.resume('/project');
    finish(false);
    await resuming;
    expect(starts).toBe(0);
  } finally { book.dispose(); }
});

test.each(['isStreaming', 'isTurnLive', 'needsAttention'] as const)('does not stop while %s is set', async (flag) => {
  let stops = 0;
  const process = { cwd: '/project', isStreaming: false, isTurnLive: false, needsAttention: false, [flag]: true };
  const book = new IdleProcesses(async () => { stops += 1; }, async () => {}, 5);
  try { book.adopt('/project', process); await Bun.sleep(15); expect(stops).toBe(0); }
  finally { book.dispose(); }
});

test('a failed close is reported and does not discard the next restart request', async () => {
  let reported = 0;
  let starts = 0;
  const process = { cwd: '/project', isStreaming: false, isTurnLive: false };
  const book = new IdleProcesses(async () => { throw new Error('close failed'); }, async () => { starts += 1; }, 5, () => { reported += 1; });
  try {
    book.adopt('/project', process);
    await Bun.sleep(15);
    expect(reported).toBe(1);
    await book.resume('/project');
    expect(starts).toBe(1);
  } finally { book.dispose(); }
});

test('a backend-dependent control does not permanently cancel the idle deadline', async () => {
  let stops = 0;
  const process = { cwd: '/project', isStreaming: false, isTurnLive: false };
  const book = new IdleProcesses(async () => { stops += 1; }, async () => {}, 5);
  try {
    book.adopt('/project', process);
    await book.resume('/project');
    await Bun.sleep(15);
    expect(stops).toBe(1);
  } finally { book.dispose(); }
});
