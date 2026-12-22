import { useEffect, useRef, useState } from 'react';
import { HStack, VStack } from '@astryxdesign/core/Layout';
import { Text } from '@astryxdesign/core/Text';
import { ChevronDownIcon, RailLeftClosedIcon, RailLeftOpenIcon } from '../../icons/glyphs.js';
import type { Gallery } from './Showroom.js';
import { ShowroomScrubber } from './ShowroomScrubber.js';
import { ShowroomPicture } from './ShowroomThumb.js';

export const RAIL_WIDTH = 280;
export const RAIL_CLOSED_WIDTH = 44;

/** A story counts as on screen until this much of the window's top has passed its end. */
const READING_LINE = 96;
const RAIL_MARGIN = 160;
/** Where an opened gallery's row comes to rest: just under the rail's own heading, its sections filling the rest. */
const RAIL_HEAD = 60;

function useStoryOnScreen(shown: readonly string[]): string | undefined {
  const [onScreen, setOnScreen] = useState<string>();
  const order = shown.join('\n');
  useEffect(() => {
    const ids = order.split('\n');
    const visible = new Set<string>();
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) visible.add(entry.target.id);
          else visible.delete(entry.target.id);
        }
        setOnScreen(ids.find((id) => visible.has(id)));
      },
      { rootMargin: `-${READING_LINE}px 0px 0px 0px` },
    );
    for (const id of ids) {
      const story = document.getElementById(id);
      if (story) observer.observe(story);
    }
    return () => observer.disconnect();
  }, [order]);
  return onScreen !== undefined && shown.includes(onScreen) ? onScreen : undefined;
}

export interface ShowroomRailProps {
  galleries: readonly Gallery[];
  gallery: Gallery;
  /** The ids of the stories on the page, in page order. */
  shown: readonly string[];
  /** What the page is narrowed to, if anything. */
  selected: { category: string | undefined; story: string | undefined };
  /** A canvas has no scroll position to read the story on screen from. */
  isCanvas: boolean;
  isOpen: boolean;
  onToggle: () => void;
  onOpen: (gallery: string | undefined) => void;
  onJump: (category: string, story?: string) => void;
  /** Bring a story into view without narrowing the page to it. */
  onReveal: (story: string) => void;
}

const NONE: readonly string[] = [];
const STRIP_PADDING = 8;

