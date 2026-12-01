import { useEffect } from 'react';
import { Button } from '@astryxdesign/core/Button';
import { Icon } from '@astryxdesign/core/Icon';
import { t } from '@studio/i18n';
import { claimNoticeStage, dismissStageNotice, useStageNotice } from '../notifications/stageNotice.js';
import './canvas.css';

export function CanvasNotice(): React.JSX.Element | null {
  const notice = useStageNotice((state) => state.notice);
  useEffect(() => claimNoticeStage(), []);
  if (notice === null) return null;
  const { action } = notice;
  return (
    <div className="canvas-notice-clip">
      <div key={notice.id} role="status" className="canvas-notice" data-testid="canvas-notice" data-has-action={action !== undefined}>
        <span className="canvas-notice-body">{notice.body}</span>
        {action !== undefined && (
          <>
            <Button label={action.label} variant="ghost" size="sm" data-testid="canvas-notice-action" onClick={() => {
              dismissStageNotice(notice.id);
              action.onPress();
            }} />
            <Button label={t('notifications.dismissNotice')} isIconOnly variant="ghost" size="sm" icon={<Icon icon="close" size="sm" color="inherit" />} onClick={() => dismissStageNotice(notice.id)} />
          </>
        )}
      </div>
    </div>
  );
}
