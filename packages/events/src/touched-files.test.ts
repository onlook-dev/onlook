import { describe, expect, it } from 'bun:test';
import type { StudioEvent, ToolFileChange, TouchedFileView, TurnFileObservation } from './events.js';
import { createTouchedFilesProjection, touchedFilesOf } from './touched-files.js';

const base = { sessionId: 's', eventId: 'e', seq: 1, ts: 1 };
const turn = (turnId: string): StudioEvent => ({ ...base, type: 'turn.started', turnId });
const start = (toolCallId: string, fileChanges: ToolFileChange[]): StudioEvent => ({
  ...base, type: 'tool.start', toolCallId, name: 'Edit', kind: 'edit', title: 'Edit', status: 'in_progress', fileChanges,
});
const end = (toolCallId: string, status: 'completed' | 'canceled' | 'failed' | 'denied'): StudioEvent => ({ ...base, type: 'tool.end', toolCallId, status });
const file = (path: string, operation: ToolFileChange['operation'] = 'edit'): ToolFileChange => ({ path, operation });
const observe = (turnId: string, observation: TurnFileObservation): StudioEvent => ({ ...base, type: 'turn.files', turnId, observation });

it('adds observed files after turn end and rejects stale results for an older turn', () => {
  const result = observe('one', { phase: 'ready', files: [file('shell.txt', 'create')] });
  const ended: StudioEvent = { ...base, type: 'turn.ended', turnId: 'one' };
  expect(touchedFilesOf([turn('one'), ended, result])).toEqual([{ path: 'shell.txt', status: 'created', hasSuccessfulChange: true }]);
  expect(touchedFilesOf([turn('one'), ended, turn('two'), result])).toEqual([]);
});

it.each([
  { phase: 'ready', files: [] },
  { phase: 'ready', files: [{ ...file('live.txt', 'delete'), additions: 99, deletions: 99 }] },
] satisfies TurnFileObservation[])('leaves tool rows live and unchanged for %j', (observation) => {
  const projection = createTouchedFilesProjection();
  const live = projection.append([turn('one'), start('tool', [file('live.txt')])]);
  expect(live).toEqual([{ path: 'live.txt', status: 'editing' }]);
  expect(projection.append([observe('one', observation)])).toBe(live);
  const completed = projection.append([end('tool', 'completed')]);
  expect(completed).toEqual([{ path: 'live.txt', status: 'edited', hasSuccessfulChange: true }]);
  expect(projection.append([{ ...base, type: 'turn.ended', turnId: 'one' }, observe('one', observation)])).toBe(completed);
});

it('adds only absent paths without changing tool row identity, status, counts or order', () => {
  const projection = createTouchedFilesProjection();
  const toolFiles = projection.append([
    turn('one'),
    start('edit', [{ ...file('src/edited.ts'), additions: 4, deletions: 2 }]), end('edit', 'completed'),
    start('failed', [file('src/failed.ts')]), end('failed', 'failed'),
    start('denied', [file('src/denied.ts')]), end('denied', 'denied'),
    start('ignored', [file('ignored/output.txt', 'create')]), end('ignored', 'completed'),
    start('submodule', [file('vendor/module/source.ts')]), end('submodule', 'completed'),
    { ...base, type: 'turn.ended', turnId: 'one' },
  ]);
  expect(toolFiles).toEqual([
    { path: 'src/edited.ts', status: 'edited', hasSuccessfulChange: true, additions: 4, deletions: 2 },
    { path: 'src/failed.ts', status: 'failed' },
    { path: 'src/denied.ts', status: 'denied' },
    { path: 'ignored/output.txt', status: 'created', hasSuccessfulChange: true },
    { path: 'vendor/module/source.ts', status: 'edited', hasSuccessfulChange: true },
  ]);
  const duplicate = observe('one', { phase: 'ready', files: [...toolFiles].reverse().map(({ path }) => ({ ...file(path, 'delete'), additions: 99, deletions: 99 })) });
  expect(projection.append([duplicate])).toBe(toolFiles);
  const result = observe('one', { phase: 'ready', files: [
    { ...file('shell/new.txt', 'create'), additions: 3, deletions: 0 },
    file('src/failed.ts', 'delete'),
    file('shell/deleted.txt', 'delete'),
    file('shell/new.txt', 'delete'),
    file('shell/edited.txt'),
  ] });
  const merged = projection.append([result]);
  expect(merged).toEqual([...toolFiles,
    { path: 'shell/new.txt', status: 'created', hasSuccessfulChange: true, additions: 3, deletions: 0 },
    { path: 'shell/deleted.txt', status: 'deleted', hasSuccessfulChange: true },
    { path: 'shell/edited.txt', status: 'edited', hasSuccessfulChange: true },
  ]);
  for (const [index, view] of toolFiles.entries()) expect(merged[index]).toBe(view);
  expect(projection.append([result, observe('one', { phase: 'ready', files: [] })])).toBe(merged);
});

