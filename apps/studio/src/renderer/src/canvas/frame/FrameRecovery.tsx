import { useRef, useState } from 'react';
import { Icon } from '@astryxdesign/core/Icon';
import { WindowGlyph } from '../../icons/glyphs.js';
import { Button } from '@astryxdesign/core/Button';
import { VStack } from '@astryxdesign/core/Layout';
import { Text } from '@astryxdesign/core/Text';
import { canSubmitPrompt, useAgentStore } from '../../agent/store.js';
import { submitChatPrompt } from '../../chat/submitRegistry.js';
import { t } from '@studio/i18n';
import { useCanvasStore } from '../store.js';
import { useServerStore } from '../../server/store.js';
import { closeExportPanel } from '../artifact/exportPanelState.js';
import { studio } from '../../bridge.js';
import './frame.css';

/** The cover's ask: the frame goes along selected, and the chat opens to show it land. */
export interface RecoveryAskRequest {
  text: string;
  context?: string;
}

export function useRecoveryAsk(frameId: string): { ask: (request: RecoveryAskRequest) => void; sending: boolean; failed: boolean } {
  const inFlight = useRef(false);
  const [sending, setSending] = useState(false);
  const [failed, setFailed] = useState(false);

  const send = async (request: RecoveryAskRequest): Promise<void> => {
    if (inFlight.current) return;
    inFlight.current = true;
    setSending(true);
    setFailed(false);
    closeExportPanel();
    useCanvasStore.setState((state) => ({
      hiddenRails: { ...state.hiddenRails, right: false },
      previewRails: { ...state.previewRails, right: true },
      chromeHidden: false,
    }));
    studio().telemetryEvent({ event: 'preview_recovery_pressed', properties: { action: 'ask-agent' } });
    try {
      const result = await submitChatPrompt({
        text: request.text,
        ...(request.context === undefined ? {} : { context: request.context }),
        frames: { selectedFrameIds: [frameId], frameName: (id) => useCanvasStore.getState().doc?.nodes[id]?.name },
        elementSelections: [],
        images: [],
        skills: [],
        artifacts: [],
      });
      setFailed(result.outcome !== 'accepted');
    } catch {
      setFailed(true);
    } finally {
      inFlight.current = false;
      setSending(false);
    }
  };

  return { ask: (request) => { void send(request); }, sending, failed };
}

export function FrameRecovery({ frameId, url, detail, note, title, onRestart, scale = 1, showsActions = true, isSelected = false, hasAgent = true }: {
  frameId: string;
  /** False in a Project shown in place (ONL-3462). */
  hasAgent?: boolean;
  url: string;
  detail: string;
  note?: string | undefined;
  title?: string;
  onRestart: () => void;
  scale?: number;
  showsActions?: boolean;
  isSelected?: boolean;
}): React.JSX.Element {
  const canAsk = useAgentStore(canSubmitPrompt);
  const restarting = useServerStore((state) => state.pending);
  const { ask, sending, failed } = useRecoveryAsk(frameId);

  return <FrameRecoverySurface hasAgent={hasAgent} showsActions={showsActions} isSelected={isSelected} title={title} note={note} scale={scale} canAsk={canAsk} sending={sending} restarting={restarting} failed={failed} onAsk={() => ask({ text: t('frame.recovery.prompt', { url, reason: detail }) })} onRestart={() => {
    studio().telemetryEvent({ event: 'preview_recovery_pressed', properties: { action: 'restart' } });
    onRestart();
  }} />;
}

export function FrameRecoverySurface({ hasAgent = true, showsActions = true, isSelected = false, note, title, scale = 1, canAsk = true, sending = false, restarting = false, failed = false, onAsk, onRestart }: {
  hasAgent?: boolean;
  note?: string | undefined;
  title?: string | undefined;
  scale?: number;
  canAsk?: boolean;
  sending?: boolean;
  restarting?: boolean;
  failed?: boolean;
  onAsk: () => void;
  onRestart: () => void;
  showsActions?: boolean;
  isSelected?: boolean;
}): React.JSX.Element {
  return (
    <div className="frame-failure-cover" style={{ position: 'absolute', inset: 0, overflow: 'hidden', pointerEvents: 'none' }} data-testid="frame-recovery">
      <div className="frame-failure frame-failure-recovery" style={{ width: `${String(100 / scale)}%`, height: `${String(100 / scale)}%`, transform: `scale(${String(scale)})` }}>
        <VStack gap={3} align="center" className="frame-failure-card">
          <span className="frame-failure-glyph"><Icon icon={WindowGlyph} /></span>
          <Text type="label" color="secondary" justify="center" className="frame-failure-title">{title ?? t('frame.covers.nothing.title')}</Text>
          {note !== undefined && <Text type="supporting" color="secondary" justify="center" className="frame-failure-detail">{note}</Text>}
          <VStack gap={2} align="center" className={`frame-failure-action nodrag nopan${showsActions ? '' : ' frame-failure-action-idle'}${isSelected ? ' frame-failure-action-selected' : ''}`} style={{ pointerEvents: 'auto' }} onClick={(event) => event.stopPropagation()} onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') event.stopPropagation(); }}>
            {hasAgent && <Button size="sm" variant="outline" label={t('frame.recovery.ask')} isDisabled={!canAsk || sending} onClick={onAsk} />}
            <Button size="sm" variant="outline" label={t(restarting ? 'canvas.run.starting' : 'frame.recovery.restart')} isDisabled={restarting} onClick={onRestart} />
          </VStack>
          {hasAgent && showsActions && (failed || !canAsk) && <Text type="supporting" color="secondary" justify="center" role="alert">{t(failed ? 'frame.recovery.sendFailed' : 'frame.recovery.agentUnavailable')}</Text>}
        </VStack>
      </div>
    </div>
  );
}
