import { describe, expect, test } from 'bun:test';
import { answerCounts, answerParts, type Question } from '@studio/events';
import {
  draftOf,
  goTo,
  next,
  openSheet,
  pick,
  sheetAnswers,
  sheetHeader,
  sheetKey,
  sheetMethod,
  sheetSteps,
  writeNote,
} from './questionSheet.js';

const FONT: Question = {
  question: 'Which font style should the headline use?',
  header: 'Font',
  options: [
    { label: 'Warm serif', description: 'Classic and warm' },
    { label: 'Rounded sans', description: 'Soft and friendly' },
  ],
};
const PARTS: Question = {
  question: 'Which sections should change with it?',
  header: 'Sections',
  multiSelect: true,
  options: [
    { label: 'Headline & tagline', description: '' },
    { label: 'Menu list', description: '' },
    { label: 'Order button', description: '' },
  ],
};
const COLOUR: Question = { question: 'Warm the colours?', header: 'Colour', options: [{ label: 'Yes', description: '' }, { label: 'No', description: '' }] };

describe('the header', () => {
  test('one question has none, and two or more show a count', () => {
    expect(sheetHeader(1)).toBe('none');
    expect(sheetHeader(2)).toBe('count');
    expect(sheetHeader(4)).toBe('count');
  });
});

describe('the agent’s first option, already picked (ONL-3615)', () => {
  test('every question opens on it, so the key is lit and Send waits on no click', () => {
    const questions = [FONT, PARTS, COLOUR];
    const open = openSheet('r1', questions);
    expect(sheetKey(open, questions).isLit).toBe(true);
    expect(sheetAnswers(questions, open)).toEqual({
      [FONT.question]: 'Warm serif',
      [PARTS.question]: 'Headline & tagline',
      [COLOUR.question]: 'Yes',
    });
  });

  test('a question with no option to pick opens unanswered', () => {
    const parked: Question = { question: 'Nothing to pick here', header: '', options: [] };
    const questions = [parked, FONT];
    const open = openSheet('r1', questions);
    expect(draftOf(open, parked).picks).toEqual([]);
    expect(sheetKey(open, questions).isLit).toBe(false);
    expect(next(open, questions).at).toBe(0);
  });

  test('words of their own answer over it, and emptying the box hands it back', () => {
    const questions = [FONT];
    const typed = writeNote(openSheet('r1', questions), questions, 'Something hand-drawn');
    expect(sheetAnswers(questions, typed)).toEqual({ [FONT.question]: 'Something hand-drawn' });
    expect(sheetAnswers(questions, writeNote(typed, questions, ''))).toEqual({ [FONT.question]: 'Warm serif' });
  });

  test('a note the person picked for themselves rides after their pick', () => {
    const questions = [FONT];
    const chosen = writeNote(pick(openSheet('r1', questions), questions, 'Rounded sans'), questions, 'bolder');
    expect(sheetAnswers(questions, chosen)).toEqual({ [FONT.question]: 'Rounded sans, bolder' });
  });

  test('a number key lets go of a multi-select default, as a tap on it does', () => {
    const questions = [PARTS];
    const cleared = pick(openSheet('r1', questions), questions, 'Headline & tagline', 'number-key');
    expect(draftOf(cleared, PARTS).picks).toEqual([]);
    expect(sheetMethod(cleared, questions).input).toBe('number-key');
  });

  test('a question the card has not shown cannot be jumped to, so its default is never sent unseen', () => {
    const questions = [FONT, PARTS, COLOUR];
    const open = openSheet('r1', questions);
    expect(sheetSteps(open, questions).map((step) => step.isOpen)).toEqual([false, false, false]);
    expect(goTo(open, questions, 2).at).toBe(0);
    const seenSecond = next(open, questions);
    expect(sheetSteps(seenSecond, questions).map((step) => step.isOpen)).toEqual([true, false, false]);
    expect(goTo(seenSecond, questions, 2).at).toBe(1);
  });
});

