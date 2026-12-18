import { expect, test } from 'bun:test';
import { elementFound, elementProbeScript } from './element-point.js';

function runIn(page: { querySelector: (selector: string) => unknown }, selector: string): string {
  return JSON.stringify(new Function('document', `return ${elementProbeScript(selector)}`)(page));
}

const heading = { id: 'hero', className: 'title  big', tagName: 'H1', textContent: '  Your computer\n has gone to sleep ' };

test('names the element a selector finds, so the agent sees what Onlook outlined', () => {
  const value = runIn({ querySelector: (selector) => (selector === 'h1' ? heading : null) }, 'h1');
  expect(elementFound({ ok: true, value })).toEqual({ found: true, label: '<h1#hero.title.big> "Your computer has gone to sleep"' });
});

test('a selector that matches nothing, or is not CSS, is refused in words', () => {
  expect(elementFound({ ok: true, value: runIn({ querySelector: () => null }, '.nope') })).toEqual({ found: false, errorReason: 'not_found', reason: 'No element in the Frame matches that selector.' });
  const invalid = runIn({ querySelector: () => { throw new SyntaxError('bad'); } }, '[[');
  expect(elementFound({ ok: true, value: invalid })).toEqual({ found: false, errorReason: 'invalid_input', reason: 'That selector is not valid CSS.' });
});

test('a selector carrying quotes reaches the page as one string', () => {
  let asked = '';
  runIn({ querySelector: (selector) => { asked = selector; return null; } }, `a[title="it's"]`);
  expect(asked).toBe(`a[title="it's"]`);
});
