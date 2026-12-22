import { Fragment, useId, useLayoutEffect, useReducer, useRef, useState } from 'react';
import { observeResize, unobserveResize } from '@astryxdesign/core/utils';
import { Item } from '@astryxdesign/core/Item';
import { Spinner } from '@astryxdesign/core/Spinner';
import { Icon } from '@astryxdesign/core/Icon';
import { CheckIcon, ForwardIcon, OpenExternalIcon } from '../../icons/glyphs.js';
import { Tooltip } from '@astryxdesign/core/Tooltip';
import { useListFocus } from '@astryxdesign/core/hooks';
import { COMMAND_PREVIEW_STYLE, ShimmerText } from '@studio/chat-ui';
import { connectorRowAction, type AgentConnector, type ConnectorInventory, type ConnectorState, type FeaturedConnector, type HarnessId, type ProjectConnectorApproval } from '@studio/events';
import { t, type StringKey } from '@studio/i18n';
import { MENU_PANEL } from '../../menu/surface.js';
import { MenuHeading } from '../../menu/composerMenuRow.js';
import { ConnectorMark } from './marks.js';
import { connectorRows } from './model.js';
import { useExpandMotion } from './useExpandMotion.js';
import { projectDefinition, projectDetailsTransition } from './projectDefinition.js';
import './connectors.css';

const STATE_KEYS: Record<ConnectorState, StringKey> = {
  connected: 'chat.connectors.state.connected', starting: 'chat.connectors.state.starting', 'needs-sign-in': 'chat.connectors.state.needsSignIn', failed: 'chat.connectors.state.failed', off: 'chat.connectors.state.off',
  adding: 'chat.connectors.state.adding', 'awaiting-sign-in': 'chat.connectors.state.awaitingSignIn', 'sign-in-failed': 'chat.connectors.state.failed',
};

const AGENT_KEYS: Record<HarnessId, StringKey> = { claude: 'agent.name.claude', codex: 'agent.name.codex' };

/** Every right-hand label and action in this menu reads at one size, so a new one cannot ship microscopic (ONL-3181). */
const DETAIL_TEXT: React.CSSProperties = { fontSize: 'var(--text-supporting-size)', lineHeight: 'var(--text-supporting-leading)' };

/** `.composer-menu-item` maps primary ink to secondary, so names set on-dark outright (ONL-3193). */
const NAME: React.CSSProperties = { display: 'block', color: 'var(--color-on-dark)', fontSize: 'var(--text-supporting-size)' };

const QUIET = 'var(--color-text-disabled)';
/** A long tool name fades rather than widening the menu, so it opens at one width wherever it is (ONL-3193). */
export const CONNECTORS_MENU_WIDTH = 256;
export const CONNECTORS_MENU_EXIT_MS = 165;
const GRAY = 'var(--color-text-gray)';

const FEATURED_KEYS: Record<FeaturedConnector, StringKey> = { figma: 'chat.connectors.figma', mobbin: 'chat.connectors.mobbin' };

/** The name the row shows: a featured row is labelled by the tool, not by the account's own `claude.ai Mobbin` server name (ONL-3181). */
function rowName(server: AgentConnector): string {
  return server.featured === undefined ? server.name : t(FEATURED_KEYS[server.featured]);
}

/** Words cut at their box fade out at the end instead of taking an ellipsis (ONL-3193). */
function Fading({ children, style, ...rest }: { children: React.ReactNode; style?: React.CSSProperties; 'data-testid'?: string; 'aria-hidden'?: true }): React.JSX.Element {
  const ref = useRef<HTMLSpanElement>(null);
  const [overflows, setOverflows] = useState(false);
  useLayoutEffect(() => {
    const words = ref.current;
    if (!words) return;
    observeResize(words, () => setOverflows(words.scrollWidth > words.clientWidth + 0.5));
    return () => unobserveResize(words);
  }, [children]);
  return <span ref={ref} className="chat-connectors-fading" data-overflows={overflows ? 'true' : undefined} style={{ display: 'block', overflow: 'hidden', whiteSpace: 'nowrap', ...style }} {...rest}>{children}</span>;
}

/** The external arrow and the gap before it, which come out of the status's share whether or not a row draws them (ONL-3181). */
const ARROW_WIDTH = 18;

