import { afterEach, expect, test } from 'bun:test';
import { takeComplaints } from '../testing/dom.js';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { RenameField } from './RenameField.js';

let root: Root | undefined;
let container: HTMLDivElement | undefined;

afterEach(async () => {
  await act(async () => root?.unmount());
  container?.remove();
  expect(takeComplaints()).toEqual([]);
});

for (const label of ['Page name', 'Section name']) {
  for (const draft of ['', '   ', '  Landing  ']) {
    test(`${label} commits only a nonempty trimmed name: ${JSON.stringify(draft)}`, async () => {
      const committed: string[] = [];
      let canceled = 0;
      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);
      await act(async () => root!.render(<RenameField label={label} name={draft} testId="rename" onCommit={(name) => committed.push(name)} onCancel={() => canceled++} />));
      const input = container.querySelector('input')!;
      await act(async () => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
      await act(async () => input.blur());
      expect(committed).toEqual(draft.trim() ? ['Landing'] : []);
      expect(canceled).toBe(draft.trim() ? 0 : 1);
    });
  }
}

for (const key of ['Escape', 'Tab']) {
  test(`canceling with ${key} never saves and cannot later commit`, async () => {
    let committed = 0;
    let canceled = 0;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => root!.render(<RenameField label="Page name" name="Draft" testId="rename" onCommit={() => committed++} onCancel={() => canceled++} />));
    const input = container.querySelector('input')!;
    await act(async () => {
      if (key === 'Tab') input.blur();
      else input.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
    });
    await act(async () => input.focus());
    await act(async () => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
    expect(committed).toBe(0);
    expect(canceled).toBe(1);
  });
}
