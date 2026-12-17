import { useContext, useEffect, useRef, useState } from 'react';
import { Button } from '@astryxdesign/core/Button';
import { Icon } from '@astryxdesign/core/Icon';
import { IconButton } from '@astryxdesign/core/IconButton';
import { VStack, HStack } from '@astryxdesign/core/Layout';
import { Switch } from '@astryxdesign/core/Switch';
import { Spinner } from '@astryxdesign/core/Spinner';
import { Text } from '@astryxdesign/core/Text';
import { shareCommands, shareLink, type CanvasShareView, type ShareCommand, type ShareFinding, type ShareIssue, type ShareSnapshot } from '@studio/events';
import { t } from '@studio/i18n';
import { studio } from '../../bridge.js';
import { useOnlookState } from '../../app/onlookState.js';
import { useLatestRef } from '../../useLatestRef.js';
import { ShareSignIn } from '../../app/shareSignIn.js';
import { ChevronDownIcon, OpenExternalIcon, ReloadIcon, ShareAudienceIcon, ShareChatIcon, ShareLinkIcon } from '../../icons/glyphs.js';
import './sharePanel.css';

export function useCanvasShareEnabled(): boolean {
  const { state } = useOnlookState();
  const signIn = useContext(ShareSignIn);
  return state?.shareEnabled === true && (state.session === 'signed-in' || (state.session === 'signed-out' && state.sessionEnded !== true && signIn !== null));
}

const PHASE_KEYS = {
  'not-shared': 'canvas.share.notShared', 'signing-in': 'canvas.share.signingIn', checking: 'canvas.share.checking',
  'needs-review': 'canvas.share.needsReview', publishing: 'canvas.share.publishing', shared: 'canvas.share.shared',
  updating: 'canvas.share.updating', failed: 'canvas.share.failed', 'taking-down': 'canvas.share.takingDown',
  'taken-down': 'canvas.share.takenDown', disabled: 'canvas.share.disabled',
} as const satisfies Record<ShareSnapshot['phase'], string>;

const COMMAND_KEYS = {
  share: 'canvas.menu.share', recheck: 'canvas.share.checking', cancel: 'canvas.share.cancel', retry: 'canvas.share.retry',
  dismiss: 'canvas.share.dismiss', update: 'canvas.share.update', stop: 'canvas.share.stop', 'share-again': 'canvas.share.again',
} as const satisfies Record<ShareCommand, string>;

const FINDING_KEYS = {
  'visible-frame-data': 'canvas.share.visibleData', 'machine-path': 'canvas.share.machinePath',
  'local-address': 'canvas.share.localAddress', 'credential-like': 'canvas.share.credentials',
} as const satisfies Record<ShareFinding, string>;

const ISSUE_KEYS = {
  capture: 'canvas.share.captureFailed', publish: 'canvas.share.publishFailed', update: 'canvas.share.updateFailed', stop: 'canvas.share.stopFailed',
} as const satisfies Record<ShareIssue, string>;

