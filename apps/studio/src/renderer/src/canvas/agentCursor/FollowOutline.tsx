import { useEffect } from 'react';
import { Button } from '@astryxdesign/core/Button';
import { outsideAgentDisplayName, type OutsideAgentName, type WindowControlsEdge } from '@studio/events';
import { t } from '@studio/i18n';
import { studio } from '../../bridge.js';
import { LAYER } from '../../overlay/layers.js';
import { usePanelCover, type PanelCover } from '../panelCover.js';
import { FOLLOW_CONTROL } from './personCamera.js';
import { startFollowing, stopFollowing, useAgentCursorStore } from './store.js';

/** The theme paints a primary Button with these two; re-pointed here, the Following button wears the outline's teal with dark ink. */
const FOLLOWING_FILL = { '--color-background-inverted': 'var(--color-accent)', '--color-on-light': 'var(--color-on-accent)' } as React.CSSProperties;

/** The window's own corner, so the border's bottom corners sit inside it: macOS draws about 16 px on a squircle, Windows 11 8 px. */
const WINDOW_CORNER: Record<WindowControlsEdge, number> = { leading: 16, trailing: 8, none: 0 };

function pillLabel(agent: OutsideAgentName | null, isFollowing: boolean): string {
  const name = agent === null ? null : outsideAgentDisplayName(agent);
  if (name === null) return isFollowing ? t('canvas.follow.followingYourAgent') : t('canvas.follow.followYourAgent');
  return isFollowing ? t('canvas.follow.following', { name }) : t('canvas.follow.follow', { name });
}

export function FollowOutline(): React.JSX.Element | null {
  const presence = useAgentCursorStore((state) => state.presence);
  const isFollowing = useAgentCursorStore((state) => state.following);
  const cover = usePanelCover();
  const corner = WINDOW_CORNER[studio().windowControls ?? 'none'];
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') stopFollowing('escape');
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, []);
  if (presence === null || presence.target === null) return null;
  return (
    <FollowOutlineSurface
      agent={presence.agent}
      isFollowing={isFollowing}
      cover={cover}
      corner={corner}
      onToggle={() => (isFollowing ? stopFollowing('click') : startFollowing())}
    />
  );
}

export interface FollowOutlineSurfaceProps {
  agent: OutsideAgentName | null;
  isFollowing: boolean;
  cover: PanelCover;
  /** The window's corner radius, which the outline takes where no panel covers it. */
  corner: number;
  onToggle: () => void;
}

export function FollowOutlineSurface({ agent, isFollowing, cover, corner, onToggle }: FollowOutlineSurfaceProps): React.JSX.Element {
  return (
    <div
      data-accent="canvas"
      data-testid="follow-outline"
      data-following={isFollowing ? 'true' : 'false'}
      style={{
        position: 'absolute',
        insetBlock: 0,
        insetInlineStart: cover.start,
        insetInlineEnd: cover.end,
        pointerEvents: 'none',
        zIndex: LAYER.top,
        borderEndStartRadius: cover.start === 0 ? corner : 0,
        borderEndEndRadius: cover.end === 0 ? corner : 0,
        cornerShape: 'superellipse(1.5)',
        boxShadow: isFollowing ? 'inset 0 0 0 3px var(--color-accent)' : 'none',
      } as React.CSSProperties}
    >
      <div
        {...{ [FOLLOW_CONTROL]: '' }}
        style={{
          position: 'absolute',
          insetBlockStart: 'var(--spacing-3)',
          insetInlineStart: 'var(--spacing-3)',
          pointerEvents: 'auto',
          ...(isFollowing ? FOLLOWING_FILL : {}),
        }}
      >
        <Button
          size="sm"
          variant={isFollowing ? 'primary' : 'secondary'}
          label={pillLabel(agent, isFollowing)}
          data-testid="follow-pill"
          onClick={onToggle}
        />
      </div>
    </div>
  );
}
