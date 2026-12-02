import '../../testing/dom.js';
import { expect, it } from 'bun:test';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { t } from '@studio/i18n';
import { FilesView } from './FilesView.js';

const noop = (): void => {};
const files = Array.from({ length: 200 }, (_, index) => `File${String(index).padStart(4, '0')}.tsx`);

const view = (props: Partial<React.ComponentProps<typeof FilesView>>): React.JSX.Element => (
  <FilesView files={files} scope="all" onScope={noop} query="" onQuery={noop} names={[]} contents={[]}
    isSearching={false} openPath={null} onOpen={noop} {...props} />
);

it('never shows "No matches" on the way to results a search did find', async () => {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  let sawEmpty = false;
  // The records, not the live DOM: a re-query only catches the flash if the callback lands between the two commits.
  const watcher = new MutationObserver((records) => {
    for (const record of records) {
      for (const added of record.addedNodes) {
        if (!(added instanceof HTMLElement)) continue;
        if (added.matches('[data-testid="code-files-empty"]') || added.querySelector('[data-testid="code-files-empty"]') !== null) sawEmpty = true;
      }
    }
  });
  try {
    await act(async () => root.render(view({})));
    watcher.observe(container, { childList: true, subtree: true, characterData: true });
    // The parent reports a search before it has anything to show, then delivers the match in one go.
    await act(async () => root.render(view({ query: 'File0007', isSearching: true })));
    expect(container.textContent).toContain(t('code.files.searching'));
    await act(async () => root.render(view({ query: 'File0007', names: ['File0007.tsx'], isSearching: false })));
    expect(container.querySelector('[data-testid="code-files-name"]')?.getAttribute('data-path')).toBe('File0007.tsx');
    expect(container.querySelector('[data-testid="code-files-empty"]')).toBeNull();
    expect(sawEmpty).toBe(false);
  } finally {
    watcher.disconnect();
    await act(async () => root.unmount());
    container.remove();
  }
});

it('draws no line about the search beside the tree, which it would displace', async () => {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    // A search reported with nothing typed yet: the tree is what the panel is showing, and it owns the scroller.
    await act(async () => root.render(view({ query: '', isSearching: true })));
    expect(container.querySelector('[data-testid="code-files-tree"]')).not.toBeNull();
    expect(container.textContent).not.toContain(t('code.files.searching'));
    expect(container.querySelector('[data-testid="code-files-empty"]')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

it('shows "No matches" once a search that found nothing has settled', async () => {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(view({ query: 'nothing-here', isSearching: true })));
    expect(container.querySelector('[data-testid="code-files-empty"]')).toBeNull();
    await act(async () => root.render(view({ query: 'nothing-here', isSearching: false })));
    expect(container.querySelector('[data-testid="code-files-empty"]')?.textContent).toBe(t('code.files.noMatches'));
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});
