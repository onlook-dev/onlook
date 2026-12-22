import { describe, expect, it } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ToolCallView, ToolTurnPhase } from '@studio/events';
import { ToolCalls } from './ToolCalls.js';
import type { ChatStrings } from './strings.js';
import { TOOL_LINE_IDS, type ToolLineStrings } from './tool-rows/lines.js';

const asked = [{ question: 'Which fix?', header: 'Fix', options: [{ label: 'Skip scripts', description: '' }] }];
const toolLines = Object.fromEntries(TOOL_LINE_IDS.map((id) => [id, { running: id, done: id }])) as ToolLineStrings;
const strings = {
  toolVerbs: new Proxy({}, { get: () => ({ running: 'x', done: 'x' }) }),
  toolRows: { stepsDone: 'Ran {count} steps', stepsFailed: 'Ran {count} steps, {failed} failed', stepsRunningFailed: 'Running {count} steps, {failed} failed', failedSuffix: ' — failed', canceledSuffix: ' — stopped', commandCount: '{count} commands', commandsVerb: { running: 'Running {target}', done: 'Ran {target}' }, commandsFailed: 'Ran {count} commands, {failed} failed' },
  toolLines,
  responseDuration: '{seconds}s',
  responseDurationLong: '{minutes}m {seconds}s',
  questionSheet: { next: 'Next', send: 'Send', dismiss: 'Dismiss', step: '{at} of {total}', ownWords: 'Own words', dismissedOne: 'Question dismissed', dismissedMany: 'Questions dismissed' },
} as unknown as ChatStrings;

function call(toolCallId: string, name: string, extra: Partial<ToolCallView> = {}): ToolCallView {
  return { toolCallId, name, kind: 'other', title: name, status: 'completed', displayStatus: 'completed', startedAt: 0, ...extra };
}

const lookedOver = call('after', 'mcp__studio__list_frames');

describe('project connector presentation names', () => {
  const server = { id: 'project-a1b2c3', name: 'Palette tools', state: 'connected' as const };
  const namedStrings = { ...strings, toolLines: { ...toolLines, connector: { running: 'Using {name}', done: 'Used {name}' }, other: { running: 'Using a tool', done: 'Used a tool' } } };

  it('names transcript activities, expanded rows and failed rows without exposing tool ids in hover text', () => {
    for (const displayStatus of ['in_progress', 'completed', 'failed', 'canceled'] as const) {
      const connector = call('palette-call', `mcp__${server.id}__palette`, { displayStatus, title: server.id, errorMessage: server.id, result: 'Palette read.' });
      const markup = renderToStaticMarkup(<ToolCalls calls={[connector]} strings={namedStrings} connectors={[server]} chevronIcon={() => <span />} onRespond={() => {}} />);
      expect(markup).toContain('Palette tools');
      expect(markup).not.toContain(server.id);
    }
  });

  it('uses the same connector name on approval cards and their descriptions without changing approved arguments', () => {
    const connector = call('palette-call', `mcp__${server.id}__palette`, {
      displayStatus: 'awaiting_approval', status: 'pending',
      input: { server: server.id, tool: 'palette', arguments: { theme: 'violet' } },
      permission: { requestId: 'palette-permission', description: `Read from ${server.id}.`, options: [{ optionId: 'allow', label: 'Approve', kind: 'allow_once' }] },
    });
    const markup = renderToStaticMarkup(<ToolCalls calls={[connector]} strings={namedStrings} connectors={[server]} chevronIcon={() => <span />} onRespond={() => {}} />);
    expect(markup).toContain('Using Palette tools');
    expect(markup).toContain('Read from Palette tools.');
    expect(markup).toContain('violet');
    expect(markup).not.toContain(server.id);
    const missing = renderToStaticMarkup(<ToolCalls calls={[connector]} strings={namedStrings} chevronIcon={() => <span />} onRespond={() => {}} />);
    expect(missing).toContain('Using a tool');
    expect(missing).not.toContain(server.id);
    const literalName = renderToStaticMarkup(<ToolCalls calls={[connector]} strings={namedStrings} connectors={[{ ...server, name: 'Palette $$ tools' }]} chevronIcon={() => <span />} onRespond={() => {}} />);
    expect(literalName).toContain('Using Palette $$ tools');
    expect(literalName).toContain('Read from Palette $$ tools.');
    expect(literalName).not.toContain(server.id);
  });
});

