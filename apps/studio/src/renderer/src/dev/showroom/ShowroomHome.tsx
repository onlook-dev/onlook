import { HStack, VStack } from '@astryxdesign/core/Layout';
import { Text } from '@astryxdesign/core/Text';
import type { Gallery, Story } from './Showroom.js';
import { ShowroomThumb } from './ShowroomThumb.js';

export function coverOf(gallery: Gallery): Story | undefined {
  const stories = gallery.categories.flatMap((category) => category.stories);
  return stories.find((story) => story.id === gallery.cover) ?? stories[0];
}

export function ShowroomHome({ galleries, onOpen }: { galleries: readonly Gallery[]; onOpen: (id: string) => void }): React.JSX.Element {
  return (
    <VStack gap={6} data-testid="showroom-home" style={{ padding: 'var(--spacing-8)' }}>
      <Text size="xl" weight="bold">
        Showroom
      </Text>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(240px, 1fr))', gap: 'var(--spacing-6) var(--spacing-4)' }}>
        {galleries.map((gallery) => {
          const story = coverOf(gallery);
          const count = gallery.categories.reduce((sum, category) => sum + category.stories.length, 0);
          return (
            <div key={gallery.id} style={{ position: 'relative', minWidth: 0 }}>
              {story && <ShowroomThumb gallery={gallery} story={story} inset={12} />}
              <HStack gap={2} hAlign="between" vAlign="center" style={{ paddingBlockStart: 'var(--spacing-2)' }}>
                <Text size="sm" weight="medium" color="primary" maxLines={1} hasTruncateTooltip={false}>
                  {gallery.title}
                </Text>
                <Text size="sm" color="secondary">
                  {count}
                </Text>
              </HStack>
              {/* Over the cover, not around it: a cover holds buttons of its own. */}
              <button type="button" aria-label={gallery.title} onClick={() => onOpen(gallery.id)} data-testid={`showroom-tile-${gallery.id}`} style={TILE} />
            </div>
          );
        })}
      </div>
    </VStack>
  );
}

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
