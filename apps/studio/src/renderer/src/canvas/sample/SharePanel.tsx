import { useContext, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode, type Ref } from 'react';
import { AnimatePresence, domAnimation, LazyMotion, useIsPresent } from 'motion/react';
import * as m from 'motion/react-m';
import { Button } from '@astryxdesign/core/Button';
import { Icon } from '@astryxdesign/core/Icon';
import { IconButton } from '@astryxdesign/core/IconButton';
import { VStack, HStack } from '@astryxdesign/core/Layout';
import { Switch } from '@astryxdesign/core/Switch';
import { Spinner } from '@astryxdesign/core/Spinner';
import { Text } from '@astryxdesign/core/Text';
import { useToast } from '@astryxdesign/core/Toast';
import { FADE, ONE_LINE, useOverflows } from '@studio/chat-ui';
import { shareCommands, shareLink, type ShareCommand, type ShareFinding, type ShareIssue, type ShareSnapshot } from '@studio/events';
import { t } from '@studio/i18n';
import { studio } from '../../bridge.js';
import { useOnlookState } from '../../app/onlookState.js';
import { useLatestRef } from '../../useLatestRef.js';
import { ignoreRefusal } from '../../refusal.js';
import { ShareSignIn } from '../../app/shareSignIn.js';
import { OpenExternalIcon, ReloadIcon, ShareAudienceIcon, ShareChatIcon, ShareLinkIcon } from '../../icons/glyphs.js';
import { useCanvasStore } from '../store.js';
import { createShareController, pollWhileVisible, shareUrlCopies, shareUrlDragged, shareView, SHARE_POLL_MS, type SharePress, type ShareNotice, type ShareUrlPress } from './shareMachine.js';
import { shareMemory, shareSessionIdentity } from './shareMemory.js';
import { forgetShareHandoffFor, shareHandoffMemory } from './shareHandoff.js';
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

function ShareFade({ children, ref }: { children: ReactNode; ref?: Ref<HTMLDivElement> }): React.JSX.Element {
  const present = useIsPresent();
  return <m.div ref={ref} inert={!present} initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.16, ease: 'linear' }} className="canvas-share-fade">{children}</m.div>;
}

function ShareBody({ children, card = false }: { children: ReactNode; card?: boolean }): React.JSX.Element {
  const body = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const frame = body.current;
    const inner = content.current;
    if (frame === null || inner === null) return;
    const measure = () => {
      if (inner.getClientRects().length > 0) frame.style.blockSize = `${inner.offsetHeight}px`;
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(inner, { box: 'border-box' });
    return () => observer.disconnect();
  }, []);
  return <div ref={body} className={card ? 'canvas-share-body canvas-share-card' : 'canvas-share-body'}>
    <div ref={content} className={card ? 'canvas-share-card-content' : 'canvas-share-body-content'}>{children}</div>
  </div>;
}

export function shareUrlStyle(overflows: boolean): React.CSSProperties {
  return overflows ? { ...ONE_LINE, ...FADE } : ONE_LINE;
}

export function ShareLink({ url, interactive, copy }: { url: string; interactive: boolean; copy?: (() => void) | undefined }): React.JSX.Element {
  const shown = url.slice('https://'.length);
  const [line, overflows] = useOverflows<HTMLElement>(shown);
  const press = useRef<ShareUrlPress | null>(null);
  // The line stays text to a screen reader, which reads the URL out; the Copy link button is the named control (ONL-3776).
  const gesture = copy === undefined ? {} : {
    onPointerDown: (event: React.PointerEvent) => { press.current = { x: event.clientX, y: event.clientY, dragged: false }; },
    onPointerMove: (event: React.PointerEvent) => {
      const held = press.current;
      if (held !== null) held.dragged = shareUrlDragged(held, { x: event.clientX, y: event.clientY });
    },
    onClick: (event: React.MouseEvent) => {
      const held = press.current;
      press.current = null;
      const selection = document.getSelection();
      if (event.detail <= 1 && shareUrlCopies(held, selection !== null && !selection.isCollapsed)) copy();
    },
  };
  return <div className="canvas-share-link">
    <Text ref={line} display="block" size="sm" color="secondary" data-testid="canvas-share-url" {...gesture}
      className={copy === undefined ? 'canvas-share-link-text studio-selectable' : 'canvas-share-link-text studio-selectable canvas-share-link-copies'}
      style={shareUrlStyle(overflows)}>{shown}</Text>
    <IconButton label={t('canvas.share.open')} size="sm" variant="ghost" isDisabled={!interactive} className="canvas-share-open"
      icon={<Icon icon={OpenExternalIcon} size="sm" color="inherit" />} onClick={() => { window.open(url, '_blank', 'noopener'); }} />
  </div>;
}