function Status({ server, maxWidth, compact = false, needsAttention = false }: { server: AgentConnector; maxWidth: number; compact?: boolean; needsAttention?: boolean }): React.JSX.Element {
  const color = `var(--menu-detail-color, ${QUIET})`;
  const words = needsAttention ? t('chat.connectors.project.needsAttention') : server.state === 'awaiting-sign-in'
    ? <ShimmerText isActive type="supporting" weight="normal" base={QUIET} crest={GRAY} hasGlow={false} periodCh={30}>{t(STATE_KEYS[server.state])}</ShimmerText>
    : t(STATE_KEYS[server.state]);
  const label = <span role="status" data-testid="chat-connectors-state" style={{ ...DETAIL_TEXT, color, textAlign: 'end', maxWidth: maxWidth - ARROW_WIDTH }}>{words}</span>;
  const status = server.state === 'failed' && server.error ? <Tooltip content={server.error} placement="above">{label}</Tooltip> : label;
  return <span style={{ display: 'flex', alignItems: 'center', gap: 'var(--spacing-1)', color, maxWidth, marginInlineStart: compact ? 0 : 'var(--spacing-2)' }}>{status}{server.managedExternally && connectorRowAction(server) ? <Icon icon={OpenExternalIcon} color="inherit" style={{ width: 14, height: 14, flexShrink: 0 }} /> : null}</span>;
}

/** The browser hand-off an account-managed connector opens says nothing inside Onlook on its own (ONL-3181). */
function Handoff({ server }: { server?: AgentConnector }): React.JSX.Element | null {
  if (server?.managedExternally !== true || server.state !== 'awaiting-sign-in') return null;
  return <div role="status" data-testid="chat-connectors-handoff" style={{ ...DETAIL_TEXT, margin: '0 var(--spacing-2) var(--spacing-1-5)', color: GRAY }}>{t('chat.connectors.handoff', { connector: rowName(server) })}</div>;
}

function PathText({ text }: { text: string }): React.JSX.Element {
  return <>{text.split(/(\s+)/u).map((word, index) => /^\s+$/u.test(word) ? <Fragment key={index}>{word}</Fragment> : <span className="chat-project-connector-word" key={index}>{word.split(/(?<=[/\\])/u).map((part, partIndex) => <Fragment key={partIndex}>{part}<wbr /></Fragment>)}</span>)}</>;
}

function ProjectDefinitionBlock({ label, text, testId }: { label: StringKey; text: string; testId: string }): React.JSX.Element {
  return <div className="chat-project-connector-field"><span>{t(label)}</span><pre data-testid={testId} style={{ ...COMMAND_PREVIEW_STYLE, fontSize: 'var(--text-supporting-size)', color: 'var(--color-on-dark)' }}><PathText text={text} /></pre></div>;
}

function ProjectDefinition({ project }: { project: NonNullable<AgentConnector['project']> }): React.JSX.Element | null {
  if (project.definition === undefined) return null;
  const definition = projectDefinition(project.definition);
  return <>{definition.kind === 'command' ? <>
    <ProjectDefinitionBlock label="chat.connectors.project.runs" text={definition.command} testId="chat-project-command" />
    {definition.environment.length > 0 && <ProjectDefinitionBlock label="chat.connectors.project.environment" text={definition.environment.join('\n')} testId="chat-project-environment" />}
  </> : <>
    <div className="chat-project-connector-field"><span>{t('chat.connectors.project.connectsTo')}</span><strong data-testid="chat-project-connector-host" dir="ltr">{project.host}</strong><span className="chat-project-connector-value"><PathText text={definition.url} /></span></div>
    {definition.headers.length > 0 && <div className="chat-project-connector-field"><span>{t('chat.connectors.project.headers')}</span><pre>{definition.headers.join('\n')}</pre></div>}
  </>}</>;
}