it('keeps tool progress and turn-end settling after ready observations', () => {
  const projection = createTouchedFilesProjection();
  const live = projection.append([turn('one'), start('tool', [file('live.txt')])]);
  expect(projection.append([observe('one', { phase: 'ready', files: [file('live.txt', 'delete')] })])).toBe(live);
  expect(projection.append([end('tool', 'completed'), start('next', [file('next.txt')])])).toEqual([
    { path: 'live.txt', status: 'edited', hasSuccessfulChange: true },
    { path: 'next.txt', status: 'editing' },
  ]);
  expect(projection.append([{ ...base, type: 'turn.ended', turnId: 'one' }])).toEqual([
    { path: 'live.txt', status: 'edited', hasSuccessfulChange: true },
    { path: 'next.txt', status: 'stopped' },
  ]);
});

it.each([
  { phase: 'ready', files: [] },
  { phase: 'ready', files: [file('stale.txt')] },
] satisfies TurnFileObservation[])('ignores unowned and stale observations %j', (observation) => {
  const projection = createTouchedFilesProjection();
  expect(projection.append([observe('one', observation)])).toEqual([]);
  projection.append([turn('one'), { ...base, type: 'turn.ended', turnId: 'one' }, turn('two')]);
  const current = projection.append([start('current', [file('current.txt')])]);
  expect(projection.append([observe('one', observation)])).toBe(current);
  expect(projection.append([end('current', 'completed')])).toEqual([{ path: 'current.txt', status: 'edited', hasSuccessfulChange: true }]);
});

it('matches one-shot projection at every batch boundary across asynchronous observations', () => {
  const events: StudioEvent[] = [
    turn('one'), start('first', [file('first.txt')]),
    observe('one', { phase: 'ready', files: [] }),
    start('second', [file('second.txt')]), end('first', 'completed'), end('second', 'denied'),
    { ...base, type: 'turn.ended', turnId: 'one' },
    observe('one', { phase: 'ready', files: [file('second.txt', 'delete'), file('shell.txt', 'create')] }),
    observe('one', { phase: 'ready', files: [] }),
    turn('two'), start('third', [file('third.txt')]),
    observe('one', { phase: 'ready', files: [file('stale.txt')] }),
    { ...base, type: 'session.ended', reason: 'interrupted' },
    observe('two', { phase: 'ready', files: [file('third.txt'), file('last.txt')] }),
  ];
  const expected: TouchedFileView[] = [
    { path: 'third.txt', status: 'stopped' },
    { path: 'last.txt', status: 'edited', hasSuccessfulChange: true },
  ];
  expect(touchedFilesOf(events)).toEqual(expected);
  for (let split = 0; split <= events.length; split++) {
    const projection = createTouchedFilesProjection();
    expect(projection.append(events.slice(0, split))).toEqual(touchedFilesOf(events.slice(0, split)));
    expect(projection.append(events.slice(split))).toEqual(expected);
  }
  const incremental = createTouchedFilesProjection();
  for (const [index, event] of events.entries()) {
    expect(incremental.append([event])).toEqual(touchedFilesOf(events.slice(0, index + 1)));
  }
});

