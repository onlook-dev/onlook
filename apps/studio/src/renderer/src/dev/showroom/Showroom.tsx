import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useUnlockPageScroll } from '../useUnlockPageScroll.js';
import { Divider } from '@astryxdesign/core/Divider';
import { HStack, VStack } from '@astryxdesign/core/Layout';
import { Text } from '@astryxdesign/core/Text';
import { useSettingsStore } from '../../settings/store.js';
import { ShowroomCanvas, type ShowroomCanvasHandle } from './ShowroomCanvas.js';
import { ShowroomHome } from './ShowroomHome.js';
import { keepPictures, STAGE_WIDTH, WIDE_STAGE_WIDTH } from './ShowroomThumb.js';
import { RAIL_CLOSED_WIDTH, RAIL_WIDTH, ShowroomRail } from './ShowroomRail.js';

export interface Story {
  /** Also the frame's `data-testid`. */
  id: string;
  title: string;
  note?: string;
  /** Title above, not beside: a frame wider than the capture window minus the title column cannot be captured whole (ONL-2499). */
  wide?: boolean;
  /** Drawn only when opened on its own, because it writes a store its neighbours read. */
  isAlone?: boolean;
  /** Drawn at rest in its gallery, and in the state it is named for only when opened on its own. */
  isOpenedAlone?: boolean;
  render: (context?: { isIsolated: boolean }) => React.ReactNode;
}

export interface Category {
  id: string;
  title: string;
  stories: Story[];
}

export interface Gallery {
  id: string;
  title: string;
  subtitle?: string;
  /** The story that stands for the gallery on the showroom's home; its first when unset. */
  cover?: string;
  categories: Category[];
  frame?: (children: React.ReactNode) => React.ReactNode;
}

export interface ShowroomProps {
  galleries: readonly Gallery[];
  /** `<gallery>`, `<gallery>/<category>`, or `<gallery>/<story>` from the hash, then `?rail=closed`. Without a gallery the showroom opens on its home. */
  initial?: string;
  /** A canvas to pan and zoom, for a reader. Without it the samples sit in the document, where a capture measures them. */
  isCanvas?: boolean;
  /** Shows the code panel's samples whether or not this person has the panel turned on. */
  hasCode?: boolean;
}

export const noop = (): void => undefined;

export function isTargeted(id: string, hash: string = window.location.hash): boolean {
  return hash.replace(/\?.*$/, '').split(/[/:]/).pop() === id;
}

/** A still cannot point or press: this puts one control under the pointer, or in keyboard focus, as the gallery renders. */
export function Focused({ selector, hover = false, children }: { selector?: string; hover?: boolean; children: React.ReactNode }): React.JSX.Element {
  const root = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!selector || !root.current) return;
    const activate = (): boolean => {
      const control = root.current?.querySelector<HTMLElement>(selector) ?? document.querySelector<HTMLElement>(selector);
      if (!control) return false;
      if (hover) {
        control.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
        control.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
      } else {
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
        control.focus();
      }
      return true;
    };
    if (activate()) return;
    const observer = new MutationObserver(() => { if (activate()) observer.disconnect(); });
    observer.observe(document.body, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, [selector, hover]);
  return <div ref={root}>{children}</div>;
}

/** What follows `#showroom:` for a place in the showroom, so a reload opens on it. */
export function addressOf(at: { gallery: string | undefined; category: string | undefined; story: string | undefined; isRailOpen: boolean }): string {
  if (at.gallery === undefined) return '';
  const place = [at.gallery, at.category, at.story].filter((part) => part !== undefined).join('/');
  return at.isRailOpen ? place : `${place}?rail=closed`;
}

const SETTLE_MS = 1000;
/** Columns grow with the square root of the stories, so a canvas of any size comes out roughly as wide as it is tall. */
const STORIES_PER_COLUMN_SQUARED = 3;

/** In reading order, each column holding about the same number of stories. */
export function intoColumns<T extends { stories: readonly unknown[] }>(categories: readonly T[], count: number): T[][] {
  const total = categories.reduce((sum, category) => sum + category.stories.length, 0);
  const columns: T[][] = [[]];
  let placed = 0;
  for (const category of categories) {
    const column = columns[columns.length - 1] as T[];
    const middle = placed + category.stories.length / 2;
    if (column.length > 0 && columns.length < count && middle > (total * columns.length) / count) columns.push([category]);
    else column.push(category);
    placed += category.stories.length;
  }
  return columns;
}

function scrollTo(id: string): void {
  document.getElementById(id)?.scrollIntoView({ block: 'start' });
}

