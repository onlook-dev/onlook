import { describe, expect, it, mock } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { addressOf, intoColumns, isTargeted, Showroom, type Gallery } from './Showroom.js';
import { coverOf } from './ShowroomHome.js';

// Reads its files through Vite, which the registry reaches by way of the Canvas.
mock.module('../../canvas/emote/AgentEmotes.jsx', () => ({ AgentEmotes: () => null }));
const { GALLERIES } = await import('./registry.js');

describe('targeted Showroom state', () => {
  it('falls back to the gallery for an unknown category anchor', () => {
    const mounted: string[] = [];
    const galleries: Gallery[] = [{ id: 'artifacts', title: 'Artifacts', categories: [{
      id: 'pending', title: 'Reading', stories: [{ id: 'pending-story', title: 'Reading', render: () => { mounted.push('pending'); return <div />; } }],
    }] }];
    renderToStaticMarkup(<Showroom galleries={galleries} initial="artifacts/unknown" />);
    expect(mounted).toEqual(['pending']);
  });

  it('does not mount another category that could overwrite a fixture store', () => {
    const mounted: string[] = [];
    const galleries: Gallery[] = [{
      id: 'artifacts', title: 'Artifacts', categories: ['pending', 'missing'].map((id) => ({
        id, title: id, stories: [{ id: `${id}-story`, title: id, render: () => { mounted.push(id); return <div>{id}</div>; } }],
      })),
    }];
    renderToStaticMarkup(<Showroom galleries={galleries} initial="artifacts/pending" />);
    expect(mounted).toEqual(['pending']);
  });

  it('can target one story without mounting a sibling store writer', () => {
    const mounted: string[] = [];
    const galleries: Gallery[] = [{ id: 'sidebar', title: 'Sidebar', categories: [{
      id: 'designs', title: 'Designs', stories: ['kinds', 'working'].map((id) => ({
        id, title: id, render: () => { mounted.push(id); return <div>{id}</div>; },
      })),
    }] }];
    renderToStaticMarkup(<Showroom galleries={galleries} initial="sidebar/designs/kinds" />);
    expect(mounted).toEqual(['kinds']);
  });

  it('preserves the two-segment story anchor from main while isolating sibling writers', () => {
    const mounted: string[] = [];
    const galleries: Gallery[] = [{ id: 'sidebar', title: 'Sidebar', categories: [{
      id: 'designs', title: 'Designs', stories: ['kinds', 'working'].map((id) => ({
        id, title: id, render: () => { mounted.push(id); return <div>{id}</div>; },
      })),
    }] }];
    renderToStaticMarkup(<Showroom galleries={galleries} initial="sidebar/kinds" />);
    expect(mounted).toEqual(['kinds']);
  });
});

describe('a story that draws only on its own', () => {
  const galleries: Gallery[] = [{ id: 'sidebar', title: 'Sidebar', categories: [{
    id: 'status', title: 'Status', stories: ['open', 'closed'].map((id) => ({ id, title: id, isAlone: true, render: () => <div>{`drawn ${id}`}</div> })),
  }] }];

  it('is named but not drawn beside its neighbours, and is no sample there', () => {
    const markup = renderToStaticMarkup(<Showroom galleries={galleries} initial="sidebar" />);
    expect(markup).not.toContain('drawn');
    expect(markup).not.toContain('data-showroom-sample');
    expect(markup).toContain('data-showroom-alone="open"');
  });

  it('is drawn at its own address', () => {
    const markup = renderToStaticMarkup(<Showroom galleries={galleries} initial="sidebar/status/open" />);
    expect(markup).toContain('data-showroom-sample="open"');
    expect(markup).toContain('drawn open');
    expect(markup).not.toContain('drawn closed');
  });

  it('is drawn at rest beside its neighbours when it only opens on its own, and is no sample there', () => {
    const opening: Gallery[] = [{ id: 'usage', title: 'Usage', categories: [{
      id: 'panel', title: 'Panel', stories: [{ id: 'calm', title: 'Calm', isOpenedAlone: true, render: (context) => <div>{context?.isIsolated ? 'panel open' : 'ring at rest'}</div> }],
    }] }];
    const beside = renderToStaticMarkup(<Showroom galleries={opening} initial="usage" />);
    expect(beside).toContain('ring at rest');
    expect(beside).toContain('data-showroom-alone="calm"');
    expect(beside).not.toContain('data-showroom-sample');
    const own = renderToStaticMarkup(<Showroom galleries={opening} initial="usage/panel/calm" />);
    expect(own).toContain('panel open');
    expect(own).toContain('data-showroom-sample="calm"');
  });
});