function draw(calls: ToolCallView[], turnPhase: ToolTurnPhase = 'failed'): string {
  return renderToStaticMarkup(<ToolCalls calls={calls} turnPhase={turnPhase} strings={strings} chevronIcon={() => <span />} onRespond={() => {}} />);
}

function sitsAbove(markup: string, record: string): boolean {
  const at = markup.indexOf(`data-testid="${record}"`);
  const row = markup.indexOf('data-testid="tool-activity"');
  return at !== -1 && row !== -1 && at < row;
}

describe('a settled question sits where it was asked, above the tools that ran after it', () => {
  const answered = call('ask', 'AskUserQuestion', { answeredQuestions: { questions: asked, answers: { 'Which fix?': 'Skip scripts' } } });

  it('an answer', () => {
    expect(sitsAbove(draw([answered, lookedOver]), 'question-answered')).toBe(true);
  });

  it('a dismissal', () => {
    const dismissed = call('ask', 'AskUserQuestion', { status: 'canceled', displayStatus: 'canceled', dismissedQuestions: asked });
    expect(sitsAbove(draw([dismissed, lookedOver]), 'question-dismissed')).toBe(true);
  });
});

describe('runs of steps condense into their own activity', () => {
  it('keeps the attempted step count when a successful turn recovered from a grouped command failure', () => {
    const markup = draw([
      call('failed', 'Bash', { status: 'failed', displayStatus: 'failed', input: { command: 'exit 1' } }),
      call('retry', 'Bash', { input: { command: 'echo ready' } }),
      call('check', 'Bash', { input: { command: 'echo done' } }),
    ], 'succeeded');
    expect(markup).toContain('Ran 3 steps');
    expect(markup).not.toContain('1 failed');
    expect(markup).toContain('data-status="completed"');
  });

  it('counts a grouped run as the one step it shows', () => {
    const commands = Array.from({ length: 3 }, (_, index) => call(`command-${String(index)}`, 'Bash', { input: { command: `echo ${String(index)}` } }));
    const markup = draw([...commands, lookedOver]);
    expect(markup).toContain('Ran 2 steps');
    expect(markup).toContain('data-status="completed"');
  });

  it('leaves a single failed step its own sentence, said failed', () => {
    const markup = draw([call('failed', 'mcp__studio__create_frame', { status: 'failed', displayStatus: 'failed', input: { name: 'Home' } })]);
    expect(markup).toContain('frameAddNamed');
    expect(markup).toContain(' — failed');
    expect(markup).not.toContain('Ran 1 steps');
    expect(markup).not.toContain('1 failed');
    expect(markup).toContain('data-status="error"');
  });

  it.each([
    ['a file write', 'Write', { file_path: 'CHANGELOG.md' }],
    ['a canvas step', 'mcp__studio__create_frame', { name: 'Home' }],
  ])('says a single stopped step stopped, without calling it a failure: %s', (_, name, input) => {
    const markup = draw([call('stopped', name, { status: 'canceled', displayStatus: 'canceled', input })]);
    expect(markup).toContain('data-testid="tool-row-canceled"');
    expect(markup).not.toContain('data-testid="tool-row-failed"');
    expect(markup).toContain('data-status="completed"');
  });

  it('exposes failed steps without opening the activity', () => {
    const markup = draw([
      call('failed', 'mcp__studio__create_frame', { status: 'failed', displayStatus: 'failed' }),
      lookedOver,
    ]);
    expect(markup).toContain('Ran 2 steps, 1 failed');
    expect(markup).toContain('data-status="error"');
    expect(markup).toContain('aria-expanded="false"');
  });

  it('keeps failures visible when a turn ends badly with a step still in flight', () => {
    expect(draw([
      call('failed', 'Bash', { status: 'failed', displayStatus: 'failed', input: { command: 'exit 1' } }),
      call('running', 'Bash', { status: 'in_progress', displayStatus: 'in_progress', input: { command: 'echo ready' } }),
    ])).toContain('Running 2 steps, 1 failed');
  });

  it('says what a running turn is doing instead of a failure count it may withdraw', () => {
    const markup = draw([
      call('failed', 'Bash', { status: 'failed', displayStatus: 'failed', input: { command: 'exit 1' } }),
      call('running', 'Bash', { status: 'in_progress', displayStatus: 'in_progress', input: { command: 'echo ready' } }),
    ], 'running');
    expect(markup).not.toContain('1 failed');
    // The running step's own headline, not the settled summary: a count is not the only wrong answer.
    expect(markup).toContain('>Running </span>');
    expect(markup).toContain('>2 commands</span>');
    expect(markup).not.toContain('Ran 2 steps');
    expect(markup).toContain('data-status="running"');
  });

  it('counts no failures on a running turn whose steps have all settled', () => {
    const markup = draw([
      call('failed', 'mcp__studio__create_frame', { status: 'failed', displayStatus: 'failed' }),
      lookedOver,
    ], 'running');
    expect(markup).toContain('Ran 2 steps');
    expect(markup).not.toContain('1 failed');
    expect(markup).toContain('data-status="completed"');
  });

  it('does not count a stopped step as a failure', () => {
    expect(draw([call('stopped', 'Bash', { status: 'canceled', displayStatus: 'canceled' })])).not.toContain('1 failed');
  });

  it('counts each grouped file, including failures beyond the visible file-name cap', () => {
    expect(draw(Array.from({ length: 6 }, (_, index) => call(`read-${index}`, 'Read', {
      kind: 'read', input: { file_path: `src/file-${index}.tsx` },
      status: index >= 4 ? 'failed' : 'completed', displayStatus: index >= 4 ? 'failed' : 'completed',
    })))).toContain('Ran 6 steps, 2 failed');
  });

  it('never coalesces a failed read into a successful edit', () => {
    expect(draw([
      call('read', 'Read', { kind: 'read', input: { file_path: 'src/Header.tsx' }, status: 'failed', displayStatus: 'failed' }),
      call('edit', 'Edit', { kind: 'edit', input: { file_path: 'src/Header.tsx' } }),
    ])).toContain('Ran 2 steps, 1 failed');
  });

  it('keeps approval requests outside the collapsed steps', () => {
    const markup = draw([lookedOver, call('approval', 'Bash', {
      status: 'pending', displayStatus: 'awaiting_approval', input: { command: 'echo ready' },
      permission: { requestId: 'approval-request', options: [] },
    })]);
    expect(markup).toContain('aria-expanded="false"');
    expect(markup).toContain('data-testid="permission-request"');
  });

  it('a question splits the runs, and each run is running or done on its own', () => {
    const answered = call('ask', 'AskUserQuestion', { answeredQuestions: { questions: asked, answers: { 'Which fix?': 'Skip scripts' } } });
    const running = { status: 'in_progress', displayStatus: 'in_progress' } as Partial<ToolCallView>;
    const markup = draw([
      call('a1', 'mcp__studio__list_frames'), call('a2', 'mcp__studio__list_pages'),
      answered,
      call('b1', 'mcp__studio__list_frames'), call('b2', 'mcp__studio__list_pages', running),
    ]);
    expect([...markup.matchAll(/data-testid="tool-activity" data-running="(\w+)"/g)].map((m) => m[1])).toEqual(['false', 'true']);
  });

  it('a lone step is its own activity, so a second step never changes the row', () => {
    expect(draw([lookedOver])).toContain('data-testid="tool-activity"');
  });
});
