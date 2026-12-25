import { useCallback, useEffect, useRef, useState } from 'react';
import { Button } from '@astryxdesign/core/Button';
import { usePopover } from '@astryxdesign/core/Popover';
import type { CanvasLinkProblem, CanvasLinkRequest, CanvasLinkStatus } from '@studio/events';
import { t, type StringKey } from '@studio/i18n';
import { studio } from '../../bridge.js';
import { GlyphShare } from '../../icons/glyphs.js';
import { CANVAS_TOOLBAR } from '../../layout.js';
import { ignoreRefusal } from '../../refusal.js';
import { useCanvasStore } from '../store.js';
import './canvasLink.css';

const GLYPH = 20;

const PROBLEMS: Record<CanvasLinkProblem, StringKey> = {
  'no-frames': 'canvas.link.noFrames',
  'no-cloudflared': 'canvas.link.noCloudflared',
  failed: 'canvas.link.failed',
};

/** What the card under the button says and offers, for one state of the link. */
function CanvasLinkCard({
  status,
  isCopied = false,
  isAdding = false,
  onRequest,
}: {
  status: CanvasLinkStatus;
  isCopied?: boolean;
  isAdding?: boolean;
  onRequest: (request: CanvasLinkRequest) => void;
}): React.JSX.Element {
  const [pasted, setPasted] = useState('');
  const refused = status.added !== undefined && 'problem' in status.added ? status.added.problem : undefined;
  const refusal = refused !== undefined && <p data-problem={refused} role="alert">{t(refused === 'bad-link' ? 'canvas.link.badLink' : 'canvas.link.unreachable')}</p>;
  if (status.incoming !== undefined) {
    const link = status.incoming;
    return (
      <div className="canvas-link-card" data-testid="canvas-link-card" data-phase="incoming">
        <div className="canvas-link-head"><strong>{t('canvas.link.incomingTitle')}</strong></div>
        <p>{t('canvas.link.incomingDetail', { host: link.replace('https://', '') })}</p>
        {refusal}
        <div className="canvas-link-actions">
          <Button variant="primary" size="sm" label={t('canvas.link.add')} isDisabled={isAdding} onClick={() => onRequest({ add: link })} data-testid="canvas-link-accept" />
          <Button variant="secondary" size="sm" label={t('canvas.link.notNow')} onClick={() => onRequest('dismiss')} data-testid="canvas-link-dismiss" />
        </div>
      </div>
    );
  }
  const problem = status.phase === 'off' ? status.problem : undefined;
  return (
    <div className="canvas-link-card" data-testid="canvas-link-card" data-phase={status.phase}>
      <div className="canvas-link-head">
        <strong>{t('canvas.link.title')}</strong>
        {status.phase !== 'off' && (
          <output className="canvas-link-state">
            {t(status.phase === 'live' ? 'canvas.link.live' : 'canvas.link.connecting')}
          </output>
        )}
      </div>
      {status.phase === 'off' && (
        <>
          <p data-problem={problem}>{t(problem === undefined ? 'canvas.link.consent' : PROBLEMS[problem])}</p>
          <Button variant="primary" size="sm" label={t(problem === undefined ? 'canvas.link.create' : 'canvas.link.tryAgain')} onClick={() => onRequest('start')} data-testid="canvas-link-start" />
        </>
      )}
      {status.phase === 'starting' && (
        <>
          <p>{t('canvas.link.wait')}</p>
          <Button variant="secondary" size="sm" label={t('canvas.link.cancel')} onClick={() => onRequest('stop')} data-testid="canvas-link-cancel" />
        </>
      )}
      {status.phase === 'live' && (
        <>
          {!status.isHere && <p>{t('canvas.link.elsewhere')}</p>}
          <div className="canvas-link-url">{status.url.replace('https://', '')}</div>
          <div className="canvas-link-actions">
            <Button variant="primary" size="sm" label={t(isCopied ? 'canvas.link.copied' : 'canvas.link.copy')} onClick={() => onRequest('copy')} data-testid="canvas-link-copy" />
            <Button variant="secondary" size="sm" label={t('canvas.link.stop')} onClick={() => onRequest('stop')} data-testid="canvas-link-stop" />
          </div>
        </>
      )}
      <form
        className="canvas-link-paste"
        onSubmit={(event) => {
          event.preventDefault();
          if (pasted.trim() !== '') onRequest({ add: pasted });
        }}
      >
        <input aria-label={t('canvas.link.pasteLabel')} placeholder={t('canvas.link.pastePlaceholder')} value={pasted} onChange={(event) => setPasted(event.target.value)} data-testid="canvas-link-paste" />
        <Button type="submit" variant="secondary" size="sm" label={t('canvas.link.add')} isDisabled={isAdding || pasted.trim() === ''} />
      </form>
      {refusal}
    </div>
  );
}