export function SharePanelSurface({ snapshot, isFrame = false, outOfDate, pending, copied, fixing = false, detailsInitiallyOpen = false, command, fix, viewChat = fix }: {
  isFrame?: boolean;
  snapshot: ShareSnapshot; outOfDate: boolean; pending: boolean; copied: boolean; command(value: ShareCommand | 'copy'): void;
  fixing?: boolean;
  detailsInitiallyOpen?: boolean;
  fix(): void;
  viewChat?(): void;
}): React.JSX.Element {
  const [detailsOpen, setDetailsOpen] = useState(detailsInitiallyOpen);
  const issue = snapshot.phase === 'failed' || snapshot.phase === 'shared' ? snapshot.issue : undefined;
  const toggle = shareCommands(snapshot.phase).find(value => value === 'share' || value === 'share-again' || value === 'stop' || value === 'cancel' || value === 'dismiss');
  const checked = snapshot.phase !== 'not-shared' && snapshot.phase !== 'taken-down' && snapshot.phase !== 'disabled';
  const moving = snapshot.phase === 'checking' || snapshot.phase === 'publishing' || snapshot.phase === 'updating' || snapshot.phase === 'taking-down';
  const link = shareLink(snapshot);
  const status = fixing ? t('canvas.share.fixing') : issue ? t('canvas.share.failed') : snapshot.phase === 'needs-review' ? t(snapshot.findings.length === 1 ? 'canvas.share.oneIssue' : 'canvas.share.issues', { count: snapshot.findings.length })
    : snapshot.phase === 'shared' && outOfDate ? t('canvas.share.outOfDate') : t(PHASE_KEYS[snapshot.phase]);
  const tone = issue ? 'error' : snapshot.phase === 'needs-review' || outOfDate ? 'warning' : snapshot.phase === 'shared' ? 'success' : 'neutral';
  const copy = link && <Button size="sm" icon={<Icon icon={ShareLinkIcon} size="sm" color="inherit" />} variant={snapshot.phase === 'shared' && !outOfDate && !issue ? 'primary' : 'secondary'} label={t(copied ? 'canvas.share.copied' : 'canvas.share.copy')} onClick={() => command('copy')} />;
  return <VStack gap={2} data-testid="canvas-share-panel">
    <HStack justify="between" align="center" style={{ minHeight: 44 }}>
      <Text>{t('canvas.share.link')}</Text>
      <Switch label={t('canvas.share.link')} isLabelHidden value={checked} isDisabled={pending || toggle === undefined}
        onChange={() => { if (toggle !== undefined) command(toggle); }} />
    </HStack>
    {isFrame && !checked && snapshot.phase !== 'disabled' && <Text size="sm" color="secondary">{t('canvas.share.visibleData')}</Text>}
    {checked && <HStack gap={2} align="center" className="canvas-share-audience">
      <Icon icon={ShareAudienceIcon} size="sm" color="secondary" />
      <Text size="sm" color="secondary" style={{ flex: 1 }}>{t('canvas.share.audience')}</Text>
      <Icon icon={ChevronDownIcon} size="sm" color="secondary" />
    </HStack>}
    {checked && <VStack gap={0} className="canvas-share-card">
      <div className="canvas-share-url">
        {link ? <HStack align="center" justify="between"><Text size="sm" data-testid="canvas-share-url" color="secondary" style={{ overflowWrap: 'anywhere', userSelect: 'text' }}>{link.url.slice('https://'.length)}</Text>
          <IconButton label={t('canvas.share.open')} size="sm" variant="ghost" icon={<Icon icon={OpenExternalIcon} size="sm" color="inherit" />} onClick={() => { window.open(link.url, '_blank', 'noopener'); }} />
        </HStack>
          : moving ? <span aria-hidden="true" className="canvas-share-progress" /> : <Text size="sm" color="secondary">{t('canvas.share.noLink')}</Text>}
      </div>
      <HStack justify="between" align="center" className="canvas-share-strip">
        <HStack gap={2} align="center">
          <span className="canvas-share-dot" data-tone={tone} aria-hidden="true" />
          <Text size="sm" role="status" data-testid="canvas-share-phase">{status}</Text>
        </HStack>
        {!fixing && (snapshot.phase === 'needs-review' || issue !== undefined) && <Button variant="ghost" size="sm" label={t(detailsOpen ? 'canvas.share.hide' : 'canvas.share.details')}
          aria-expanded={detailsOpen} onClick={() => setDetailsOpen(!detailsOpen)} />}
      </HStack>
      {!fixing && detailsOpen && snapshot.phase === 'needs-review' && <ul className="canvas-share-findings">
        {snapshot.findings.map(finding => <li key={finding}><Text size="sm" color="secondary">{t(FINDING_KEYS[finding])}</Text></li>)}
      </ul>}
      {detailsOpen && issue && <div className="canvas-share-findings"><Text size="sm" role="alert" color="secondary">{t(ISSUE_KEYS[issue])}</Text></div>}
    </VStack>}
    {snapshot.phase === 'disabled' && <Text size="sm" color="secondary">{t('canvas.share.disabledReason')}</Text>}
    <div className="canvas-share-actions">
      {copy}
      {moving && <Button icon={<Spinner size="sm" shade="subtle" />} label={t(PHASE_KEYS[snapshot.phase])} size="sm" isDisabled />}
      {snapshot.phase === 'needs-review' && <Button icon={<Icon icon={ShareChatIcon} size="sm" color="inherit" />} label={t(fixing ? 'canvas.share.viewChat' : 'canvas.share.fixInChat')} size="sm" variant={fixing ? 'secondary' : 'primary'} isDisabled={!fixing && pending} onClick={fixing ? viewChat : fix} />}
      {(snapshot.phase === 'failed' || snapshot.phase === 'shared' && issue) && <Button icon={<Icon icon={ReloadIcon} size="sm" color="inherit" />} label={t(COMMAND_KEYS.retry)} size="sm" variant="outline" isDisabled={pending} onClick={() => command(snapshot.phase === 'shared' ? issue === 'stop' ? 'stop' : 'update' : 'retry')} />}
      {snapshot.phase === 'shared' && !issue && outOfDate && <Button icon={<Icon icon={ReloadIcon} size="sm" color="inherit" />} size="sm" variant="primary" label={t(COMMAND_KEYS.update)} isDisabled={pending} onClick={() => command('update')} />}
    </div>
  </VStack>;
}

