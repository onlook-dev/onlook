import { expect, it } from 'bun:test';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { takeComplaints } from '../../testing/dom.js';
import { CORNER_FOOTPRINT } from '../cornerPlacement.js';
import { useArtifactListing } from './listing.js';
import { SampleSidebar as ArtifactSidebar } from './SampleSidebar.js';

const RECORDS = Array.from({ length: 12 }, (_, index) => ({
  id: `aaaaaaaa-1111-4111-8111-${String(index).padStart(12, '0')}`,
  title: `Study ${String(index)}`,
  updatedAt: '2026-01-01T00:00:00Z',
  pagePath: 'pages/index.html',
  readOnly: false,
}));

it('scrolls the last Sample clear of the control floating in the panel corner', async () => {
  useArtifactListing.setState({ records: RECORDS, error: false });
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => { root.render(<ArtifactSidebar />); });
    const scroller = container.querySelector('.artifact-scroller');
    expect(scroller).not.toBeNull();
    expect(scroller?.getAttribute('style') ?? '').toContain(CORNER_FOOTPRINT);
    const titles = container.querySelectorAll('[data-testid="artifact-title-button"]');
    expect(titles).toHaveLength(RECORDS.length);
    expect(scroller?.contains(titles[titles.length - 1] ?? null)).toBe(true);
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
    useArtifactListing.setState({ records: null, error: false });
    expect(takeComplaints()).toEqual([]);
  }
});