/** The toolbar's Share button: an icon that opens out to its name, with the link's card above it. */
export function CanvasLinkControl(): React.JSX.Element {
  const [status, setStatus] = useState<CanvasLinkStatus>({ phase: 'off' });
  const [isCopied, setCopied] = useState(false);
  const [isAdding, setAdding] = useState(false);
  const { triggerRef, triggerProps, isOpen, show, hide, toggle, render } = usePopover({
    dialogLabel: t('canvas.link.title'),
    isModal: false,
    hasCloseButton: false,
    hasAutoFocus: false,
    hasSurface: false,
    onHide: () => setCopied(false),
  });

  const request = useCallback((ask: CanvasLinkRequest): Promise<CanvasLinkStatus | void> => {
    if (ask === 'start') setStatus({ phase: 'starting' });
    const isAdd = typeof ask === 'object';
    if (isAdd) setAdding(true);
    return studio()
      .canvasLink(ask)
      .then((next) => {
        // A plain refresh must not wipe why the last link was refused.
        setStatus((last) => (ask === 'status' && last.added !== undefined && last.incoming === next.incoming ? { ...next, added: last.added } : next));
        setCopied(ask === 'copy' && next.phase === 'live');
        if (next.added !== undefined && 'pageId' in next.added) useCanvasStore.getState().setCurrentPage(next.added.pageId, 'link');
        return next;
      })
      .catch(ignoreRefusal('canvas-link', 'canvasLink'))
      .finally(() => {
        if (isAdd) setAdding(false);
      });
  }, []);

  // Also asked on every open: the link is the app's, and another Tab may have changed it.
  useEffect(() => {
    void request('status');
    return studio().onCanvasLinkChanged(() => void request('status'));
  }, [request]);

  // A link that arrived from a browser asks its question without a press, once: clicking away keeps it closed.
  const asked = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (status.incoming !== undefined && status.incoming !== asked.current) show();
    asked.current = status.incoming;
  }, [status.incoming, show]);

  // Adding closes the card, so the page it landed on is in view.
  const answer = (ask: CanvasLinkRequest): void => {
    if (ask === 'dismiss') hide();
    void request(ask).then((next) => {
      if (next?.added !== undefined && 'pageId' in next.added) hide();
    });
  };

  return (
    <>
      <Button
        ref={triggerRef}
        {...triggerProps}
        variant="ghost"
        size="lg"
        label={t('canvas.link.share')}
        onClick={() => {
          if (!isOpen) void request('status');
          toggle();
        }}
        className="canvas-link-button"
        data-testid="canvas-link"
        data-phase={status.phase}
        style={{ height: CANVAS_TOOLBAR.controlHeight, paddingInline: (CANVAS_TOOLBAR.controlHeight - GLYPH) / 2 }}
      >
        <span className="canvas-link-face" data-open={isOpen}>
          <GlyphShare size={GLYPH} />
          <span className="canvas-link-reveal">
            <span className="canvas-link-name">{t('canvas.link.share')}</span>
          </span>
        </span>
      </Button>
      {render(<CanvasLinkCard status={status} isCopied={isCopied} isAdding={isAdding} onRequest={answer} />, { placement: 'above', alignment: 'center' })}
    </>
  );
}
