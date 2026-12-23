import { afterEach, expect, test } from 'bun:test';
import { takeComplaints } from '../testing/dom.js';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { ChromeSlots } from '@studio/events';
import { TopBarView } from './TopBar.js';

let root: Root | undefined;
let container: HTMLDivElement | undefined;

afterEach(async () => {
  await act(async () => root?.unmount());
  container?.remove();
  expect(takeComplaints()).toEqual([]);
});

const noop = (): void => {};
const EDITOR: ChromeSlots = { showFolder: true, rails: { left: false, right: false } };

async function draw(isFullScreen: boolean): Promise<void> {
  if (container === undefined) {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  }
  await act(async () => root!.render(
    <TopBarView
      update={null}
      appMenu={<button type="button" data-testid="app-menu-button">Onlook menu</button>}
      tabs={[]}
      activeTabId="home"
      canCreate={false}
      isHome={false}
      slots={EDITOR}
      windowControls="trailing"
      isFullScreen={isFullScreen}
      onSelectTab={noop}
      onCloseTab={noop}
      onNewTab={noop}
      onRenameTab={noop}
      onReloadTab={noop}
      onFolder={noop}
      onToggleRail={noop}
      onGitAction={noop}
      onGitPick={noop}
    />,
  ));
}

/** In pixels: a zero is written bare, not as `0px`. */
function reserve(): number {
  return parseFloat((container!.querySelector('[data-testid="topbar-window-end"]') as HTMLElement).style.paddingInlineEnd);
}

test('leaving full screen gives the Windows band its caption-button room back (ONL-3184)', async () => {
  await draw(true);
  expect(reserve()).toBe(0);
  await draw(false);
  expect(reserve()).toBe(138);
  await draw(true);
  expect(reserve()).toBe(0);
});
