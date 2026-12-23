import { expect, test } from 'bun:test';
import { questionAnsweredProperties } from './question-telemetry.js';

test('question telemetry contains only shape, counts, method, wait bucket and Harness', () => {
  const properties = questionAnsweredProperties([{ question: 'Private question', header: 'Private header', multiSelect: true, options: [{ label: 'Private answer', description: 'Private description' }] }], { 'Private question': 'Private answer, Private note' }, { input: 'typed', wentBack: true, keptDefaults: 0 }, 1000, 'appserver', 31_000);
  expect(properties).toEqual({ first_option_picks: 1, kept_defaults: 0, notes: 1, option_count: 1, question_count: 1, multi_select: true, used_other: true, input: 'typed', went_back: true, time_to_answer_bucket: '30-120s', harness: 'codex' });
  expect(JSON.stringify(properties)).not.toContain('Private');
});

test('a sheet sent as it opened says so, and says how many answers the person left alone', () => {
  const questions = [
    { question: 'Which font?', header: 'Font', options: [{ label: 'Warm serif', description: '' }, { label: 'Rounded sans', description: '' }] },
    { question: 'Warm the colours?', header: 'Colour', options: [{ label: 'Yes', description: '' }, { label: 'No', description: '' }] },
  ];
  const properties = questionAnsweredProperties(questions, { 'Which font?': 'Warm serif', 'Warm the colours?': 'Yes' }, { input: 'default', wentBack: false, keptDefaults: 2 }, 0, 'claude', 1_000);
  expect(properties.input).toBe('default');
  expect(properties.first_option_picks).toBe(2);
  expect(properties.kept_defaults).toBe(2);
  expect(properties.used_other).toBe(false);
});

test('untrusted method metadata cannot carry text or an invented count into telemetry', () => {
  const properties = questionAnsweredProperties([], {}, { input: 'Private answer' as never, wentBack: 'yes' as never, keptDefaults: 'Private count' as never }, 0, 'claude', 0);
  expect(properties.input).toBe('tap');
  expect(properties.kept_defaults).toBe(0);
  expect(properties.went_back).toBe(false);
  expect(JSON.stringify(properties)).not.toContain('Private');
});

test('a send that names no method reads as a tap that kept nothing', () => {
  const properties = questionAnsweredProperties([], {}, undefined, 0, 'claude', 0);
  expect(properties.input).toBe('tap');
  expect(properties.kept_defaults).toBe(0);
});