function ProjectConnectorRow({ server, known, changed, onAct }: { server: AgentConnector & { project: NonNullable<AgentConnector['project']> }; known: boolean; changed: boolean; onAct: (id: string, project?: ProjectConnectorApproval) => void }): React.JSX.Element {
  const { project } = server;
  const [phase, transition] = useReducer(projectDetailsTransition, 'collapsed');
  useLayoutEffect(() => { if (project.enabled) transition('approved'); }, [project.enabled]);
  const open = phase === 'expanded';
  const { parts, capture } = useExpandMotion(open);
  const { list: detailsRef, chevron: detailsChevronRef } = parts;
  const detailsId = useId();
  const status = <Status server={server} maxWidth={CONNECTORS_MENU_WIDTH / 2} compact needsAttention={server.state === 'failed' || (project.supported && !project.enabled && changed)} />;
  const toggle = (): void => { capture(); transition('toggle'); };
  return <div className="chat-project-connector" data-testid="chat-project-connector">
    <Item as="div" className="chat-connector-row" label={<span className="chat-project-connector-name" data-testid="chat-connectors-name" style={NAME}>{server.name}</span>} endContent={<span className="chat-project-connector-actions">
      {known && connectorRowAction(server) ? <button type="button" role="menuitem" className="composer-menu-item chat-project-connector-status" onClick={() => onAct(server.id)}>{status}</button> : status}
      {project.supported && <button type="button" role="menuitem" data-testid="chat-project-connector-intent" className="composer-menu-item chat-project-connector-toggle" style={DETAIL_TEXT} disabled={!known} onClick={() => onAct(server.id, { fingerprint: project.fingerprint, enabled: !project.enabled })}>{t(project.enabled ? 'chat.connectors.project.turnOff' : 'chat.connectors.project.turnOn')}</button>}
    </span>} data-testid="chat-connectors-row" data-state={server.state} style={{ paddingInline: 'var(--spacing-2)', paddingBlock: 'var(--spacing-1-5)' }} />
    <div className="chat-project-connector-secondary" style={DETAIL_TEXT}>
      <span>{t('chat.connectors.project.source')}</span>
      {project.definition !== undefined && <button type="button" role="menuitem" className="composer-menu-item chat-project-connector-disclosure" data-testid="chat-project-connector-disclosure" aria-expanded={open} aria-controls={detailsId} onClick={toggle}>{t('chat.connectors.project.details')}<span ref={detailsChevronRef} style={{ display: 'inline-flex', transform: open ? 'rotate(90deg)' : undefined }}><Icon icon={ForwardIcon} color="inherit" style={{ width: 14, height: 14 }} /></span></button>}
    </div>
    {project.definition !== undefined && <div ref={detailsRef} id={detailsId} inert={!open} style={open ? undefined : { height: 0, overflow: 'hidden', visibility: 'hidden' }}>
      <div role="textbox" aria-readonly="true" aria-multiline="true" aria-label={t('chat.connectors.project.definition')} tabIndex={0} className="chat-project-connector-definition" data-testid="chat-project-connector-definition" dir="ltr" style={DETAIL_TEXT}>
        <ProjectDefinition project={project} />
      </div>
    </div>}
    {server.state === 'failed' && server.error && <span className="chat-project-connector-message" data-testid="chat-project-connector-error" role="status" style={DETAIL_TEXT}>{server.error}</span>}
    {!project.supported && <span className="chat-project-connector-message" style={DETAIL_TEXT}>{t('chat.connectors.project.unsupported')}</span>}
  </div>;
}

/** Until the project's tools are trusted, the file is one row: no part of it is offered before the sheet is answered (ONL-3563). */
function ProjectTrustSummary({ count, known, onReview }: { count: number; known: boolean; onReview?: () => void }): React.JSX.Element {
  return <div className="chat-project-connector" data-testid="chat-project-trust-summary">
    <Item as="div" className="chat-connector-row" label={<span style={NAME}>{t('chat.connectors.project.source')}</span>} endContent={<span role="status" data-testid="chat-connectors-state" style={{ ...DETAIL_TEXT, color: `var(--menu-detail-color, ${QUIET})` }}>{t('chat.connectors.trust.notTrusted')}</span>} data-testid="chat-connectors-row" data-state="off" style={{ paddingInline: 'var(--spacing-2)', paddingBlock: 'var(--spacing-1-5)' }} />
    <div className="chat-project-trust-summary" style={DETAIL_TEXT}>
      <span>{count === 1 ? t('chat.connectors.trust.offOne') : t('chat.connectors.trust.off', { count })}</span>
      {onReview !== undefined && <button type="button" role="menuitem" className="composer-menu-item chat-project-connector-toggle" style={DETAIL_TEXT} disabled={!known} data-testid="chat-project-trust-review" onClick={onReview}>{t('chat.connectors.trust.review')}</button>}
    </div>
  </div>;
}

