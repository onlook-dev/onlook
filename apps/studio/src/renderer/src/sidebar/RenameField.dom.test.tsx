import { afterEach, expect, test } from 'bun:test';
import { takeComplaints } from '../testing/dom.js';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { RenameField, type RenameFieldProps } from './RenameField.js';

let root: Root | undefined;
let container: HTMLDivElement | undefined;

afterEach(async () => {
  await act(async () => root?.unmount());
  container?.remove();
  expect(takeComplaints()).toEqual([]);
});

async function field(props: Pick<RenameFieldProps, 'label' | 'name' | 'emptyName'> & { committed: string[]; canceled: () => void }): Promise<HTMLInputElement> {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => root!.render(
    <RenameField
      label={props.label}
      name={props.name}
      emptyName={props.emptyName}
      testId="rename"
      onCommit={(name) => props.committed.push(name)}
      onCancel={props.canceled}
    />,
  ));
  return container.querySelector('input')!;
}

for (const label of ['Page name', 'Section name']) {
  for (const draft of ['', '   ', '  Landing  ']) {
    test(`${label} keeps its name when the field is emptied: ${JSON.stringify(draft)}`, async () => {
      const committed: string[] = [];
      let canceled = 0;
      const input = await field({ label, name: draft, emptyName: 'cancels', committed, canceled: () => canceled++ });
      await act(async () => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
      await act(async () => input.blur());
      expect(committed).toEqual(draft.trim() ? ['Landing'] : []);
      expect(canceled).toBe(draft.trim() ? 0 : 1);
    });
  }
}

for (const draft of ['', '   ']) {
  test(`a Design commits its emptied name, for its row to resolve: ${JSON.stringify(draft)}`, async () => {
    const committed: string[] = [];
    let canceled = 0;
    const input = await field({ label: 'Design name', name: draft, emptyName: 'commits', committed, canceled: () => canceled++ });
    await act(async () => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
    await act(async () => input.blur());
    expect(committed).toEqual(['']);
    expect(canceled).toBe(0);
  });
}

for (const emptyName of ['cancels', 'commits'] as const) {
  for (const key of ['Escape', 'Tab']) {
    test(`canceling an emptied ${emptyName} field with ${key} never saves and cannot later commit`, async () => {
      const committed: string[] = [];
      let canceled = 0;
      const input = await field({ label: 'Page name', name: '', emptyName, committed, canceled: () => canceled++ });
      await act(async () => {
        if (key === 'Tab') input.blur();
        else input.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
      });
      await act(async () => input.focus());
      await act(async () => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
      expect(committed).toEqual([]);
      expect(canceled).toBe(1);
    });
  }
}

test('a name typed over a Page name commits once and cannot commit again', async () => {
  const committed: string[] = [];
  let canceled = 0;
  const input = await field({ label: 'Page name', name: 'Home', emptyName: 'cancels', committed, canceled: () => canceled++ });
  await act(async () => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
  await act(async () => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
  await act(async () => input.blur());
  expect(committed).toEqual(['Home']);
  expect(canceled).toBe(0);
});