it('uses per-file outcomes for a partially failed deletion and freezes them after completion', () => {
  const paths = ['first.ts', 'second.ts', 'third.ts'];
  const result = JSON.stringify({ ok: false, deleted: ['first.ts', 'third.ts'], notDeleted: [{ path: 'second.ts', reason: 'Permission denied.' }] });
  const projection = createTouchedFilesProjection();
  projection.append([turn('delete-turn'), start('delete', paths.map((path) => file(path, 'delete')))]);
  const finished = projection.append([{ ...base, type: 'tool.end', toolCallId: 'delete', status: 'failed', result }]);
  expect(finished.map(({ path, status }) => ({ path, status }))).toEqual([
    { path: 'first.ts', status: 'deleted' }, { path: 'second.ts', status: 'failed' }, { path: 'third.ts', status: 'deleted' },
  ]);
  expect(projection.append([end('delete', 'canceled')])).toBe(finished);
});

/** Dirtying an older path in a later batch must not move it: the rows are read in first-seen order, which a one-shot fold gets for free and a projection has to keep. */
it('keeps first-seen path order when a later batch dirties an earlier path', () => {
  const events: StudioEvent[] = [
    turn('turn'),
    { ...base, type: 'tool.start', toolCallId: 'first', name: 'Edit', kind: 'edit', title: 'Edit', status: 'in_progress' },
    start('second', [file('b.ts')]),
    { ...base, type: 'tool.update', toolCallId: 'first', fileChanges: [file('a.ts')] },
  ];
  const projection = createTouchedFilesProjection();
  projection.append(events.slice(0, 3));
  expect(projection.append(events.slice(3)).map(view => view.path)).toEqual(['b.ts', 'a.ts']);
  expect(projection.append(events.slice(3))).toEqual(touchedFilesOf(events) as TouchedFileView[]);
});

it('retains untouched file views and skips unrelated or frozen tool updates', () => {
  const projection = createTouchedFilesProjection();
  const first = projection.append([turn('turn'), start('first', [file('first.ts')]), start('second', [file('second.ts')])]);
  const unchanged = projection.append([{ ...base, type: 'tool.update', toolCallId: 'first', title: 'Writing file' }]);
  expect(unchanged).toBe(first);
  expect(projection.append([{ ...base, type: 'tool.update', toolCallId: 'missing', status: 'completed' }])).toBe(first);
  const finished = projection.append([end('first', 'completed')]);
  expect(finished[1]).toBe(first[1]);
  expect(first[0]?.status).toBe('editing');
  expect(finished[0]?.status).toBe('edited');
  expect(projection.append([{ ...base, type: 'tool.update', toolCallId: 'first', fileChanges: [file('first.ts', 'delete')] }])).toBe(finished);
});