function StoryFrame({ story, isIsolated, isStacked }: { story: Story; isIsolated: boolean; isStacked: boolean }): React.JSX.Element {
  const isWide = story.wide === true || isStacked;
  const title = (
    <VStack
      gap={0}
      data-testid={`${story.id}-title`}
      style={
        isWide
          ? { paddingBlockEnd: 'var(--spacing-2)' }
          : {
              width: 240,
              flex: '0 0 auto',
              /* The document scrolls; any overflow other than visible above this un-sticks it. */
              position: 'sticky',
              top: 'var(--spacing-6)',
              /* flex-start, or the column stretches to the story's height and pins nothing. */
              alignSelf: 'flex-start',
              paddingBlockEnd: 'var(--spacing-2)',
            }
      }
    >
      <Text size="sm" color="secondary">
        {story.title}
      </Text>
      {story.note && (
        <Text size="xsm" color="secondary">
          {story.note}
        </Text>
      )}
    </VStack>
  );
  const isStandIn = !isIsolated && (story.isAlone === true || story.isOpenedAlone === true);
  const frame = (
    <HStack gap={3} vAlign="center" {...(isStandIn ? { 'data-showroom-alone': story.id } : { 'data-showroom-sample': story.id })} style={{ flexWrap: 'wrap' }}>
      {isStandIn && story.isAlone === true ? (
        <Text size="sm" color="secondary">
          Open this one to see it.
        </Text>
      ) : (
        story.render({ isIsolated })
      )}
    </HStack>
  );
  const props = { id: story.id, 'data-testid': story.id, style: { scrollMarginTop: 'var(--spacing-6)' } };
  /* start, not center: a centred item has no room for sticky to travel. */
  return isWide ? (
    <VStack {...props} gap={2}>
      {title}
      {frame}
    </VStack>
  ) : (
    <HStack {...props} gap={4} vAlign="start">
      {title}
      {frame}
    </HStack>
  );
}

/** A story id too, so a still can reach a state that sits below its category's fold. */
function scrollToCategoryOrStory(id: string): void {
  if (document.getElementById(`category-${id}`)) return scrollTo(`category-${id}`);
  scrollTo(id);
}