export function ShowroomRail({ galleries, gallery, shown, selected, isCanvas, isOpen, onToggle, onOpen, onJump, onReveal }: ShowroomRailProps): React.JSX.Element {
  const rail = useRef<HTMLDivElement>(null);
  const onScreen = useStoryOnScreen(isCanvas ? NONE : shown);
  const marked = selected.story ?? onScreen;
  const [folded, setFolded] = useState<ReadonlySet<string>>(new Set());
  // A picture is a copy of a mounted sample, so a page opened already narrowed has none to show until its gallery is seen whole.
  const [pictured, setPictured] = useState<ReadonlySet<string>>(new Set());
  if (isCanvas && selected.category === undefined && !pictured.has(gallery.id)) setPictured(new Set([...pictured, gallery.id]));
  const hasPictures = pictured.has(gallery.id);
  const fold = (sections: readonly string[], isFolding: boolean): void =>
    setFolded((now) => {
      const next = new Set(now);
      for (const section of sections) {
        if (isFolding) next.add(section);
        else next.delete(section);
      }
      return next;
    });

  const headed = useRef<string>(undefined);
  useEffect(() => {
    if (!rail.current) return;
    const room = rail.current.getBoundingClientRect();
    const opened = `${gallery.id}/${isOpen}`;
    const isNewlyOpened = headed.current !== opened;
    headed.current = opened;
    // scrollTop, not scrollIntoView: that may move the page too, and the page is what the reader is scrolling.
    const row = rail.current.querySelector<HTMLElement>('[aria-current="location"]');
    if (row) {
      const at = row.getBoundingClientRect();
      if (at.top < room.top + RAIL_MARGIN) rail.current.scrollTop -= room.top + RAIL_MARGIN - at.top;
      else if (at.bottom > room.bottom - RAIL_MARGIN) rail.current.scrollTop += at.bottom - (room.bottom - RAIL_MARGIN);
      return;
    }
    const head = rail.current.querySelector<HTMLElement>('[aria-current="true"]');
    if (isNewlyOpened && head) rail.current.scrollTop += head.getBoundingClientRect().top - room.top - RAIL_HEAD;
  }, [marked, gallery.id, isOpen]);

  if (!isOpen) {
    const shownCategories = gallery.categories
      .map((category) => ({ ...category, stories: category.stories.filter((story) => shown.includes(story.id)) }))
      .filter((category) => category.stories.length > 0);
    return (
      /* visible, not auto: the name beside a tick reaches past the strip. */
      <VStack as="nav" gap={3} aria-label="Showroom" style={{ ...RAIL, overflowY: 'visible', zIndex: 1, width: RAIL_CLOSED_WIDTH, padding: `var(--spacing-6) ${STRIP_PADDING}px` }}>
        <button type="button" aria-label="Show the index" onClick={onToggle} style={ICON_BUTTON} data-testid="showroom-rail-toggle">
          <RailLeftClosedIcon width={16} height={16} />
        </button>
        <ShowroomScrubber key={gallery.id} categories={shownCategories} marked={marked} labelStart={RAIL_CLOSED_WIDTH - STRIP_PADDING + 6} onReveal={onReveal} />
      </VStack>
    );
  }

  return (
    <VStack ref={rail} as="nav" gap={4} aria-label="Showroom" style={{ ...RAIL, width: RAIL_WIDTH, padding: 'var(--spacing-6) var(--spacing-4)' }}>
      <HStack gap={1} vAlign="center" style={HEADING}>
        <button type="button" onClick={() => onOpen(undefined)} style={NAV_BUTTON} data-testid="showroom-nav-home">
          <Text size="sm" weight="bold">
            Showroom
          </Text>
        </button>
        <button type="button" aria-label="Hide the index" onClick={onToggle} style={ICON_BUTTON} data-testid="showroom-rail-toggle">
          <RailLeftOpenIcon width={16} height={16} />
        </button>
      </HStack>
      {galleries.map((g) => {
        const isSelected = g.id === gallery.id;
        const sections = g.categories.map((category) => `${g.id}/${category.id}`);
        const isAllFolded = sections.every((section) => folded.has(section));
        return (
          <VStack key={g.id} gap={0.5}>
            <HStack gap={1} vAlign="center">
              <button
                type="button"
                onClick={() => onOpen(g.id)}
                aria-current={isSelected ? 'true' : undefined}
                data-testid={`showroom-nav-${g.id}`}
                style={{ ...NAV_BUTTON, background: isSelected ? 'var(--color-background-gray)' : 'transparent' }}
              >
                <Text size="sm" weight="medium" color="primary">
                  {g.title}
                </Text>
              </button>
              {isSelected && g.categories.length > 1 && (
                <button
                  type="button"
                  aria-label={isAllFolded ? 'Show every section' : 'Hide every section'}
                  title={isAllFolded ? 'Show every section' : 'Hide every section'}
                  onClick={() => fold(sections, !isAllFolded)}
                  style={ICON_BUTTON}
                  data-testid="showroom-fold-all"
                >
                  <svg width={16} height={16} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d={isAllFolded ? 'M5 6l3-3 3 3M5 10l3 3 3-3' : 'M5 3l3 3 3-3M5 13l3-3 3 3'} />
                  </svg>
                </button>
              )}
            </HStack>
            {isSelected &&
              g.categories.map((category) => {
                const holdsMarked = category.id === selected.category || category.stories.some((story) => story.id === marked);
                const isFolded = folded.has(`${g.id}/${category.id}`);
                return (
                  <VStack key={category.id} gap={1}>
                    <HStack gap={0} vAlign="center">
                      <button
                        type="button"
                        aria-expanded={!isFolded}
                        aria-label={`${isFolded ? 'Show' : 'Hide'} ${category.title}`}
                        onClick={() => fold([`${g.id}/${category.id}`], !isFolded)}
                        style={{ ...ICON_BUTTON, width: 20, height: 24 }}
                        data-testid={`showroom-fold-${category.id}`}
                      >
                        <ChevronDownIcon width={12} height={12} style={{ transform: isFolded ? 'rotate(-90deg)' : 'none' }} />
                      </button>
                      <button type="button" onClick={() => onJump(category.id)} style={{ ...NAV_BUTTON, paddingInline: 'var(--spacing-1)', minWidth: 0 }} data-testid={`showroom-nav-${category.id}`}>
                        <Text size="xsm" weight="medium" color={holdsMarked ? 'primary' : 'secondary'} style={{ textTransform: 'uppercase', letterSpacing: '0.04em' }}>
                          {category.title}
                        </Text>
                      </button>
                      <Text size="xsm" color="secondary" style={{ flex: '0 0 auto', paddingInlineStart: 'var(--spacing-1)' }}>
                        {category.stories.length}
                      </Text>
                    </HStack>
                    {!isFolded && !hasPictures &&
                      category.stories.map((story) => {
                        const isMarked = story.id === marked;
                        return (
                          <button
                            key={story.id}
                            type="button"
                            onClick={() => onJump(category.id, story.id)}
                            aria-current={isMarked ? 'location' : undefined}
                            style={{ ...NAV_BUTTON, paddingInlineStart: 'var(--spacing-6)', background: isMarked ? 'var(--color-background-gray)' : 'transparent' }}
                          >
                            <Text size="sm" color={isMarked ? 'primary' : 'secondary'} maxLines={1} hasTruncateTooltip={false}>
                              {story.title}
                            </Text>
                          </button>
                        );
                      })}
                    {!isFolded && hasPictures && (
                      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 'var(--spacing-3) var(--spacing-2)', paddingBlockEnd: 'var(--spacing-2)' }}>
                        {category.stories.map((story) => {
                          const isMarked = story.id === marked;
                          return (
                            <div key={story.id} style={{ position: 'relative', minWidth: 0 }}>
                              <ShowroomPicture gallery={g.id} story={story.id} inset={6} style={isMarked ? { borderColor: 'var(--color-text-primary)' } : undefined} />
                              <Text size="xsm" color={isMarked ? 'primary' : 'secondary'} maxLines={1} hasTruncateTooltip={false} style={{ paddingBlockStart: 'var(--spacing-1)' }}>
                                {story.title}
                              </Text>
                              {/* Over the picture, not around it: a sample holds buttons of its own. */}
                              <button
                                type="button"
                                aria-label={story.title}
                                title={story.note === undefined ? story.title : `${story.title}: ${story.note}`}
                                aria-current={isMarked ? 'location' : undefined}
                                onClick={() => onJump(category.id, story.id)}
                                style={TILE}
                              />
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </VStack>
                );
              })}
          </VStack>
        );
      })}
    </VStack>
  );
}

const RAIL: React.CSSProperties = {
  /* Fixed, not sticky: the document is the scroller. */
  position: 'fixed',
  insetBlock: 0,
  insetInlineStart: 0,
  overflowY: 'auto',
  /* Folding a section removes what the browser would hold the scroll position against. */
  overflowAnchor: 'none',
  borderInlineEnd: '0.5px solid var(--color-border)',
  background: 'var(--color-background-body)',
};

const NAV_BUTTON: React.CSSProperties = {
  appearance: 'none',
  border: 0,
  margin: 0,
  padding: 'var(--spacing-1) var(--spacing-2)',
  font: 'inherit',
  background: 'transparent',
  color: 'inherit',
  cursor: 'pointer',
  textAlign: 'start',
  borderRadius: 'var(--radius-element)',
  width: '100%',
};

const HEADING: React.CSSProperties = {
  position: 'sticky',
  /* A sticky box is held inside the rail's padding; this takes it to the rail's own edge. */
  insetBlockStart: 'calc(var(--spacing-6) * -1)',
  zIndex: 1,
  flex: '0 0 auto',
  marginBlockStart: 'calc(var(--spacing-6) * -1)',
  paddingBlock: 'var(--spacing-3)',
  background: 'var(--color-background-body)',
};

const TILE: React.CSSProperties = {
  appearance: 'none',
  position: 'absolute',
  inset: 0,
  border: 0,
  margin: 0,
  padding: 0,
  background: 'transparent',
  cursor: 'pointer',
  borderRadius: 'var(--radius-container)',
};

const ICON_BUTTON: React.CSSProperties = {
  appearance: 'none',
  display: 'grid',
  placeItems: 'center',
  flex: '0 0 auto',
  width: 28,
  height: 28,
  border: 0,
  margin: 0,
  padding: 0,
  background: 'transparent',
  color: 'var(--color-text-secondary)',
  cursor: 'pointer',
  borderRadius: 'var(--radius-element)',
};
