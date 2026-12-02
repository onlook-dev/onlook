import { describe, expect, it } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ToolCallView } from '@studio/events';
import { ToolCalls } from './ToolCalls.js';
import type { ChatStrings } from './strings.js';
import { TOOL_LINE_IDS, type ToolLineStrings } from './tool-rows/lines.js';

const asked = [{ question: 'Which fix?', header: 'Fix', options: [{ label: 'Skip scripts', description: '' }] }];
const toolLines = Object.fromEntries(TOOL_LINE_IDS.map((id) => [id, { running: id, done: id }])) as ToolLineStrings;
const strings = {
  toolVerbs: new Proxy({}, { get: () => ({ running: 'x', done: 'x' }) }),
  toolRows: new Proxy({}, { get: () => 'x' }),
  toolLines,
  responseDuration: '{seconds}s',
  responseDurationLong: '{minutes}m {seconds}s',
  questionSheet: { next: 'Next', send: 'Send', dismiss: 'Dismiss', step: '{at} of {total}', ownWords: 'Own words', dismissedOne: 'Question dismissed', dismissedMany: 'Questions dismissed' },
} as unknown as ChatStrings;

function call(toolCallId: string, name: string, extra: Partial<ToolCallView> = {}): ToolCallView {
  return { toolCallId, name, kind: 'other', title: name, status: 'completed', displayStatus: 'completed', startedAt: 0, ...extra };
}

const lookedOver = call('after', 'mcp__studio__list_frames');

function draw(calls: ToolCallView[]): string {
  return renderToStaticMarkup(<ToolCalls calls={calls} strings={strings} chevronIcon={() => <span />} onRespond={() => {}} />);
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
