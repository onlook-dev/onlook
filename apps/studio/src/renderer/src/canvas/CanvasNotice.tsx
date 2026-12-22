import { useEffect } from 'react';
import { Button } from '@astryxdesign/core/Button';
import { Icon } from '@astryxdesign/core/Icon';
import { t } from '@studio/i18n';
import { claimNoticeStage, dismissStageNotice, useStageNotice, type NoticePlace } from '../notifications/stageNotice.js';
import './canvas.css';

export function CanvasNotice({ place }: { place: NoticePlace }): React.JSX.Element | null {
  const notice = useStageNotice((state) => state.notices[place]);
  useEffect(() => claimNoticeStage(place), [place]);
  if (notice === null) return null;
  const { action } = notice;
  return (
    <CanvasNoticeCard
      place={place}
      id={notice.id}
      body={notice.body}
      {...(action === undefined
        ? {}
        : {
            action: {
              label: action.label,
              onPress: () => {
                dismissStageNotice(place, notice.id);
                action.onPress();
              },
            },
          })}
      onDismiss={() => dismissStageNotice(place, notice.id)}
    />
  );
}

export function CanvasNoticeCard({ place, id, body, action, onDismiss }: {
  place: NoticePlace;
  /** A new one plays the entrance again. */
  id: React.Key;
  body: React.ReactNode;
  action?: { label: string; onPress: () => void };
  onDismiss: () => void;
}): React.JSX.Element {
  return (
    <div className="canvas-notice-clip" data-place={place}>
      <div key={id} role="status" className="canvas-notice" data-testid="canvas-notice" data-has-action={action !== undefined}>
        <span className="canvas-notice-body">{body}</span>
        {action !== undefined && (
          <>
            <Button label={action.label} variant="ghost" size="sm" data-testid="canvas-notice-action" onClick={action.onPress} />
            <Button label={t('notifications.dismissNotice')} isIconOnly variant="ghost" size="sm" icon={<Icon icon="close" size="sm" color="inherit" />} onClick={onDismiss} />
          </>
        )}
      </div>
    </div>
  );
}