export function SharePanelSurface({ snapshot, isFrame = false, outOfDate, pending, copied, copies = true, fixing = false, detailsInitiallyOpen = false, interactive = true, stopping = false, turningOn = false, notice = null, command, fix, viewChat = fix }: {
  isFrame?: boolean;
  snapshot: ShareSnapshot | undefined; outOfDate: boolean; pending: boolean; copied: boolean; command(value: SharePress): void;
  copies?: boolean;
  fixing?: boolean;
  detailsInitiallyOpen?: boolean;
  interactive?: boolean;
  stopping?: boolean;
  turningOn?: boolean;
  notice?: ShareNotice | null;
  fix(): void;
  viewChat?(): void;
}): React.JSX.Element {
  const [detailsOpen, setDetailsOpen] = useState(detailsInitiallyOpen);
  const issue = snapshot !== undefined && (snapshot.phase === 'failed' || snapshot.phase === 'shared') ? snapshot.issue : undefined;
  const toggle = snapshot === undefined ? undefined : shareCommands(snapshot.phase).find(value => value === 'share' || value === 'share-again' || value === 'stop' || value === 'cancel' || value === 'dismiss');
  const checked = turningOn || (snapshot !== undefined && snapshot.phase !== 'not-shared' && snapshot.phase !== 'taking-down' && snapshot.phase !== 'taken-down' && snapshot.phase !== 'disabled');
  const moving = snapshot?.phase === 'checking' || snapshot?.phase === 'publishing' || snapshot?.phase === 'updating';
  const link = snapshot === undefined ? undefined : shareLink(snapshot);
  const usable = interactive && !pending;
  const copyable = interactive && copies;
  const reviewing = snapshot?.phase === 'needs-review' && snapshot.findings.length > 0 ? snapshot.findings : undefined;
  const stillShared = notice === 'still-shared' || issue === 'stop';
  const status = !interactive || snapshot === undefined ? t('canvas.share.checking') : fixing ? t('canvas.share.fixing')
    : stillShared ? t(ISSUE_KEYS.stop) : issue ? t('canvas.share.failed')
      : reviewing ? t(reviewing.length === 1 ? 'canvas.share.oneIssue' : 'canvas.share.issues', { count: reviewing.length })
        : snapshot.phase === 'shared' && outOfDate ? t('canvas.share.outOfDate') : t(PHASE_KEYS[snapshot.phase]);
  const tone = !interactive ? 'neutral' : stillShared ? 'success' : issue ? 'error'
    : reviewing !== undefined || outOfDate ? 'warning' : snapshot?.phase === 'shared' ? 'success' : 'neutral';
  const switchCommand: SharePress | undefined = stopping ? checked ? 'stop' : 'resume' : toggle;
  const retry: ShareCommand | undefined = snapshot?.phase === 'failed' ? 'retry'
    : snapshot?.phase === 'shared' && issue !== undefined ? issue === 'stop' ? 'stop' : 'update' : undefined;
  const details = !fixing && (reviewing !== undefined || (issue !== undefined && issue !== 'stop'));
  const copy = link && <Button size="sm" icon={<Icon icon={ShareLinkIcon} size="sm" color="inherit" />} variant={snapshot?.phase === 'shared' && !outOfDate && issue === undefined ? 'primary' : 'secondary'} label={t(copied ? 'canvas.share.copied' : 'canvas.share.copy')} isDisabled={!copyable} onClick={() => command('copy')} />;
  const announcement = snapshot === undefined || snapshot.phase === 'taking-down' ? ''
    : snapshot.phase === 'disabled' ? t('canvas.share.disabledReason') : status;
  const showFrameNote = isFrame && snapshot !== undefined && !checked && snapshot.phase !== 'disabled';
  const showActions = link !== undefined || moving || reviewing !== undefined || snapshot?.phase === 'failed';
  return <VStack gap={0} data-testid="canvas-share-panel">
    <span role="status" className="canvas-share-announcement">{announcement}</span>
    <HStack justify="between" align="center" style={{ minHeight: 44 }}>
      <Text>{t('canvas.share.link')}</Text>
      {/* The hidden label still takes the container's gap, so it goes before the track and the painted edge lands on the card's (ONL-3776). */}
      <Switch label={t('canvas.share.link')} isLabelHidden labelPosition="start" value={checked} isDisabled={switchCommand === undefined || (!stopping && !usable)}
        onChange={() => { if (switchCommand !== undefined) command(switchCommand); }} />
    </HStack>
    <LazyMotion features={domAnimation} strict><ShareBody>
    <AnimatePresence initial={false} mode="popLayout">
    {showFrameNote && <ShareFade key="frame-note"><Text size="sm" color="secondary">{t('canvas.share.visibleData')}</Text></ShareFade>}
    {checked && <ShareFade key="link-card"><VStack gap={2}><HStack gap={2} align="center" className="canvas-share-audience">
      <Icon icon={ShareAudienceIcon} size="sm" color="secondary" />
      <Text size="sm" color="secondary" style={{ flex: 1 }}>{t('canvas.share.audience')}</Text>
    </HStack>
    <ShareBody card>
      {/* A row with nothing to put in it reads as an empty field, so it goes rather than stands open (ONL-3776). */}
      {(link !== undefined || moving || !stillShared) && <div className="canvas-share-url">
        <AnimatePresence initial={false} mode="popLayout">
        {link ? <ShareFade key={link.url}><ShareLink url={link.url} interactive={interactive} copy={copyable ? () => command('copy-url') : undefined} /></ShareFade>
          : moving ? <ShareFade key="progress"><span aria-hidden="true" className="canvas-share-progress" /></ShareFade>
          : <ShareFade key="no-link"><Text size="sm" color="secondary">{t('canvas.share.noLink')}</Text></ShareFade>}
        </AnimatePresence>
      </div>}
      <HStack justify="between" align="center" className="canvas-share-strip">
        <AnimatePresence initial={false} mode="popLayout">
        <ShareFade key={`${tone}:${status}`}>
        <HStack gap={2} align="center">
          <span className="canvas-share-dot" data-tone={tone} aria-hidden="true" />
          <Text size="sm" aria-hidden="true" data-testid="canvas-share-phase">{status}</Text>
        </HStack>
        </ShareFade>
        {details && <ShareFade key="details-toggle"><Button variant="ghost" size="sm" label={t(detailsOpen ? 'canvas.share.hide' : 'canvas.share.details')}
          aria-expanded={detailsOpen} onClick={() => setDetailsOpen(open => !open)} /></ShareFade>}
        </AnimatePresence>
      </HStack>
      <AnimatePresence initial={false} mode="popLayout">
      {details && detailsOpen && reviewing !== undefined && <ShareFade key={reviewing.join(':')}><ul className="canvas-share-findings">
        {reviewing.map(finding => <li key={finding}><Text size="sm" color="secondary">{t(FINDING_KEYS[finding])}</Text></li>)}
      </ul></ShareFade>}
      {details && detailsOpen && issue !== undefined && <ShareFade key={issue}><div className="canvas-share-findings"><Text size="sm" role="alert" color="secondary">{t(ISSUE_KEYS[issue])}</Text></div></ShareFade>}
      </AnimatePresence>
    </ShareBody></VStack></ShareFade>}
    {snapshot?.phase === 'disabled' && <ShareFade key="disabled"><Text size="sm" color="secondary">{t('canvas.share.disabledReason')}</Text></ShareFade>}
    {showActions && <ShareFade key="actions"><div className="canvas-share-actions"><AnimatePresence initial={false} mode="popLayout">
      {copy && <ShareFade key="copy">{copy}</ShareFade>}
      {moving && snapshot !== undefined && <ShareFade key={snapshot.phase}><Button icon={<Spinner size="sm" shade="subtle" />} label={t(PHASE_KEYS[snapshot.phase])} size="sm" isDisabled /></ShareFade>}
      {reviewing !== undefined && <ShareFade key={fixing ? 'view-chat' : 'fix'}><Button icon={<Icon icon={ShareChatIcon} size="sm" color="inherit" />} label={t(fixing ? 'canvas.share.viewChat' : 'canvas.share.fixInChat')} size="sm" variant={fixing ? 'secondary' : 'primary'} isDisabled={!fixing && !usable} onClick={fixing ? viewChat : fix} /></ShareFade>}
      {retry !== undefined && <ShareFade key="retry"><Button icon={<Icon icon={ReloadIcon} size="sm" color="inherit" />} label={t(COMMAND_KEYS.retry)} size="sm" variant="outline" isDisabled={!usable} onClick={() => command(retry)} /></ShareFade>}
      {snapshot?.phase === 'shared' && issue === undefined && outOfDate && <ShareFade key="update"><Button icon={<Icon icon={ReloadIcon} size="sm" color="inherit" />} size="sm" variant="primary" label={t(COMMAND_KEYS.update)} isDisabled={!usable} onClick={() => command('update')} /></ShareFade>}
    </AnimatePresence></div></ShareFade>}
    </AnimatePresence>
    </ShareBody></LazyMotion>
  </VStack>;
}

