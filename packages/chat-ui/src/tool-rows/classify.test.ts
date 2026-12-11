import { describe, expect, it } from 'bun:test';
import { foldSessionState, type StudioEvent, type ToolCallView } from '@studio/events';
import { classifyToolCalls, groupStatus, rowStatus } from './classify.js';
import { TOOL_LINE_IDS, type ToolLineStrings } from './lines.js';

function call(
  displayStatus: ToolCallView['displayStatus'],
  name = 'Bash',
  extra: Partial<ToolCallView> = {},
): ToolCallView {
  return {
    toolCallId: `t-${name}-${displayStatus}-${String(Math.random()).slice(2, 8)}`,
    name,
    kind: 'execute',
    title: name,
    status: displayStatus === 'awaiting_approval' ? 'pending' : displayStatus,
    displayStatus,
    startedAt: 0,
    ...extra,
  };
}

describe('rowStatus', () => {
  it('reads a canceled call as canceled, not completed', () => {
    expect(rowStatus(call('canceled'))).toBe('canceled');
  });

  it('keeps failed and denied on the error arm (inverse)', () => {
    expect(rowStatus(call('failed'))).toBe('error');
    expect(rowStatus(call('denied'))).toBe('error');
  });

  it('keeps completed on completed, and every unsettled state on running', () => {
    expect(rowStatus(call('completed'))).toBe('completed');
    expect(rowStatus(call('pending'))).toBe('running');
    expect(rowStatus(call('in_progress'))).toBe('running');
    expect(rowStatus(call('awaiting_approval'))).toBe('running');
  });
});

describe('groupStatus', () => {
  it('is as settled as its saddest member: running › error › canceled › completed', () => {
    expect(groupStatus([call('completed'), call('canceled')])).toBe('canceled');
    expect(groupStatus([call('failed'), call('canceled')])).toBe('error');
    expect(groupStatus([call('in_progress'), call('failed'), call('canceled')])).toBe('running');
    expect(groupStatus([call('completed'), call('completed')])).toBe('completed');
  });
});

const lines = { strings: Object.fromEntries(TOOL_LINE_IDS.map((id) => [id, { running: id, done: id }])) as ToolLineStrings, nameOf: () => undefined };

