import { answerCounts, type AnswerMethod, type Question, type QuestionAnswerInput, type QuestionAnswers } from '@studio/events';
import { harnessStoredAs } from './harness.js';
import type { SessionHarness } from './sessions.js';

const METHODS: readonly QuestionAnswerInput[] = ['typed', 'number-key', 'default'];

/** The renderer's counts are untrusted here: anything but a whole number within the sheet is dropped. */
function count(value: unknown, limit: number): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= limit ? value : 0;
}

export function questionAnsweredProperties(questions: readonly Question[], answers: QuestionAnswers, method: AnswerMethod | undefined, requestedAt: number, harness: SessionHarness, now = Date.now()) {
  const input: QuestionAnswerInput = METHODS.find((known) => known === method?.input) ?? 'tap';
  const waited = Math.max(0, now - requestedAt);
  const counts = answerCounts(questions, answers);
  return {
    first_option_picks: counts.firstOptionPicks,
    kept_defaults: count(method?.keptDefaults, questions.length),
    notes: counts.notes,
    option_count: questions.reduce((count, question) => count + question.options.length, 0),
    question_count: questions.length,
    multi_select: questions.some((question) => question.multiSelect === true),
    used_other: input === 'typed',
    input,
    went_back: method?.wentBack === true,
    time_to_answer_bucket: waited < 10_000 ? 'under-10s' as const : waited < 30_000 ? '10-30s' as const : waited < 120_000 ? '30-120s' as const : 'over-120s' as const,
    harness: harnessStoredAs(harness).telemetry,
  };
}