export function SharePanel({ nodeId, isFrame, onViewChat, onFixDone, submitFix }: {
  nodeId: string; isFrame: boolean; onViewChat(): void; onFixDone(): void; submitFix(nodeId: string, text: string): Promise<boolean>;
}): React.JSX.Element {
  const request = useRef<string | null>(null);
  const [view, setView] = useState<CanvasShareView | null>(null);
  const [action, setAction] = useState<'ready' | 'sending' | 'copied'>('ready');
  const [fixPhase, setFixPhase] = useState<'idle' | 'submitting' | 'fixing'>('idle');
  const fixRun = useRef<{ phase: 'submitting'; text: string } | { phase: 'fixing'; turnId: string; sessionId: string; messageId?: string } | null>(null);
  const fixDone = useLatestRef(onFixDone);
  const [openAttempt, setOpenAttempt] = useState(0);
  const requestSignIn = useContext(ShareSignIn);
  useEffect(() => {
    const id = crypto.randomUUID();
    request.current = id;
    const bridge = studio();
    const unlisten = bridge.onCanvasShareState(next => {
      if (request.current !== next.requestId) return;
      if (next.retired) { setView(null); setAction('ready'); setFixPhase('idle'); setOpenAttempt(attempt => attempt + 1); }
      else setView(next);
    });
    const stopAgentEvents = bridge.onAgentEvent(event => {
      const fix = fixRun.current;
      if (request.current !== id || fix === null) return;
      if (fix.phase === 'submitting' && event.type === 'message.user' && event.text.split('\n\n').includes(fix.text)) {
        fixRun.current = { phase: 'fixing', turnId: event.turnId, sessionId: event.sessionId, messageId: event.messageId };
        setFixPhase('fixing');
      }
      if (fix.phase !== 'fixing' || event.sessionId !== fix.sessionId) return;
      const ended = event.type === 'turn.ended' && event.turnId === fix.turnId;
      const notDelivered = event.type === 'message.delivery' && event.messageId === fix.messageId && event.outcome !== 'delivered';
      if (ended || notDelivered) {
        fixRun.current = null;
        setFixPhase('idle');
        if (ended && !event.isError) {
          void bridge.canvasShareCommand({ requestId: id, command: 'recheck' }).catch(() => {}).finally(() => {
            if (request.current === id) fixDone.current();
          });
        } else fixDone.current();
      }
    });
    const fail = () => {
      if (request.current === id) setView({ requestId: id, nodeId, snapshot: { phase: 'failed', issue: 'publish' }, outOfDate: false });
    };
    void bridge.canvasShare({ nodeId, requestId: id }).then(next => {
      if (request.current !== id) return;
      if (!next) { fail(); return; }
      setView(current => current ?? next);
    }).catch(fail);
    return () => {
      request.current = null;
      fixRun.current = null;
      stopAgentEvents();
      unlisten();
      void bridge.canvasShareCommand({ requestId: id, command: 'close' }).catch(() => {});
    };
  }, [nodeId, openAttempt, fixDone]);

  const signInRequestId = view?.snapshot.phase === 'signing-in' ? view.requestId : undefined;
  useEffect(() => {
    if (!requestSignIn || !signInRequestId) return;
    return requestSignIn({
      signIn: method => studio().canvasShareSignIn({ requestId: signInRequestId, method }),
      cancel: () => { void studio().canvasShareCommand({ requestId: signInRequestId, command: 'cancel' }).catch(() => {}); },
    });
  }, [requestSignIn, signInRequestId]);

  const sharedRevision = view?.snapshot.phase === 'shared' ? view.snapshot.publishedRevision : null;
  useEffect(() => {
    const id = request.current;
    if (id === null || sharedRevision === null) return;
    let current = true;
    let reading = false;
    const refresh = async () => {
      if (!current || reading) return;
      reading = true;
      const outOfDate = await studio().canvasShareCommand({ requestId: id, command: 'refresh' }).catch(() => false);
      reading = false;
      if (!current) return;
      setView(previous => previous?.requestId === id && previous.snapshot.phase === 'shared' && previous.snapshot.publishedRevision === sharedRevision ? { ...previous, outOfDate } : previous);
    };
    const timer = setInterval(() => { void refresh(); }, 4000);
    void refresh();
    return () => { current = false; clearInterval(timer); };
  }, [sharedRevision]);

  const snapshot = view?.snapshot;
  return <SharePanelSurface snapshot={snapshot ?? { phase: 'not-shared' }} isFrame={isFrame} outOfDate={view?.outOfDate === true} pending={(action === 'sending' && snapshot?.phase !== 'signing-in') || fixPhase === 'submitting' || view === null} copied={action === 'copied'} fixing={fixPhase === 'fixing'} viewChat={onViewChat}
    fix={() => {
      const id = request.current;
      if (snapshot?.phase !== 'needs-review' || id === null || fixRun.current) return;
      const text = t('canvas.share.fixPrompt', { findings: snapshot.findings.map(finding => t(FINDING_KEYS[finding])).join(' ') });
      const run = { phase: 'submitting', text } as const;
      fixRun.current = run;
      setFixPhase('submitting');
      void submitFix(nodeId, text).then(accepted => {
        if (request.current !== id || fixRun.current !== run || accepted) return;
        fixRun.current = null;
        setFixPhase('idle');
        onViewChat();
      }).catch(() => {
        if (request.current === id && fixRun.current === run) {
          fixRun.current = null;
          setFixPhase('idle');
        }
      });
    }} command={value => {
    const id = request.current;
    if (id === null || (action === 'sending' && value !== 'cancel')) return;
    setAction('sending');
    void studio().canvasShareCommand({ requestId: id, command: value }).then(ok => {
      if (request.current !== id) return;
      setAction(ok && value === 'copy' ? 'copied' : 'ready');
      if (!ok && value === 'retry') { setView(null); setOpenAttempt(attempt => attempt + 1); }
    }).catch(() => { if (request.current === id) setAction('ready'); });
  }} />;
}