export function SharePanel({ nodeId, isFrame, onViewChat, onFixDone, submitFix }: {
  nodeId: string; isFrame: boolean; onViewChat(): void; onFixDone(): void; submitFix(nodeId: string, text: string): Promise<boolean>;
}): React.JSX.Element {
  const { state } = useOnlookState();
  const docId = useCanvasStore(canvas => canvas.doc?.docId ?? '');
  const session = shareSessionIdentity(state);
  const requestSignIn = useContext(ShareSignIn);
  const showToast = useToast();
  const latest = useLatestRef({ onViewChat, onFixDone, submitFix, docId, session, showToast });
  const [controller] = useState(() => createShareController({
    key: () => ({ docId: latest.current.docId, nodeId, session: latest.current.session }),
    memory: shareHandoffMemory(shareMemory),
    runner: {
      requestId: () => crypto.randomUUID(),
      open: request => studio().canvasShare(request),
      command: request => studio().canvasShareCommand(request),
      onState: listener => studio().onCanvasShareState(listener),
      onAgentEvent: listener => studio().onAgentEvent(listener),
      submitFix: text => latest.current.submitFix(nodeId, text),
    },
    fixPrompt: findings => t('canvas.share.fixPrompt', { findings: findings.map(finding => t(FINDING_KEYS[finding])).join(' ') }),
    onFixDone: () => latest.current.onFixDone(),
    onViewChat: () => latest.current.onViewChat(),
    onUrlCopied: () => { latest.current.showToast({ body: t('canvas.share.copied'), type: 'info', uniqueID: 'canvas-share-copied' }); },
  }));
  const machine = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
  const view = shareView(machine);
  useEffect(() => controller.start(), [controller]);
  /** The seed is read, not consumed, so the panel it was left for drops it once that panel is the one on screen (ONL-3776). */
  useEffect(() => { forgetShareHandoffFor({ docId: latest.current.docId, nodeId }); }, [latest, nodeId]);

  const superseded = machine.phase === 'superseded';
  useEffect(() => {
    if (superseded) controller.reopen();
  }, [controller, superseded]);

  const signInRequestId = view.snapshot?.phase === 'signing-in' ? machine.requestId : undefined;
  useEffect(() => {
    if (!requestSignIn || !signInRequestId) return;
    return requestSignIn({
      signIn: method => studio().canvasShareSignIn({ requestId: signInRequestId, method }),
      cancel: () => { void studio().canvasShareCommand({ requestId: signInRequestId, command: 'cancel' }).catch(ignoreRefusal('canvas-share', 'sign-in cancel')); },
    });
  }, [requestSignIn, signInRequestId]);

  const sharedRevision = machine.phase === 'settled' && machine.snapshot.phase === 'shared' ? machine.snapshot.publishedRevision : null;
  useEffect(() => sharedRevision === null ? undefined : pollWhileVisible(() => { void controller.refresh(); }, SHARE_POLL_MS), [controller, sharedRevision]);

  return <SharePanelSurface {...view} isFrame={isFrame} viewChat={onViewChat}
    fix={() => controller.fix()} command={press => { void controller.command(press); }} />;
}
