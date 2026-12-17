import { afterEach, expect, test } from 'bun:test';
import '../../testing/dom.js';
import { ContextMenu } from '@astryxdesign/core/ContextMenu';
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { CanvasMenuDismissal } from './CanvasMenuDismissal.jsx';

let root: Root | undefined;
let container: HTMLDivElement | undefined;

function Menu({ onOpenChange }: { onOpenChange: (open: boolean) => void }): React.JSX.Element {
  const [open, setOpen] = useState(false);
  return (
    <ContextMenu onOpenChange={(next) => { setOpen(next); onOpenChange(next); }}
      menuContent={<>{open && <CanvasMenuDismissal />}<button type="button" role="menuitem">Menu item</button></>}>
      <div data-trigger>Canvas</div>
    </ContextMenu>
  );
}

async function openMenu(): Promise<{ host: HTMLDivElement; outside: HTMLElement; changes: boolean[] }> {
  const changes: boolean[] = [];
  const host = document.createElement('div');
  container = host;
  document.body.append(host);
  const mounted = createRoot(host);
  root = mounted;
  await act(async () => {
    mounted.render(<><Menu onOpenChange={(open) => changes.push(open)} /><div data-outside>Frame</div></>);
  });
  await act(async () => {
    host.querySelector('[data-trigger]')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, button: 2 }));
  });
  expect(changes).toEqual([true]);
  return { host, outside: host.querySelector<HTMLElement>('[data-outside]')!, changes };
}

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  container?.remove();
  container = undefined;
});

function press(target: Element, init?: PointerEventInit): void {
  target.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, isPrimary: true, ...init }));
}

test.each([true, false])('a held canvas touch closes the menu without sending a mousedown to the Frame (primary: %s)', async (isPrimary) => {
  const { outside, changes } = await openMenu();
  const mouseDowns: Event[] = [];
  outside.addEventListener('mousedown', (event) => mouseDowns.push(event));
  await act(async () => {
    press(outside, { pointerType: 'touch', isPrimary });
    await Bun.sleep(10);
  });
  expect(mouseDowns).toHaveLength(0);
  expect(changes).toEqual([true, false]);
});

test('a mouse press closes the menu even when the Frame stops mousedown', async () => {
  const { outside, changes } = await openMenu();
  outside.addEventListener('mousedown', (event) => event.stopImmediatePropagation());
  await act(async () => {
    press(outside, { pointerType: 'mouse' });
    outside.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, view: window }));
  });
  expect(changes).toEqual([true, false]);
});

test('pressing inside the menu or with a secondary mouse button does not dismiss it', async () => {
  const { host, outside, changes } = await openMenu();
  await act(async () => {
    press(host.querySelector('[role="menuitem"]')!, { pointerType: 'touch' });
    press(outside, { pointerType: 'mouse', button: 2 });
  });
  expect(changes).toEqual([true]);
});

test('unmounting an open menu leaves no dismissal listener behind', async () => {
  const { changes } = await openMenu();
  await act(async () => root?.render(null));
  await act(async () => press(document.body, { pointerType: 'touch' }));
  expect(changes).toEqual([true]);
});