describe('classifyToolCalls', () => {
  it('omits scratch writes from live and completed activity without hiding project edits', () => {
    const base = { sessionId: 'session', seq: 1, ts: 0, eventId: 'start' };
    const events: StudioEvent[] = [
      { ...base, type: 'tool.start', toolCallId: 'scratch', name: 'Write', title: 'Write', kind: 'edit', status: 'in_progress', fileChanges: [] },
      { ...base, seq: 2, eventId: 'update', type: 'tool.update', toolCallId: 'scratch', input: { file_path: '../scratch/helper.py' }, fileActivity: 'outside-project' },
      { ...base, seq: 3, eventId: 'edit', type: 'tool.start', toolCallId: 'edit', name: 'Edit', title: 'Edit', kind: 'edit', status: 'in_progress', input: { file_path: 'src/heading.ts' }, fileChanges: [{ path: 'src/heading.ts', operation: 'edit' }] },
    ];
    const rows = (log: StudioEvent[]) => foldSessionState(log).items.flatMap((item) => item.kind === 'tools' ? classifyToolCalls(item.calls, lines) : []);
    expect(rows(events.slice(0, 1))).toHaveLength(1);
    expect(rows(events.slice(0, 2))).toEqual([]);
    expect(rows(events)).toMatchObject([{ kind: 'file', verb: 'edit', fileName: 'heading.ts', status: 'running' }]);
    expect(rows([...events, { ...base, seq: 4, eventId: 'end', type: 'tool.end', toolCallId: 'scratch', status: 'completed' }])).toMatchObject([
      { kind: 'file', verb: 'edit', fileName: 'heading.ts', status: 'running' },
    ]);
  });

  it('shows the project operation in a patch that starts with an outside file', () => {
    const patch = call('completed', 'Write', {
      target: '/tmp/helper.py',
      input: { changes: [{ path: '/tmp/helper.py' }, { path: 'src/heading.ts' }] },
      fileActivity: { name: 'Edit', target: 'src/heading.ts' },
    });
    expect(classifyToolCalls([patch], lines)).toMatchObject([
      { kind: 'file', verb: 'edit', fileName: 'heading.ts' },
    ]);
    expect(classifyToolCalls([{ ...patch, fileActivity: 'outside-project' }], lines)).toEqual([]);
  });

  it('keeps reads, commands and writes from older transcripts without scope metadata', () => {
    const read = call('completed', 'Read', { input: { file_path: '/tmp/notes.txt' } });
    const command = call('completed', 'Bash', { input: { command: 'bun test' } });
    const write = call('completed', 'Write', { input: { file_path: 'welcome.ts' } });
    expect(classifyToolCalls([read, command, write], lines)).toMatchObject([
      { kind: 'row', verb: 'read', target: 'notes.txt' },
      { kind: 'row', verb: 'run', target: 'bun test' },
      { kind: 'file', verb: 'write', fileName: 'welcome.ts' },
    ]);
  });

  it.each([['failed', 'error'], ['denied', 'error'], ['canceled', 'canceled']] as const)('retains a %s scratch outcome without naming the file', (outcome, status) => {
    const write = call(outcome, 'Write', { input: { file_path: '/tmp/helper.py' }, fileActivity: 'outside-project' });
    expect(classifyToolCalls([write], lines)).toMatchObject([{ kind: 'row', line: 'other', status }]);
    expect(classifyToolCalls([write], lines)[0]).not.toHaveProperty('target');
  });

  it('does not fold an unrelated read into a retargeted patch with the same basename', () => {
    const read = call('completed', 'Read', { target: 'docs/heading.ts' });
    const patch = call('completed', 'Write', { target: '/tmp/helper.py', fileActivity: { name: 'Edit', target: 'src/heading.ts' } });
    expect(classifyToolCalls([read, patch], lines)).toMatchObject([
      { kind: 'row', verb: 'read', target: 'heading.ts' },
      { kind: 'file', verb: 'edit', fileName: 'heading.ts' },
    ]);
  });

  it('carries canceled through to a single row and a grouped file run', () => {
    const single = classifyToolCalls([call('canceled', 'Bash', { input: { command: 'bun test' } })], lines);
    expect(single[0]).toMatchObject({ status: 'canceled' });

    const files = ['a.ts', 'b.ts'].map((path) =>
      call('completed', 'Read', { input: { file_path: `src/${path}` } }),
    );
    files.push(call('canceled', 'Read', { input: { file_path: 'src/c.ts' } }));
    const grouped = classifyToolCalls(files, lines);
    expect(grouped).toHaveLength(1);
    expect(grouped[0]).toMatchObject({ kind: 'grouped-files', status: 'canceled' });
  });
});

describe('a question in a run of tools', () => {
  const asked = [{ question: 'Which fix?', header: 'Fix', options: [{ label: 'Skip scripts', description: '' }] }];
  const question = (extra: Partial<ToolCallView>): ToolCallView => call('completed', 'AskUserQuestion', { kind: 'other', ...extra });

  it('takes its place in call order and splits the commands on either side of it', () => {
    const before = call('completed');
    const answered = question({ answeredQuestions: { questions: asked, answers: { 'Which fix?': 'Skip scripts' } } });
    const after = call('completed');
    const nodes = classifyToolCalls([before, answered, after], lines);
    expect(nodes.map((node) => [node.kind, node.key])).toEqual([
      ['row', before.toolCallId],
      ['answered', answered.toolCallId],
      ['row', after.toolCallId],
    ]);
  });

  it('does the same for a dismissed question', () => {
    const before = call('completed');
    const dismissed = question({ displayStatus: 'canceled', status: 'canceled', dismissedQuestions: asked });
    const after = call('completed');
    expect(classifyToolCalls([before, dismissed, after], lines).map((node) => node.kind)).toEqual(['row', 'dismissed', 'row']);
  });
});
