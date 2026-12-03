import { afterEach, beforeEach, describe, expect, jest, test } from 'bun:test';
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

describe('preparing an idle process from a draft', () => {
  beforeEach(() => { jest.useFakeTimers(); });
  afterEach(() => { jest.useRealTimers(); });

  async function advance(ms = 0): Promise<void> {
    jest.advanceTimersByTime(ms);
    await new Promise<void>((resolve) => setImmediate(resolve));
  }

  test('preparation ignores missing and running owners and starts a stopped owner only once', async () => {
    let finish!: () => void;
    const starting = new Promise<void>((resolve) => { finish = resolve; });
    let starts = 0;
    let stops = 0;
    const process = { cwd: '/project', isStreaming: false, isTurnLive: true };
    const book = new IdleProcesses(async () => { stops += 1; }, async () => {
      starts += 1;
      await starting;
      process.isTurnLive = true;
      book.adopt('/project', process);
    }, 100);
    try {
      expect(book.prepare('/missing')).toBeUndefined();
      book.adopt('/project', process);
      expect(book.prepare('/project')).toBeUndefined();
      await advance(100);
      expect(stops).toBe(0);
      expect(starts).toBe(0);
      process.isTurnLive = false;
      book.activity('/project', process);
      await advance(100);
      expect(stops).toBe(1);
      expect(book.prepare('/project')).toBeUndefined();
      book.prepare('/project');
      await advance();
      expect(starts).toBe(1);
      book.prepare('/project');
      const prompting = book.resume('/project');
      finish();
      await prompting;
      book.prepare('/project');
      await advance();
      expect(starts).toBe(1);
    } finally { finish(); book.dispose(); }
  });

  test('repeated live draft edits do not postpone the existing idle deadline', async () => {
    let stops = 0;
    let starts = 0;
    const process = { cwd: '/project', isStreaming: false, isTurnLive: false };
    const book = new IdleProcesses(async () => { stops += 1; }, async () => { starts += 1; }, 100);
    try {
      book.adopt('/project', process);
      for (let edit = 0; edit < 4; edit += 1) {
        await advance(20);
        book.prepare('/project');
      }
      expect(stops).toBe(0);
      await advance(20);
      expect(stops).toBe(1);
      expect(starts).toBe(0);
    } finally { book.dispose(); }
  });

  test('preparation joins a held close and a simultaneous prompt shares its restart', async () => {
    let finish!: () => void;
    const closing = new Promise<void>((resolve) => { finish = resolve; });
    let stops = 0;
    let starts = 0;
    const process = { cwd: '/project', isStreaming: false, isTurnLive: false };
    const book = new IdleProcesses(async () => { stops += 1; await closing; }, async () => { starts += 1; }, 100);
    try {
      book.adopt('/project', process);
      await advance(100);
      expect(stops).toBe(1);
      book.prepare('/project');
      let prompted = false;
      const prompting = book.resume('/project').then(() => { prompted = true; });
      book.prepare('/project');
      await advance();
      expect(starts).toBe(0);
      expect(prompted).toBe(false);
      finish();
      await prompting;
      expect(starts).toBe(1);
      expect(stops).toBe(1);
    } finally { finish(); book.dispose(); }
  });

  test('forgetting an owner before close finishes cancels preparation', async () => {
    let finish!: () => void;
    const closing = new Promise<void>((resolve) => { finish = resolve; });
    let stops = 0;
    let starts = 0;
    const process = { cwd: '/project', isStreaming: false, isTurnLive: false };
    const book = new IdleProcesses(async () => { stops += 1; await closing; }, async () => { starts += 1; }, 100);
    try {
      book.adopt('/project', process);
      await advance(100);
      expect(stops).toBe(1);
      book.prepare('/project');
      book.forget('/project');
      book.prepare('/project');
      finish();
      await advance();
      await book.resume('/project');
      expect(starts).toBe(0);
    } finally { finish(); book.dispose(); }
  });

  test('a failed preparation reports its error and the next prompt retries', async () => {
    const failure = new Error('preparation failed');
    const reported: unknown[] = [];
    let starts = 0;
    const process = { cwd: '/project', isStreaming: false, isTurnLive: false };
    const book = new IdleProcesses(async () => {}, async () => {
      starts += 1;
      if (starts === 1) throw failure;
    }, 100, (error) => { reported.push(error); });
    try {
      book.adopt('/project', process);
      await advance(100);
      book.prepare('/project');
      await advance();
      expect(starts).toBe(1);
      expect(reported).toEqual([failure]);
      await book.resume('/project');
      expect(starts).toBe(2);
      expect(reported).toEqual([failure]);
    } finally { book.dispose(); }
  });
});
