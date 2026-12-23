import '../testing/dom.js';
import { describe, expect, it } from 'bun:test';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { MenuRow } from './composerMenuRow.js';

async function press(isDisabled: boolean): Promise<number> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  let presses = 0;
  try {
    await act(async () => root.render(
      <MenuRow label="Updates Unavailable" isSelected={false} isDisabled={isDisabled} testId="row" onClick={() => { presses += 1; }} />,
    ));
    const row = container.querySelector<HTMLElement>('[data-testid="row"]')!;
    await act(async () => row.click());
    return presses;
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
}

/* `Item` hands a row that carries a `role` its own `onClick` without checking
   `isDisabled`, so a greyed row ran its command (ONL-3185). */
describe('a greyed menu row', () => {
  it('runs nothing when pressed', async () => {
    expect(await press(true)).toBe(0);
  });

  it('still runs its command when it is not greyed', async () => {
    expect(await press(false)).toBe(1);
  });

  it('tells assistive technology it is unavailable', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () => root.render(
        <MenuRow label="Updates Unavailable" isSelected={false} isDisabled testId="row" onClick={() => undefined} />,
      ));
      expect(container.querySelector('[data-testid="row"]')?.getAttribute('aria-disabled')).toBe('true');
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });
});