describe('the Showroom home', () => {
  it('opens when no gallery is named, with one cover to a gallery and no rail', () => {
    const mounted: string[] = [];
    const galleries: Gallery[] = ['git', 'chat'].map((id) => ({ id, title: id, cover: `${id}-second`, categories: [{
      id: `${id}-states`, title: id, stories: ['first', 'second'].map((story) => ({ id: `${id}-${story}`, title: story, render: () => { mounted.push(`${id}-${story}`); return <div />; } })),
    }] }));
    const markup = renderToStaticMarkup(<Showroom galleries={galleries} />);
    expect(mounted).toEqual(['git-second', 'chat-second']);
    expect(markup).toContain('data-testid="showroom-tile-git"');
    expect(markup).not.toContain('aria-label="Showroom"');
  });

  it('every cover names a story in its own gallery', () => {
    const strays = GALLERIES.filter((gallery) => gallery.cover !== undefined && coverOf(gallery)?.id !== gallery.cover).map((gallery) => `${gallery.id}: ${gallery.cover}`);
    expect(strays).toEqual([]);
  });
});

describe('the address of a place in the Showroom', () => {
  const galleries: Gallery[] = [{ id: 'sidebar', title: 'Sidebar', categories: [{
    id: 'designs', title: 'Designs', stories: ['kinds', 'working'].map((id) => ({ id, title: id, render: () => <div>{id}</div> })),
  }] }];

  it('names the gallery, then what the page is narrowed to, then only the choices that differ from a plain open', () => {
    const at = { gallery: 'sidebar', category: undefined, story: undefined, isRailOpen: true } as const;
    expect(addressOf({ ...at, gallery: undefined })).toBe('');
    expect(addressOf(at)).toBe('sidebar');
    expect(addressOf({ ...at, category: 'designs', story: 'kinds' })).toBe('sidebar/designs/kinds');
    expect(addressOf({ ...at, category: 'designs', isRailOpen: false })).toBe('sidebar/designs?rail=closed');
  });

  it('opens where an address written by addressOf points', () => {
    const address = addressOf({ gallery: 'sidebar', category: 'designs', story: 'kinds', isRailOpen: false });
    const markup = renderToStaticMarkup(<Showroom galleries={galleries} initial={address} isCanvas />);
    expect(markup).toContain('data-testid="showroom-canvas"');
    expect(markup).toContain('data-testid="kinds"');
    expect(markup).not.toContain('data-testid="working"');
    expect(markup).not.toContain('data-testid="showroom-nav-home"');
  });

  it('lists the index by name when the page opens narrowed, and in pictures when it opens whole', () => {
    const pictures = (initial: string): number => renderToStaticMarkup(<Showroom galleries={galleries} initial={initial} isCanvas />).split('data-showroom-picture=').length - 1;
    expect(pictures('sidebar/designs/kinds')).toBe(0);
    expect(pictures('sidebar')).toBe(2);
  });

  it('targets the story it names whether the index is open or closed', () => {
    for (const isRailOpen of [true, false]) {
      const hash = `#showroom:${addressOf({ gallery: 'sidebar', category: 'designs', story: 'kinds', isRailOpen })}`;
      expect(isTargeted('kinds', hash)).toBe(true);
      expect(isTargeted('working', hash)).toBe(false);
    }
  });
});

describe('the canvas columns', () => {
  const sized = (sizes: readonly number[]): { id: number; stories: number[] }[] => sizes.map((size, id) => ({ id, stories: Array.from({ length: size }, (_, story) => story) }));
  const idsOf = (columns: { id: number }[][]): number[][] => columns.map((column) => column.map((category) => category.id));

  it('keeps reading order and gives each column about the same number of stories', () => {
    expect(idsOf(intoColumns(sized([4, 4, 4, 4, 4, 4]), 3))).toEqual([[0, 1], [2, 3], [4, 5]]);
    expect(idsOf(intoColumns(sized([10, 1, 1, 1, 1, 1, 1]), 2))).toEqual([[0], [1, 2, 3, 4, 5, 6]]);
  });

  it('never makes more columns than asked for, and leaves none empty', () => {
    expect(idsOf(intoColumns(sized([1, 1, 30]), 3))).toEqual([[0, 1], [2]]);
  });
});
