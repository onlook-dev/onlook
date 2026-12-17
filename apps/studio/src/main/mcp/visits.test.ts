import { afterEach, beforeEach, describe, expect, jest, test } from 'bun:test';
import { createVisits, editKindOf, VISIT_IDLE_MS, type FileWatch, type VisitFiles, type VisitSummary } from './visits.js';

const turn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

function recorded(watch: (cwd: string) => FileWatch | undefined = () => undefined) {
  const sent: VisitSummary<string>[] = [];
  const watched: string[] = [];
  const visits = createVisits<string>({
    watch: (cwd) => {
      watched.push(cwd);
      return watch(cwd);
    },
    send: (summary) => sent.push(summary),
  });
  return { visits, sent, watched };
}

const seen = (files: VisitFiles): FileWatch => ({ end: () => Promise.resolve(files), close: () => Promise.resolve() });

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

describe('an outside agent visit', () => {
  test('starts at the first call naming the Project and ends the idle wait after its last call ended', async () => {
    const { visits, sent, watched } = recorded();
    const done = visits.began('s1', '/p', 'first');
    jest.advanceTimersByTime(1_000);
    done('list_frames', true);
    visits.began('s1', '/p', 'later')('list_frames', true);
    jest.advanceTimersByTime(VISIT_IDLE_MS - 1);
    await turn();
    expect(sent).toEqual([]);
    jest.advanceTimersByTime(1);
    await turn();
    expect(sent).toEqual([expect.objectContaining({ seat: 's1', cwd: '/p', about: 'first', duration_ms: 1_000, tool_calls: 2, ended_by: 'idle' })]);
    expect(watched).toEqual(['/p']);
  });

  test('stays open while a call is still running, however long it takes', async () => {
    const { visits, sent } = recorded();
    const slow = visits.began('s1', '/p', '');
    visits.began('s1', '/p', '')('list_frames', true);
    jest.advanceTimersByTime(VISIT_IDLE_MS * 2);
    await turn();
    expect(sent).toEqual([]);
    slow('capture_frame', true);
    jest.advanceTimersByTime(VISIT_IDLE_MS);
    await turn();
    expect(sent).toEqual([expect.objectContaining({ tool_calls: 2, duration_ms: VISIT_IDLE_MS * 2 })]);
  });

  test('a call restarts the idle wait', async () => {
    const { visits, sent } = recorded();
    visits.began('s1', '/p', '')('list_frames', true);
    jest.advanceTimersByTime(VISIT_IDLE_MS - 1);
    visits.began('s1', '/p', '')('list_frames', true);
    jest.advanceTimersByTime(VISIT_IDLE_MS - 1);
    await turn();
    expect(sent).toEqual([]);
    jest.advanceTimersByTime(1);
    await turn();
    expect(sent).toHaveLength(1);
  });

  test('each session on each Project is its own visit, and a session ending ends only its own', async () => {
    const { visits, sent } = recorded();
    visits.began('s1', '/p', '')('list_frames', true);
    visits.began('s1', '/q', '')('list_frames', true);
    visits.began('s2', '/p', '')('list_frames', true);
    await visits.endSession('s1');
    expect(sent.map((visit) => [visit.seat, visit.cwd, visit.ended_by])).toEqual([['s1', '/p', 'session_end'], ['s1', '/q', 'session_end']]);
    await visits.endAll();
    expect(sent.map((visit) => [visit.seat, visit.cwd, visit.ended_by]).at(-1)).toEqual(['s2', '/p', 'quit']);
  });

  test('a call answered after its visit ended counts toward no visit', async () => {
    const { visits, sent } = recorded();
    const late = visits.began('s1', '/p', '');
    await visits.endSession('s1');
    late('create_frame', true);
    jest.advanceTimersByTime(VISIT_IDLE_MS);
    await turn();
    expect(sent).toEqual([expect.objectContaining({ tool_calls: 0, canvas_edits: 0 })]);
  });

  test('counts canvas edits and Onlook file edits that worked, and pointing a Frame at a url is neither', async () => {
    const { visits, sent } = recorded();
    const call = (tool: Parameters<ReturnType<typeof visits.began>>[0], ok: boolean) => visits.began('s1', '/p', '')(tool, ok);
    call('create_frame', true);
    call('create_frame', false);
    call('resize_frame', true);
    call('set_frame_url', true);
    call('write_project_file', true);
    call('edit_project_file', false);
    call('list_frames', true);
    await visits.endAll();
    expect(sent).toEqual([expect.objectContaining({ tool_calls: 7, canvas_edits: 2, onlook_file_edits: 1, had_visible_edit: true })]);
    expect(Object.keys(sent[0]!)).not.toContain('files');
  });

  test('a changed file alone is a visible edit, and a visit that changed nothing is not', async () => {
    const changed = recorded(() => seen({ files_changed: 1, lines_added: 3, lines_removed: 0 }));
    changed.visits.began('s1', '/p', '')('capture_frame', true);
    await changed.visits.endSession('s1');
    expect(changed.sent).toEqual([expect.objectContaining({ files: { files_changed: 1, lines_added: 3, lines_removed: 0 }, canvas_edits: 0, had_visible_edit: true })]);

    const unchanged = recorded(() => seen({ files_changed: 0, lines_added: 0, lines_removed: 0 }));
    unchanged.visits.began('s1', '/p', '')('capture_frame', true);
    await unchanged.visits.endSession('s1');
    expect(unchanged.sent).toEqual([expect.objectContaining({ had_visible_edit: false })]);
  });

  test('files Onlook could not read are left out, not counted as none, and so is whether an edit showed', async () => {
    const { visits, sent } = recorded(() => ({ end: () => Promise.reject(new Error('git failed')), close: () => Promise.resolve() }));
    visits.began('s1', '/p', '')('list_frames', true);
    await visits.endSession('s1');
    expect(Object.keys(sent[0]!)).not.toContain('files');
    expect(Object.keys(sent[0]!)).not.toContain('had_visible_edit');
  });

  test('a canvas edit is a visible edit even when the files were not seen', async () => {
    const { visits, sent } = recorded();
    visits.began('s1', '/p', '')('create_text', true);
    await visits.endSession('s1');
    expect(sent).toEqual([expect.objectContaining({ canvas_edits: 1, had_visible_edit: true })]);
    expect(Object.keys(sent[0]!)).not.toContain('files');
  });

  test('a send that throws fails neither a session end nor quit', async () => {
    const visits = createVisits<string>({ watch: () => undefined, send: () => { throw new Error('send failed'); } });
    visits.began('s1', '/p', '')('list_frames', true);
    visits.began('s2', '/p', '')('list_frames', true);
    expect(await visits.endSession('s1')).toBeUndefined();
    expect(await visits.endAll()).toBeUndefined();
  });

  test('at quit, every visit is sent at once without its files, and its watch is given up without looking again', async () => {
    const looked: string[] = [];
    const closed: string[] = [];
    const { visits, sent } = recorded((cwd) => ({
      end: () => {
        looked.push(cwd);
        return Promise.resolve({ files_changed: 2, lines_added: 1, lines_removed: 1 });
      },
      close: () => {
        closed.push(cwd);
        return new Promise<void>(() => undefined);
      },
    }));
    visits.began('s1', '/p', '')('list_frames', true);
    visits.began('s2', '/q', '')('list_frames', true);
    await visits.endAll();
    expect(sent.map((visit) => [visit.cwd, visit.ended_by])).toEqual([['/p', 'quit'], ['/q', 'quit']]);
    expect(sent.every((visit) => !Object.hasOwn(visit, 'files') && !Object.hasOwn(visit, 'had_visible_edit'))).toBe(true);
    expect(looked).toEqual([]);
    expect(closed).toEqual(['/p', '/q']);
  });

  test('no visit starts once quit has begun', async () => {
    const { visits, sent, watched } = recorded();
    await visits.endAll();
    visits.began('s1', '/p', '')('create_frame', true);
    jest.advanceTimersByTime(VISIT_IDLE_MS);
    await visits.endSession('s1');
    await turn();
    expect(sent).toEqual([]);
    expect(watched).toEqual([]);
  });
});

test('only edit tools and Onlook file tools count as edits', () => {
  expect(editKindOf('move_frames')).toBe('canvas');
  expect(editKindOf('delete_page')).toBe('canvas');
  expect(editKindOf('delete_project_file')).toBe('file');
  expect(editKindOf('capture_frame')).toBeUndefined();
  expect(editKindOf('point_at')).toBeUndefined();
  expect(editKindOf('open_folder')).toBeUndefined();
});