describe('the key', () => {
  test('says Next before the last question and Send on it', () => {
    const questions = [FONT, PARTS];
    const first = pick(openSheet('r1', questions), questions, 'Warm serif');
    expect(sheetKey(first, questions).action).toBe('next');
    const second = next(first, questions);
    expect(second.at).toBe(1);
    expect(sheetKey(second, questions).action).toBe('send');
  });

  test('goes unlit when the current question is left with no pick and no words of its own', () => {
    const questions = [PARTS];
    const cleared = pick(openSheet('r1', questions), questions, 'Headline & tagline');
    expect(draftOf(cleared, PARTS).picks).toEqual([]);
    expect(sheetKey(cleared, questions).isLit).toBe(false);
    expect(sheetKey(writeNote(cleared, questions, 'Only the hero'), questions).isLit).toBe(true);
    expect(sheetKey(writeNote(cleared, questions, '   '), questions).isLit).toBe(false);
  });

  test('cannot step past a question whose pick the person cleared', () => {
    const questions = [PARTS, FONT];
    const cleared = pick(openSheet('r1', questions), questions, 'Headline & tagline');
    expect(next(cleared, questions).at).toBe(0);
  });
});

describe('picking', () => {
  test('a single-select pick replaces the last one and does not send', () => {
    const questions = [FONT];
    const state = pick(pick(openSheet('r1', questions), questions, 'Warm serif'), questions, 'Rounded sans');
    expect(sheetAnswers(questions, state)).toEqual({ [FONT.question]: 'Rounded sans' });
    expect(sheetKey(state, questions).action).toBe('send');
  });

  test('a multi-select pick toggles from what the card shows, and the answer lists picks in option order', () => {
    const questions = [PARTS];
    let state = openSheet('r1', questions);
    for (const label of ['Order button', 'Menu list', 'Menu list']) state = pick(state, questions, label);
    expect(sheetAnswers(questions, state)).toEqual({ [PARTS.question]: 'Headline & tagline, Order button' });
  });

  test('a pick lands on the question on screen, not the first one', () => {
    const questions = [FONT, PARTS];
    const state = pick(next(pick(openSheet('r1', questions), questions, 'Warm serif'), questions), questions, 'Menu list');
    expect(sheetAnswers(questions, state)).toEqual({ [FONT.question]: 'Warm serif', [PARTS.question]: 'Headline & tagline, Menu list' });
  });

  test('a label that is not an option of the question on screen changes nothing', () => {
    const questions = [FONT];
    const open = openSheet('r1', questions);
    expect(pick(open, questions, 'Menu list')).toEqual(open);
  });
});

describe('the field', () => {
  test('a note rides after the picks, and words alone are the answer', () => {
    const questions = [FONT, PARTS];
    let state = writeNote(pick(openSheet('r1', questions), questions, 'Warm serif'), questions, ' bolder ');
    state = writeNote(next(state, questions), questions, 'Only the hero');
    expect(sheetAnswers(questions, state)).toEqual({ [FONT.question]: 'Warm serif, bolder', [PARTS.question]: 'Only the hero' });
  });

  test('typed words make the answer typed; picks alone keep how they were picked', () => {
    const questions = [FONT];
    const tapped = pick(openSheet('r1', questions), questions, 'Warm serif', 'number-key');
    expect(sheetMethod(tapped, questions).input).toBe('number-key');
    expect(sheetMethod(writeNote(tapped, questions, 'bolder'), questions).input).toBe('typed');
  });
});

describe('what the send says about itself (ONL-3615)', () => {
  const questions = [FONT, PARTS, COLOUR];

  test('a sheet sent as it opened was answered by neither tap nor typing, and kept every default', () => {
    expect(sheetMethod(openSheet('r1', questions), questions)).toEqual({ input: 'default', wentBack: false, keptDefaults: 3 });
  });

  test('a question the person answered is no longer a kept default, whether they picked or typed', () => {
    const picked = pick(openSheet('r1', questions), questions, 'Rounded sans');
    expect(sheetMethod(picked, questions)).toEqual({ input: 'tap', wentBack: false, keptDefaults: 2 });
    const typed = writeNote(openSheet('r1', questions), questions, 'Something hand-drawn');
    expect(sheetMethod(typed, questions)).toEqual({ input: 'typed', wentBack: false, keptDefaults: 2 });
  });

  test('a question with no option to pick keeps no default', () => {
    const parked: Question = { question: 'Nothing to pick here', header: '', options: [] };
    expect(sheetMethod(openSheet('r1', [parked, FONT]), [parked, FONT]).keptDefaults).toBe(1);
  });
});

