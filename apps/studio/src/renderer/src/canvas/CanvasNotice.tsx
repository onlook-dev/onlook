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
    <div className="canvas-notice-clip" data-place={place}>
      <div key={notice.id} role="status" className="canvas-notice" data-testid="canvas-notice" data-has-action={action !== undefined}>
        <span className="canvas-notice-body">{notice.body}</span>
        {action !== undefined && (
          <>
            <Button label={action.label} variant="ghost" size="sm" data-testid="canvas-notice-action" onClick={() => {
              dismissStageNotice(place, notice.id);
              action.onPress();
            }} />
            <Button label={t('notifications.dismissNotice')} isIconOnly variant="ghost" size="sm" icon={<Icon icon="close" size="sm" color="inherit" />} onClick={() => dismissStageNotice(place, notice.id)} />
          </>
        )}
      </div>
    </div>
  );
}