export function ConnectorsMenu({ agent, inventory, recentIds, reviewedProjectDefinitions, onAdd, onAct, onReview, onDismiss, maxHeight, defaultExpanded = false }: { agent: HarnessId; inventory?: ConnectorInventory; recentIds?: ReadonlySet<string>; reviewedProjectDefinitions?: ReadonlyMap<string, string>; onAdd: (featured: FeaturedConnector) => void; onAct: (id: string, project?: ProjectConnectorApproval) => void; onReview?: () => void; onDismiss?: () => void; maxHeight?: number; defaultExpanded?: boolean }): React.JSX.Element {
  const [expanded, setExpanded] = useState(defaultExpanded);
  /* The list grows the menu upward, so rows slide under a pointer that never moved; they take no hover until it does. */
  const [shifted, setShifted] = useState(false);
  const { parts, capture } = useExpandMotion(expanded);
  const { label: labelRef, summary: summaryRef, chevron: chevronRef, list: motionListRef } = parts;
  const toggle = (): void => { capture(); setShifted(true); setExpanded(!expanded); };
  /* `useListFocus` consumes Escape whether or not it is given somewhere to send it, and the popover's own dismissal skips a consumed key (ONL-3181). */
  const { listRef, handleKeyDown } = useListFocus<HTMLDivElement>({ itemSelector: '[role="menuitem"]:not([inert] *), .chat-project-connector-definition:not([inert] *)', onEscape: onDismiss });
  const { featured, others: inventoried, known } = connectorRows(inventory);
  const trust = inventory?.projectTrust;
  const untrusted = trust?.decided === true && !trust.trusted;
  const others = untrusted ? inventoried.filter((server) => server.project?.supported !== true) : inventoried;
  const untrustedCount = untrusted ? inventoried.length - others.length : 0;
  const rowCount = others.length + (untrusted ? 1 : 0);
  const loading = inventory === undefined;
  const heading = t('chat.connectors.menu.heading', { agent: t(AGENT_KEYS[agent]) });
  /* Past this share a status wraps to a second line; the name keeps the rest of the row (ONL-3181). */
  const statusMax = CONNECTORS_MENU_WIDTH / 2;
  const hintMax = Math.round(CONNECTORS_MENU_WIDTH * 0.42);
  const names = untrusted ? [t('chat.connectors.project.source'), ...others.map((server) => server.name)] : others.map((server) => server.name);
  const hint = names.length === 0 ? t('chat.connectors.menu.none') : names.slice(0, 3).join(', ');
  const more = names.length > 3 ? t('chat.connectors.menu.otherMore', { count: names.length - 3 }) : undefined;
  return (
    <div ref={listRef} role="menu" aria-label={heading} tabIndex={-1} className="chat-connectors-menu" data-testid="chat-connectors-menu" data-shifted={shifted ? 'true' : undefined} onPointerMove={shifted ? () => setShifted(false) : undefined} style={{ ...MENU_PANEL, paddingBlockEnd: 'var(--spacing-2)', display: 'flex', flexDirection: 'column', boxSizing: 'border-box', width: CONNECTORS_MENU_WIDTH, maxWidth: '100%', ...(maxHeight === undefined ? {} : { maxHeight }) }} onKeyDown={(event) => {
      if (event.key !== 'Escape' && event.target instanceof HTMLElement && event.target.closest('.chat-project-connector-definition')) return;
      if ((event.key === 'Enter' || event.key === ' ') && document.activeElement?.getAttribute('role') === 'menuitem') { event.preventDefault(); (document.activeElement as HTMLElement).click(); }
      else handleKeyDown(event);
    }}>
      <div style={{ flexShrink: 0 }}>
        <MenuHeading label={heading} />
        {featured.map(({ featured: id, server }) => {
          const action = server === undefined ? undefined : connectorRowAction(server);
          const canAdd = known && server === undefined;
          const interactive = known && (canAdd || action !== undefined);
          const offersSignIn = action === 'sign-in' && server?.state === 'needs-sign-in';
          let endContent: React.ReactNode = null;
          /* A spinner here said nothing a person could read; a row under Other tools shows these words for the same state (ONL-3181). */
          if (canAdd || offersSignIn) endContent = <span style={{ ...DETAIL_TEXT, color: 'var(--color-on-dark)', whiteSpace: 'nowrap' }}>{t(canAdd ? 'chat.connectors.add' : 'chat.connectors.signIn')}</span>;
          else if (server) endContent = <Status server={server} maxWidth={statusMax} />;
          return <Fragment key={id}>
            <Item as="div" {...(interactive ? { role: 'menuitem', tabIndex: -1, onClick: () => server ? onAct(server.id) : onAdd(id), className: 'composer-menu-item' } : {})} label={<span data-testid="chat-connectors-name" style={NAME}>{t(FEATURED_KEYS[id])}</span>} startContent={<ConnectorMark which={id} />} endContent={endContent} style={{ paddingBlock: 'var(--spacing-1-5)', paddingInline: 'var(--spacing-2)' }} data-testid="chat-connectors-featured" data-featured={id} data-state={server?.state ?? (known ? 'not-added' : 'unknown')} />
            <Handoff server={server} />
          </Fragment>;
        })}
        <div style={{ margin: '10px var(--spacing-2)', height: 1, background: 'var(--color-overlay-pressed)' }} />
        {inventory?.projectError !== undefined && <div style={{ ...DETAIL_TEXT, padding: 'var(--spacing-2)', color: GRAY }}>
          <div role="status" data-testid="chat-project-sync-error">{inventory.projectError.message}</div>
          {inventory.projectError.retryId !== undefined && <button type="button" role="menuitem" className="composer-menu-item chat-project-connector-toggle" style={DETAIL_TEXT} onClick={() => onAct(inventory.projectError!.retryId!)}>{t('chat.error.retry')}</button>}
        </div>}
        {inventory?.unavailable ? <div role="status" style={{ ...DETAIL_TEXT, padding: 'var(--spacing-2)', color: GRAY }}>{t('chat.connectors.unavailable')}</div> : (
          <Item as="div" {...(rowCount > 0 ? { role: 'menuitem', tabIndex: -1, onClick: toggle, className: 'composer-menu-item', 'aria-expanded': expanded } : {})} label={<span ref={labelRef} data-testid="chat-connectors-other-label" style={{ ...NAME, ...(expanded ? { color: `var(--menu-detail-color, ${GRAY})` } : {}) }}>{t('chat.connectors.menu.other')}</span>} endContent={loading ? <span aria-label={t('chat.connectors.menu.loading')} data-testid="chat-connectors-loading"><Spinner size="sm" shade="subtle" /></span> : <span style={{ ...DETAIL_TEXT, display: 'flex', alignItems: 'center', gap: 2, color: `var(--menu-detail-color, ${GRAY})` }}>
            <span ref={summaryRef} aria-hidden={expanded || undefined} style={{ display: 'flex', alignItems: 'center', gap: 2, visibility: expanded ? 'hidden' : undefined }}><Fading data-testid="chat-connectors-hint" style={{ maxWidth: hintMax }}>{hint}</Fading>{more !== undefined && <span data-testid="chat-connectors-more" style={{ whiteSpace: 'nowrap', marginInlineStart: 2 }}>{more}</span>}</span>
            {rowCount > 0 && <span ref={chevronRef} style={{ display: 'inline-flex', transform: expanded ? 'rotate(90deg)' : undefined }}><Icon icon={ForwardIcon} color="inherit" style={{ width: 14, height: 14 }} /></span>}
          </span>} data-testid="chat-connectors-other" style={{ paddingInline: 'var(--spacing-2)' }} />
        )}
      </div>
      {/* Shut, the rows stay laid out at no height, so opening the list never changes the menu's width (ONL-3193). */}
      {rowCount > 0 && <div ref={motionListRef} inert={!expanded} style={{ flex: '0 1 auto', minHeight: 0, ...(expanded ? { overflowY: 'auto' } : { height: 0, overflow: 'hidden', visibility: 'hidden' }) }} data-testid="chat-connectors-list" data-expanded={expanded ? 'true' : undefined}>{untrusted && <ProjectTrustSummary count={untrustedCount} known={known} {...(onReview === undefined ? {} : { onReview })} />}{others.map((server) => {
        if (server.project !== undefined) {
          const reviewed = reviewedProjectDefinitions?.get(server.id);
          return <ProjectConnectorRow key={`${server.id}:${server.project.fingerprint}`} server={{ ...server, project: server.project }} known={known} changed={reviewed !== undefined && reviewed !== server.project.fingerprint} onAct={onAct} />;
        }
        const interactive = known && connectorRowAction(server) !== undefined;
        const recent = recentIds?.has(server.id) === true;
        return <Fragment key={server.id}><Item
          as="div"
          className={interactive ? 'composer-menu-item chat-connector-row' : 'chat-connector-row'}
          {...(interactive ? { role: 'menuitem', tabIndex: -1, onClick: () => onAct(server.id) } : {})}
          label={<Fading data-testid="chat-connectors-name" style={NAME}>{server.name}</Fading>}
          endContent={<span style={{ display: 'flex', alignItems: 'center', gap: 'var(--spacing-1)' }}>
            <Status server={server} maxWidth={statusMax} />
            {recent && <span role="status" aria-label={t('chat.connectors.added')} data-testid="chat-connectors-added" style={{ display: 'inline-flex', color: 'var(--color-icon-green)' }}><Icon icon={CheckIcon} size="sm" color="inherit" /></span>}
          </span>}
          data-testid="chat-connectors-row"
          data-state={server.state}
          data-recent={recent ? 'true' : undefined}
          style={{ paddingInline: 'var(--spacing-2)', paddingBlock: 'var(--spacing-1-5)' }}
        /><Handoff server={server} /></Fragment>;
      })}</div>}
    </div>
  );
}
