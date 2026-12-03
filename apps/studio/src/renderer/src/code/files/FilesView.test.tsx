import { expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { FilesView } from './FilesView.js';

const noop = (): void => {};
const files = Array.from({ length: 5000 }, (_, index) => `File${String(index).padStart(4, '0')}.tsx`);

test('bounds a 5,000-file tree to a viewport and overscan rather than mounting every row', () => {
  const markup = renderToStaticMarkup(<FilesView files={files} scope="all" onScope={noop}
    query="" onQuery={noop} names={[]} contents={[]} isSearching={false} openPath={null} onOpen={noop} />);
  const mounted = [...markup.matchAll(/data-testid="code-files-file"/g)].length;
  expect(mounted).toBeGreaterThan(0);
  expect(mounted).toBeLessThan(40);
  expect(markup).toContain('data-path="File0000.tsx"');
  expect(markup).toContain('aria-setsize="5000"');
  expect(markup).toContain('aria-posinset="1"');
  expect(markup).not.toContain('data-path="File4999.tsx"');
});

test('renders the matching query and names together without mounting the tree', () => {
  const markup = renderToStaticMarkup(<FilesView files={files} scope="all" onScope={noop}
    query="4999" onQuery={noop} names={['File4999.tsx']} contents={[]} isSearching={false} openPath={null} onOpen={noop} />);
  expect(markup).toContain('data-testid="code-files-name"');
  expect(markup).toContain('data-path="File4999.tsx"');
  expect(markup).not.toContain('data-testid="code-files-tree"');
});
