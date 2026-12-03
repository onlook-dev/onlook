import { useEffect } from 'react';
import { Button } from '@astryxdesign/core/Button';
import { outsideAgentDisplayName, type OutsideAgentName } from '@studio/events';
import { t } from '@studio/i18n';
import { LAYER } from '../../overlay/layers.js';
import { usePanelCover } from '../panelCover.js';
import { startFollowing, stopFollowing, useAgentCursorStore } from './store.js';

const FOLLOW_CONTROL = 'data-follow-control';

/** The theme paints a primary Button with these two; re-pointed here, the Following button wears the outline's teal with dark ink. */
const FOLLOWING_FILL = { '--color-background-inverted': 'var(--color-accent)', '--color-on-light': 'var(--color-on-accent)' } as React.CSSProperties;

function pillLabel(agent: OutsideAgentName | null, isFollowing: boolean): string {
  const name = agent === null ? null : outsideAgentDisplayName(agent);
  if (name === null) return isFollowing ? t('canvas.follow.followingYourAgent') : t('canvas.follow.followYourAgent');
  return isFollowing ? t('canvas.follow.following', { name }) : t('canvas.follow.follow', { name });
}

/** A press on the canvas ends following, except on the Follow control itself. */
export function stopFollowingOnPress(event: { target: EventTarget | null }): void {
  if (event.target instanceof Element && event.target.closest(`[${FOLLOW_CONTROL}]`) !== null) return;
  stopFollowing('click');
}

export function stopFollowingOnCameraMove(event: { type: string; ctrlKey?: boolean } | null): void {
  if (event === null) return;
  stopFollowing(event.type === 'wheel' && event.ctrlKey === true ? 'zoom' : 'pan');
}

export function FollowOutline(): React.JSX.Element | null {
  const presence = useAgentCursorStore((state) => state.presence);
  const isFollowing = useAgentCursorStore((state) => state.following);
  const cover = usePanelCover();
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') stopFollowing('escape');
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, []);
  if (presence === null || presence.target === null) return null;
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
        boxShadow: isFollowing ? 'inset 0 0 0 3px var(--color-accent)' : 'none',
      }}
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
          label={pillLabel(presence.agent, isFollowing)}
          data-testid="follow-pill"
          onClick={() => (isFollowing ? stopFollowing('click') : startFollowing())}
        />
      </div>
    </div>
  );
}