export function Showroom({ galleries: allGalleries, initial, isCanvas = false, hasCode = false }: ShowroomProps): React.JSX.Element {
  const isCodePanelOn = useSettingsStore((state) => state.experimentalCodePanel);
  const codeEnabled = hasCode || isCodePanelOn;
  const galleries = allGalleries.flatMap((gallery) => {
    if (!codeEnabled && gallery.id === 'code') return [];
    if (codeEnabled || gallery.id !== 'rail') return [gallery];
    return [{
      ...gallery,
      categories: gallery.categories.map((category) => ({
        ...category,
        stories: category.stories.filter((story) => story.id !== 'rail-gallery-panel' && story.id !== 'rail-gallery-code'),
      })),
    }];
  });
  const [place = '', options = ''] = (initial ?? '').split('?');
  const asked = new URLSearchParams(options);
  // `/` is the env contract; `:` is forgiven, since the CLI spells it that way.
  const [initialGallery, initialCategory, initialStory] = place.split(/[/:]/);
  const first = galleries.find((g) => g.id === initialGallery) ?? galleries[0];
  const initialTarget = first?.categories.find((category) =>
    category.id === initialCategory || category.stories.some((story) => story.id === initialCategory),
  );
  const [selectedId, setSelectedId] = useState(initialGallery ? first?.id : undefined);
  const [selectedCategory, setSelectedCategory] = useState<string | undefined>(
    initialTarget?.id,
  );
  const [selectedStory, setSelectedStory] = useState<string | undefined>(
    () => initialTarget?.stories.find((story) => story.id === (initialStory ?? initialCategory))?.id,
  );
  const gallery = selectedId === undefined ? undefined : galleries.find((g) => g.id === selectedId) ?? first;
  const [isRailOpen, setIsRailOpen] = useState(asked.get('rail') !== 'closed');
  const canvas = useRef<ShowroomCanvasHandle>(null);
  const address = addressOf({ gallery: gallery?.id, category: selectedCategory, story: selectedStory, isRailOpen });
  const open = (id: string | undefined): void => {
    setSelectedId(id);
    setSelectedCategory(undefined);
    setSelectedStory(undefined);
  };

  useUnlockPageScroll();
  useEffect(() => {
    const { pathname, search } = window.location;
    window.history.replaceState(window.history.state, '', `${pathname}${search}#showroom${address === '' ? '' : `:${address}`}`);
  }, [address]);
  useLayoutEffect(() => {
    const target = selectedStory ?? selectedCategory;
    const place = (): void => {
      if (target) scrollToCategoryOrStory(target);
      else window.scrollTo({ top: 0 });
    };
    place();
    // Samples focus a control or scroll a row into view as they mount, and both move the page.
    const inputs = ['pointerdown', 'keydown', 'wheel', 'touchstart'] as const;
    const release = (): void => {
      window.clearTimeout(settled);
      window.removeEventListener('scroll', place);
      for (const input of inputs) window.removeEventListener(input, onInput);
    };
    const onInput = (event: Event): void => {
      if (event.isTrusted) release();
    };
    const settled = window.setTimeout(release, SETTLE_MS);
    window.addEventListener('scroll', place, { passive: true });
    for (const input of inputs) window.addEventListener(input, onInput, { passive: true });
    return release;
  }, [selectedId, selectedCategory, selectedStory]);

  if (!gallery) {
    return (
      <div style={{ minHeight: '100%', background: 'var(--color-background-body)', fontFamily: 'var(--font-family-body)' }} data-testid="showroom">
        <ShowroomHome galleries={galleries} onOpen={open} />
      </div>
    );
  }

  const shownCategories = gallery.categories
    .filter((category) => !selectedCategory || category.id === selectedCategory)
    .map((category) => ({ ...category, stories: category.stories.filter((story) => !selectedStory || story.id === selectedStory) }));
  const shown = shownCategories.flatMap((category) => category.stories.map((story) => story.id));
  const columnCount = Math.min(shownCategories.length, Math.max(1, Math.ceil(Math.sqrt(shown.length / STORIES_PER_COLUMN_SQUARED))));
  const sectionOf = (category: Category): React.JSX.Element => (
    <VStack
      key={category.id}
      id={`category-${category.id}`}
      gap={4}
      style={{ scrollMarginTop: 'var(--spacing-6)' }}
    >
      <Text size="lg" weight="medium">
        {category.title}
      </Text>
      <Divider />
      {category.stories.map((story) => (
        <StoryFrame key={story.id} story={story} isIsolated={selectedStory !== undefined} isStacked={isCanvas} />
      ))}
    </VStack>
  );
  const body = (
    <VStack gap={8} data-testid={`showroom-${gallery.id}`}>
      <VStack gap={0.5}>
        <Text size="xl" weight="bold">
          {gallery.title}
        </Text>
        {gallery.subtitle && (
          <Text size="sm" color="secondary">
            {gallery.subtitle}
          </Text>
        )}
      </VStack>
      {isCanvas ? (
        <HStack gap={8} vAlign="start">
          {intoColumns(shownCategories, columnCount).map((column) => (
            <VStack
              key={column[0]?.id}
              gap={8}
              style={{ flex: '0 0 auto', width: column.some((category) => category.stories.some((story) => story.wide === true)) ? WIDE_STAGE_WIDTH : STAGE_WIDTH }}
            >
              {column.map(sectionOf)}
            </VStack>
          ))}
        </HStack>
      ) : shownCategories.map(sectionOf)}
    </VStack>
  );
  const framed = gallery.frame ? gallery.frame(body) : body;
  const jump = (category: string, story?: string): void => {
    if (isCanvas) keepPictures(gallery.id, shown);
    setSelectedCategory(category);
    setSelectedStory(story);
  };
  const railWidth = isRailOpen ? RAIL_WIDTH : RAIL_CLOSED_WIDTH;

  return (
    <div style={{ minHeight: '100%', background: 'var(--color-background-body)', fontFamily: 'var(--font-family-body)' }} data-testid="showroom">
      <ShowroomRail
        galleries={galleries}
        gallery={gallery}
        shown={shown}
        selected={{ category: selectedCategory, story: selectedStory }}
        onReveal={(story) => {
          if (canvas.current) canvas.current.reveal(story);
          else document.getElementById(story)?.scrollIntoView({ block: 'start' });
        }}
        isCanvas={isCanvas}
        isOpen={isRailOpen}
        onToggle={() => setIsRailOpen(!isRailOpen)}
        onOpen={open}
        onJump={jump}
      />
      {isCanvas ? (
        <ShowroomCanvas ref={canvas} key={`${gallery.id}/${selectedCategory ?? ''}/${selectedStory ?? ''}`} start={railWidth}>
          {framed}
        </ShowroomCanvas>
      ) : (
        <div style={{ marginInlineStart: railWidth, padding: 'var(--spacing-8)', minWidth: 0 }}>{framed}</div>
      )}
    </div>
  );
}
