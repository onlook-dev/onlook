import { useRef, useState } from 'react';
import { Text } from '@astryxdesign/core/Text';
import type { Category } from './Showroom.js';

const FLASH = `@keyframes showroom-scrubber-flash { 0%, 70% { opacity: 1; } 100% { opacity: 0; } }`;

export interface ShowroomScrubberProps {
  categories: readonly Category[];
  /** The story the page is on, when the page can tell. */
  marked: string | undefined;
  /** How far the name beside a tick sits from the tick's own start, to clear the strip. */
  labelStart: number;
  onReveal: (story: string) => void;
}

/** The folded rail's index: a tick to a story, and a drag down the ticks walks the page through them. */
export function ShowroomScrubber({ categories, marked, labelStart, onReveal }: ShowroomScrubberProps): React.JSX.Element {
  const track = useRef<HTMLDivElement>(null);
  const [pointed, setPointed] = useState<string>();
  const [revealed, setRevealed] = useState<string>();
  const [isDragging, setIsDragging] = useState(false);
  const stories = categories.flatMap((category) => category.stories);
  const active = pointed ?? marked ?? revealed;
  const activeIndex = stories.findIndex((story) => story.id === active);

  const storyAt = (y: number): string | undefined => {
    let nearest: string | undefined;
    let distance = Infinity;
    for (const tick of track.current?.querySelectorAll<HTMLElement>('[data-story]') ?? []) {
      const box = tick.getBoundingClientRect();
      const away = Math.abs((box.top + box.bottom) / 2 - y);
      if (away < distance) {
        distance = away;
        nearest = tick.dataset['story'];
      }
    }
    return nearest;
  };
  const reveal = (story: string | undefined): void => {
    if (story === undefined || story === revealed) return;
    setRevealed(story);
    onReveal(story);
  };

  return (
    <div
      ref={track}
      role="slider"
      tabIndex={0}
      aria-label="Stories"
      aria-orientation="vertical"
      aria-valuemin={1}
      aria-valuemax={Math.max(1, stories.length)}
      aria-valuenow={Math.max(1, activeIndex + 1)}
      aria-valuetext={stories[activeIndex]?.title}
      data-testid="showroom-scrubber"
      style={{ display: 'flex', flexDirection: 'column', flex: '1 1 0', minHeight: 0, cursor: 'ns-resize', touchAction: 'none', outlineOffset: 2 }}
      onPointerDown={(event) => {
        event.currentTarget.setPointerCapture(event.pointerId);
        setIsDragging(true);
        const story = storyAt(event.clientY);
        setPointed(story);
        reveal(story);
      }}
      onPointerMove={(event) => {
        const story = storyAt(event.clientY);
        setPointed(story);
        if (isDragging) reveal(story);
      }}
      onPointerUp={() => setIsDragging(false)}
      onPointerCancel={() => setIsDragging(false)}
      onPointerLeave={() => {
        if (!isDragging) setPointed(undefined);
      }}
      onKeyDown={(event) => {
        const step = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0;
        if (step === 0) return;
        event.preventDefault();
        reveal(stories[Math.min(stories.length - 1, Math.max(0, activeIndex + step))]?.id);
      }}
    >
      <style href="showroom-scrubber" precedence="high">{FLASH}</style>
      {categories.flatMap((category, at) => [
        ...(at === 0 ? [] : [<div key={`gap-${category.id}`} style={{ flex: '1 1 10px', maxHeight: 18 }} />]),
        ...category.stories.map((story, index) => {
          const isActive = story.id === active;
          return (
            <div key={story.id} data-story={story.id} style={{ position: 'relative', display: 'flex', alignItems: 'center', justifyContent: 'center', flex: '1 1 8px', minHeight: 1, maxHeight: 14 }}>
              <div
                style={{
                  height: 2,
                  borderRadius: 1,
                  width: isActive ? 22 : index === 0 ? 14 : 8,
                  background: isActive ? 'var(--color-text-primary)' : 'var(--color-text-secondary)',
                  opacity: isActive ? 1 : 0.5,
                }}
              />
              {isActive && (
                <div
                  key={pointed === undefined ? 'passing' : 'pointed'}
                  style={{ ...LABEL, insetInlineStart: labelStart, ...(pointed === undefined ? { animation: 'showroom-scrubber-flash 1.4s forwards' } : {}) }}
                >
                  <Text size="xsm" color="secondary">
                    {category.title}
                  </Text>
                  <Text size="sm" color="primary">
                    {story.title}
                  </Text>
                </div>
              )}
            </div>
          );
        }),
      ])}
    </div>
  );
}

const LABEL: React.CSSProperties = {
  position: 'absolute',
  insetBlockStart: '50%',
  transform: 'translateY(-50%)',
  display: 'flex',
  flexDirection: 'column',
  padding: 'var(--spacing-1) var(--spacing-2)',
  borderRadius: 'var(--radius-element)',
  border: '1px solid var(--color-border)',
  background: 'var(--color-background-body)',
  whiteSpace: 'nowrap',
  pointerEvents: 'none',
};
