import { afterEach, expect, test } from 'bun:test';
import { takeComplaints } from '../testing/dom.js';
import { unlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { transformAsync } from '@babel/core';
import { act, memo, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { nextTaskPicturesLine, SUGGEST_NEXT_TASKS_TOOL, type ToolCallView, type TranscriptItem } from '@studio/events';
import { isAwaitingPictures, placeNextTasks, type NextTaskPictures } from '@studio/chat-ui';
import { createPictureLoads, PICTURE_WAIT_MS, type PictureLoads } from './nextTaskPictures.js';

type Hook = (loads: PictureLoads, items: readonly TranscriptItem[], isStreaming: boolean) => NextTaskPictures;

const SOURCE = join(import.meta.dirname, 'NextTaskPicture.tsx');
/** Beside the source: the compiled module keeps the original's relative imports. `.scratch.` so a killed run leaves nothing Git can see. */
const COMPILED = join(import.meta.dirname, `NextTaskPicture.compiled-${String(process.pid)}.scratch.tsx`);

let compiled: Promise<Hook> | undefined;

/** The hook as the renderer build ships it: the compiler infers its own dependencies, and a hand-written one the body never reads is dropped (ONL-3771). */
function compiledHook(): Promise<Hook> {
  compiled ??= (async () => {
    const resolve = createRequire(import.meta.url);
    const source = await Bun.file(SOURCE).text();
    const out = await transformAsync(source, {
      filename: SOURCE,
      babelrc: false,
      configFile: false,
      parserOpts: { plugins: ['jsx', 'typescript'] },
      plugins: [[resolve('babel-plugin-react-compiler') as never, { target: '19' }]],
    });
    const code = out?.code ?? '';
    // A hook the compiler bailed out of keeps its hand-written dependencies, and every case below would pass on it (ONL-3771).
    expect(code).toMatch(/function useNextTaskPictures\([^)]*\) \{\s*const \$ = _c\(/);
    writeFileSync(COMPILED, code);
    try {
      return ((await import(COMPILED)) as { useNextTaskPictures: Hook }).useNextTaskPictures;
    } finally {
      unlinkSync(COMPILED);
    }
  })();
  return compiled;
}

const CLIP = 'a1b2c3d4e5f6-11111111-2222-4333-8444-555555555555';
const TASKS = ['Tidy the hero', 'Show it on mobile', 'Try a darker button'];
const OFFER: ToolCallView = {
  toolCallId: 's1',
  name: SUGGEST_NEXT_TASKS_TOOL,
  kind: 'other',
  title: 'Suggest next tasks',
  status: 'completed',
  displayStatus: 'completed',
  startedAt: 0,
  input: { tasks: TASKS },
  result: `Studio is showing these tasks.\n${nextTaskPicturesLine([{ clip: CLIP }, null, null])}`,
};
const ITEMS: readonly TranscriptItem[] = [
  { kind: 'user', id: 'u1', text: 'Make the headline warmer' },
  { kind: 'assistant-text', id: 'a1', text: 'Below are a few tweaks to make before you send it.', isStreaming: false },
  { kind: 'tools', id: 'g1', calls: [OFFER] },
];
const CARD = placeNextTasks(ITEMS, false).get('a1')!;

/** Stands in for the transcript row, which is `memo`ed and so redraws only when the pictures it was handed change. */
const Row = memo(function Row({ pictures }: { pictures: NextTaskPictures }): ReactNode {
  return <span data-testid="card">{isAwaitingPictures(CARD, pictures.isSettled) ? 'waiting' : 'shown'}</span>;
});

function Panel({ hook, loads }: { hook: Hook; loads: PictureLoads }): ReactNode {
  return <Row pictures={hook(loads, ITEMS, false)} />;
}

let root: Root | undefined;
let container: HTMLDivElement | undefined;

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  container?.remove();
  container = undefined;
  expect(takeComplaints()).toEqual([]);
});

async function draw(loads: PictureLoads): Promise<() => string | undefined> {
  const hook = await compiledHook();
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root?.render(<Panel hook={hook} loads={loads} />));
  return () => container?.querySelector('[data-testid="card"]')?.textContent ?? undefined;
}

test('shows the card once a clip drawn before its bytes arrived has loaded (ONL-3771)', async () => {
  const answers: ((url: string | null) => void)[] = [];
  const loads = createPictureLoads({
    peek: () => undefined,
    resolve: () => new Promise((finish) => answers.push(finish)),
    schedule: () => undefined,
  });

  const card = await draw(loads);
  expect(card()).toBe('waiting');

  await act(async () => answers[0]?.('blob:clip'));
  expect(card()).toBe('shown');
});

test('shows the card as text once the wait for a clip that never arrives runs out (ONL-3771)', async () => {
  const timers: { ms: number; run: () => void }[] = [];
  const loads = createPictureLoads({
    peek: () => undefined,
    resolve: () => new Promise(() => undefined),
    schedule: (ms, run) => timers.push({ ms, run }),
  });

  const card = await draw(loads);
  expect(card()).toBe('waiting');
  expect(timers.map(({ ms }) => ms)).toEqual([PICTURE_WAIT_MS]);

  await act(async () => timers[0]?.run());
  expect(card()).toBe('shown');
});

test('loads the clip again when a project switch clears it, and its old bytes leave the card alone (ONL-3771)', async () => {
  const answers: ((url: string | null) => void)[] = [];
  let clear: () => void = () => undefined;
  const loads = createPictureLoads({
    peek: () => undefined,
    resolve: () => new Promise((finish) => answers.push(finish)),
    subscribeClear: (listener) => {
      clear = listener;
      return () => undefined;
    },
    schedule: () => undefined,
  });

  const card = await draw(loads);
  await act(async () => answers[0]?.('blob:clip'));
  expect(card()).toBe('shown');

  await act(async () => clear());
  expect(card()).toBe('waiting');

  // The clip is asked for again only because the clear reaches the tracking effect; without that the card waits for bytes nobody fetches.
  expect(answers).toHaveLength(2);
  await act(async () => answers[1]?.('blob:again'));
  expect(card()).toBe('shown');

  await act(async () => answers[0]?.('blob:clip'));
  expect(card()).toBe('shown');
});