describe('latest turn touched files', () => {
  it('replaces partial counts, sums completed calls once and excludes unsuccessful calls', () => {
    const change = { ...file('a.ts'), additions: 2, deletions: 1 };
    const update: StudioEvent = { ...base, type: 'tool.update', toolCallId: 'a', fileChanges: [{ ...change, additions: 4 }] };
    const events = [turn('t1'), start('a', [change]), update, update, end('a', 'completed'), start('b', [change]), end('b', 'completed'), start('c', [change]), end('c', 'denied')];
    expect(touchedFilesOf(events)).toEqual([{ path: 'a.ts', status: 'denied', hasSuccessfulChange: true, additions: 6, deletions: 2 }]);
    expect(touchedFilesOf([turn('t1'), start('a', [change]), end('a', 'failed')])).toEqual([{ path: 'a.ts', status: 'failed' }]);
  });
  it('keeps counts unknown when one successful edit has no counts', () => {
    expect(touchedFilesOf([turn('t1'), start('a', [{ ...file('a.ts'), additions: 2, deletions: 1 }]), end('a', 'completed'), start('b', [file('a.ts')]), end('b', 'completed')])).toEqual([{ path: 'a.ts', status: 'edited', hasSuccessfulChange: true }]);
  });
  it('grows at start, ignores reads and coalesces paths in first-touch order', () => {
    const events = [turn('t1'), start('a', [file('src/a.ts'), file('src/b.ts', 'create')]), start('read', []), start('b', [file('src/a.ts')])];
    expect(touchedFilesOf(events)).toEqual([{ path: 'src/a.ts', status: 'editing' }, { path: 'src/b.ts', status: 'editing' }]);
  });

  it('settles mixed operations per file and retains creation across subsequent edits', () => {
    const events = [turn('t1'), start('a', [file('new.ts', 'create'), file('old.ts', 'delete'), file('edit.ts')]), end('a', 'completed')];
    expect(touchedFilesOf(events)).toEqual([{ path: 'new.ts', status: 'created', hasSuccessfulChange: true }, { path: 'old.ts', status: 'deleted', hasSuccessfulChange: true }, { path: 'edit.ts', status: 'edited', hasSuccessfulChange: true }]);
    expect(touchedFilesOf([...events, start('b', [file('new.ts')]), end('b', 'completed')])[0]?.status).toBe('created');
  });

  it.each(['canceled', 'failed', 'denied'] as const)('never completes %s, even after late success', (status) => {
    expect(touchedFilesOf([turn('t1'), start('a', [file('a.ts')]), end('a', status), end('a', 'completed')]))
      .toEqual([{ path: 'a.ts', status: status === 'canceled' ? 'stopped' : status }]);
  });

  it('keeps the stopped list and rejects late tools or updates after turn end', () => {
    const stopped: StudioEvent[] = [turn('t1'), start('a', [file('a.ts')]), end('a', 'completed'), start('b', [file('b.ts')]), { ...base, type: 'turn.ended', turnId: 't1', stopReason: 'interrupted' }];
    const expected: TouchedFileView[] = [{ path: 'a.ts', status: 'edited', hasSuccessfulChange: true }, { path: 'b.ts', status: 'stopped' }];
    expect(touchedFilesOf(stopped)).toEqual(expected);
    expect(touchedFilesOf([...stopped, end('b', 'completed'), start('late', [file('late.ts')])])).toEqual(expected);
    expect(touchedFilesOf([...stopped, turn('t2')])).toEqual([]);
  });

  it('accepts paths learned after an empty start without resurrecting a canceled tool', () => {
    const update: StudioEvent = { ...base, type: 'tool.update', toolCallId: 'a', fileChanges: [file('a.ts')] };
    expect(touchedFilesOf([turn('t1'), start('a', []), update])[0]?.status).toBe('editing');
    expect(touchedFilesOf([turn('t1'), start('a', []), end('a', 'canceled'), update])[0]?.status).toBe('stopped');
  });

  it('keeps a file editing until all overlapping changes finish', () => {
    expect(touchedFilesOf([turn('t1'), start('a', [file('a.ts')]), start('b', [file('a.ts')]), end('a', 'completed')])[0]?.status).toBe('editing');
  });

  it('uses revised operations while running but freezes the operation on completion', () => {
    const revision: StudioEvent = { ...base, type: 'tool.update', toolCallId: 'a', fileChanges: [file('a.ts', 'delete')] };
    expect(touchedFilesOf([turn('t1'), start('a', [file('a.ts')]), revision, end('a', 'completed')]))
      .toEqual([{ path: 'a.ts', status: 'deleted', hasSuccessfulChange: true }]);
    expect(touchedFilesOf([turn('t1'), start('a', [file('a.ts')]), end('a', 'completed'), revision]))
      .toEqual([{ path: 'a.ts', status: 'edited', hasSuccessfulChange: true }]);
  });
});