describe('splitting a sent answer for the bubble', () => {
  test('picks come back in option order and the rest is the note', () => {
    expect(answerParts(PARTS, 'Headline & tagline, Order button, Keep it readable')).toEqual({ picks: ['Headline & tagline', 'Order button'], note: 'Keep it readable' });
  });

  test('an answer in their own words is all note', () => {
    expect(answerParts(FONT, 'Something hand-drawn')).toEqual({ picks: [], note: 'Something hand-drawn' });
  });

  test('a label that is only the start of a longer word is not a pick', () => {
    const question: Question = { question: 'q', header: '', options: [{ label: 'Warm', description: '' }] };
    expect(answerParts(question, 'Warmer please')).toEqual({ picks: [], note: 'Warmer please' });
  });

  test('round-trips what the sheet sends', () => {
    const questions = [PARTS];
    const opened = pick(openSheet('r1', questions), questions, 'Headline & tagline');
    const state = writeNote(pick(pick(opened, questions, 'Menu list'), questions, 'Order button'), questions, 'Keep it readable');
    expect(answerParts(PARTS, sheetAnswers(questions, state)[PARTS.question]!)).toEqual({ picks: ['Menu list', 'Order button'], note: 'Keep it readable' });
  });
});

describe('what the answers count', () => {
  test('counts questions that took the first option, and picks that carried a note', () => {
    expect(answerCounts([FONT, PARTS, COLOUR], {
      [FONT.question]: 'Warm serif, bolder',
      [PARTS.question]: 'Menu list',
      [COLOUR.question]: 'Yes',
    })).toEqual({ firstOptionPicks: 2, notes: 1 });
  });
});

describe('picking', () => {
  test('picking the same single-choice option again leaves it picked, once', () => {
    const questions = [FONT];
    const twice = pick(pick(openSheet('r1', questions), questions, 'Warm serif'), questions, 'Warm serif');
    expect(draftOf(twice, FONT).picks).toEqual(['Warm serif']);
    expect(sheetAnswers(questions, twice)).toEqual({ [FONT.question]: 'Warm serif' });
  });
});

describe('going back', () => {
  const questions = [FONT, PARTS, COLOUR];
  const atSecond = next(pick(openSheet('r1', questions), questions, 'Warm serif'), questions);

  test('keeps the answers given, and sends the one that changed', () => {
    const answeredSecond = pick(atSecond, questions, 'Menu list');
    const back = goTo(answeredSecond, questions, 0);
    expect(back.at).toBe(0);
    expect(sheetKey(back, questions)).toEqual({ action: 'next', isLit: true });
    const changed = pick(back, questions, 'Rounded sans');
    const atLast = pick(next(next(changed, questions), questions), questions, 'Yes');
    expect(sheetAnswers(questions, atLast)).toEqual({ [FONT.question]: 'Rounded sans', [PARTS.question]: 'Headline & tagline, Menu list', [COLOUR.question]: 'Yes' });
    expect(atLast.wentBack).toBe(true);
  });

  test('a question past one left with no answer cannot be reached, so Send never waits on a question left behind', () => {
    const atLast = next(atSecond, questions);
    const back = goTo(atLast, questions, 1);
    const cleared = pick(back, questions, 'Headline & tagline');
    expect(sheetSteps(cleared, questions)[2]?.isOpen).toBe(false);
    expect(goTo(cleared, questions, 2).at).toBe(1);
  });

  test('an earlier question shows what was answered, cut on a word when long', () => {
    const long = 'word '.repeat(60).trim();
    const noted = next(writeNote(openSheet('r1', questions), questions, long), questions);
    const hint = sheetSteps(noted, questions)[0]?.hint ?? '';
    expect(hint.length).toBeLessThanOrEqual(121);
    expect(hint.endsWith('word…')).toBe(true);
    expect(sheetSteps(atSecond, questions)[0]?.hint).toBe('Warm serif');
  });
});
