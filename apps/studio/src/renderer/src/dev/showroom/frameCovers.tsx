import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { ReactFlow, ReactFlowProvider, useNodesState } from '@xyflow/react';
import { HStack, VStack } from '@astryxdesign/core/Layout';
import { Text } from '@astryxdesign/core/Text';
import { FrameNode } from '../../canvas/frame/FrameNode.js';
import { FrameToolbar } from '../../canvas/frame/FrameToolbar.js';
import type { FrameNodeData } from '../../canvas/model.js';
import { SetupFailureCardView } from '../../canvas/SetupFailureCard.js';
import type { SetupFailureCard } from '../../canvas/failureCentre.js';
import { FrameCover, hostOf, type CoverBand } from '../../canvas/frame/FrameCover.js';
import { FrameRecoverySurface } from '../../canvas/frame/FrameRecovery.js';
import { t } from '@studio/i18n';
import { shownOverFrame, type FrameShownFacts } from '@studio/events';
import { COMPACT_ACTION_MIN, frameCover, type CoverState } from '../../canvas/frame/coverState.js';
import { seedFlags } from '../../flags/store.js';
import { useAgentStore } from '../../agent/store.js';
import { useFrameZoomStyle } from '../../canvas/frame/useFrameZoomStyle.js';
import { useCanvasStore } from '../../canvas/store.js';
import { Focused, noop, type Category } from './Showroom.js';

const HOME = 'http://localhost:4700/';
const FAILURE = { url: 'http://localhost:4700/menu', code: -6, description: 'ERR_FILE_NOT_FOUND' };

const HEALTHY: FrameShownFacts = {
  health: 'live',
  cover: undefined,
  serverLive: true,
  serverStarting: false,
  loadFailed: false,
  crashed: false,
  quote: undefined,
  turnRunning: false,
};

const FACTS: Record<CoverState, Partial<FrameShownFacts>> = {
  'agent-starting': { cover: 'non-started', serverStarting: true },
  'studio-starting': { cover: 'dead', serverStarting: true },
  'not-started': { cover: 'non-started' },
  stopped: { cover: 'dead' },
  nothing: { health: 'unreachable', serverLive: false },
  'page-failed': { health: 'unreachable', loadFailed: true },
  'page-crashed': { health: 'unreachable', crashed: true },
  'own-server': { cover: 'users-own' },
  'port-taken': { cover: 'occupied' },
  container: { cover: 'container' },
};

const STATES = Object.keys(FACTS) as CoverState[];

const BAND_SIZE: Record<CoverBand, { width: number; height: number }> = {
  full: { width: 640, height: 400 },
  plain: { width: 400, height: 240 },
  short: { width: 240, height: 200 },
  title: { width: 170, height: 120 },
  art: { width: 100, height: 70 },
};

function Cover({ state, width, height, canAsk = true, url = HOME }: { state: CoverState; width: number; height: number; canAsk?: boolean; url?: string }): React.JSX.Element {
  const shows = frameCover(shownOverFrame({ ...HEALTHY, ...FACTS[state] }), { hasLoaded: true, canAsk, startedBy: state === 'studio-starting' ? 'studio' : 'agent' });
  return (
    <VStack gap={1}>
      <Text size="sm" color="secondary">{state}</Text>
      <div style={{ position: 'relative', width, height, flex: '0 0 auto', overflow: 'hidden', border: 'var(--border-width) solid var(--color-border)' }}>
        {shows.kind === 'cover' && <FrameCover cover={shows.cover} actions={shows.actions} width={width} height={height} url={url} homeUrl={url} failure={FAILURE} onAction={noop} />}
      </div>
    </VStack>
  );
}

function bandStory(band: CoverBand) {
  const { width, height } = BAND_SIZE[band];
  return {
    id: `canvas-frame-covers-${band}`,
    title: `Frame covers, ${band} band (${String(width)}×${String(height)} on screen)`,
    render: () => (
      <div data-testid={`canvas-frame-covers-${band}`} style={{ display: 'flex', flexWrap: 'wrap', gap: 16, alignItems: 'start', width: 4 * width + 3 * 16 + 48, padding: 24, boxSizing: 'border-box', background: 'var(--studio-ground)' }}>
        {STATES.map((state) => <Cover key={state} state={state} width={width} height={height} />)}
      </div>
    ),
  };
}

const namedHostOccupiedStories = (['full', 'plain', 'short', 'title', 'art'] as const).map((band) => {
  const id = `canvas-frame-cover-named-host-occupied-${band}-default`;
  return {
    id,
    title: `Named-host occupied cover, ${band} band, default`,
    note: 'Occupied covers are noninteractive: hover and focus do not apply. Full and plain bands show the host and explanation; short shows the host; title and art show the Frame mark.',
    render: () => (
      <div data-testid={`${id}-sample`} style={{ width: 'fit-content', padding: 24, background: 'var(--studio-ground)' }}>
        <Cover state="port-taken" url="https://app.example.test/design" {...BAND_SIZE[band]} />
      </div>
    ),
  };
});

function CoversOn({ children }: { children: ReactNode }): React.JSX.Element | null {
  const [ready, setReady] = useState(false);
  useLayoutEffect(() => {
    seedFlags({ 'frame-covers': true });
    useAgentStore.setState({ hasSession: true, connection: { status: 'ok' } });
    setReady(true);
  }, []);
  return ready ? <>{children}</> : null;
}

function FrameZoom(): null {
  useFrameZoomStyle();
  return null;
}

const DESK = { width: 1512, height: 982 };
const PHONE = { width: 402, height: 874 };
const GAP = 120;
const ROW = DESK.height + 2 * GAP;
const PAGES = [
  [{ name: 'Home', path: '' }, { name: 'Menu', path: 'menu' }, { name: 'Shop', path: 'shop' }, { name: 'About', path: 'about' }],
  [{ name: 'Journal', path: 'journal' }, { name: 'Product', path: 'product' }, { name: 'Home', path: '', phone: true }],
];
const SPAN = { width: 4 * DESK.width + 3 * GAP, height: DESK.height + ROW };
const CANVAS = { width: 814, height: 856 };
const FIT = Math.min((CANVAS.width - 96) / SPAN.width, (CANVAS.height - 96 - 56 - 80) / SPAN.height);

function frameNode(id: string, name: string, path: string, x: number, y: number, size: { width: number; height: number }) {
  const url = `${HOME}${path}`;
  return {
    id,
    type: 'frame',
    position: { x, y },
    // Both, as the canvas composes them: the bar's clearance is measured from the node's own size.
    ...size,
    style: size,
    data: { name, homeUrl: url, currentUrl: url, health: 'unreachable' as const, serverCover: 'dead' as const, title: name, canGoBack: false, canGoForward: false },
  };
}

const SEVEN = PAGES.flatMap((row, r) =>
  row.map((page, c) => {
    const size = 'phone' in page ? PHONE : DESK;
    return frameNode(`cover-${String(r)}-${String(c)}`, page.name, page.path, c * (DESK.width + GAP), r * ROW + DESK.height - size.height, size);
  }),
);

type StoryNode = ReturnType<typeof frameNode> & { selected?: boolean };

function Canvas({ id, nodes, zoom, at, box = CANVAS }: { id: string; nodes: StoryNode[]; zoom: number; at: { x: number; y: number }; box?: { width: number; height: number } }): React.JSX.Element {
  // Held, as the canvas holds them: a Frame dragged here moves, so a story can be dragged in.
  const [held, , onNodesChange] = useNodesState(nodes);
  return (
    <CoversOn>
      <div data-testid={id} style={{ ...box, flex: '0 0 auto', overflow: 'hidden', background: 'var(--studio-ground)' }}>
        <ReactFlowProvider>
          <ReactFlow
            nodes={held}
            onNodesChange={onNodesChange}
            nodeTypes={{ frame: FrameNode }}
            defaultViewport={{ ...at, zoom }}
            minZoom={0.02}
            maxZoom={4}
            proOptions={{ hideAttribution: true }}
            onNodeMouseEnter={(_event, node) => { useCanvasStore.getState().hoverNode(node.id); }}
            onNodeMouseLeave={() => { useCanvasStore.getState().hoverNode(null); }}
          >
            <FrameZoom />
          </ReactFlow>
        </ReactFlowProvider>
      </div>
    </CoversOn>
  );
}

const centred = (zoom: number) => ({ x: (CANVAS.width - SPAN.width * zoom) / 2, y: (CANVAS.height - SPAN.height * zoom) / 2 });

const smallBandsStory = {
  id: 'canvas-frame-covers-small',
  title: 'Frame covers, title and art bands',
  render: () => (
    <VStack gap={4} data-testid="canvas-frame-covers-small" style={{ width: 'fit-content', padding: 24, background: 'var(--studio-ground)' }}>
      {(['title', 'art'] as const).map((band) => (
        <HStack key={band} gap={4} align="start">
          {STATES.map((state) => <Cover key={state} state={state} {...BAND_SIZE[band]} />)}
        </HStack>
      ))}
    </VStack>
  ),
};

const RECOVERY_SIZES = [
  { id: 'phone-quarter', title: 'Phone, 25%', width: 98, height: 211 },
  { id: 'phone-half', title: 'Phone, 50%', width: 195, height: 422 },
  { id: 'desktop-quarter', title: 'Desktop, 25%', width: 360, height: 225 },
  { id: 'desktop-half', title: 'Desktop, 50%', width: 720, height: 450 },
  { id: 'tiny', title: 'Tiny, toolbar fallback', width: 48, height: 60 },
  { id: 'tiny-short', title: 'Short, toolbar fallback', width: 98, height: 40 },
] as const;

type RecoverySurface = 'cover-crash' | 'cover-nothing' | 'legacy' | 'legacy-named-host';
type RecoveryStill = 'default' | 'hover' | 'focus' | 'disabled' | 'error' | 'unavailable' | 'failed' | 'pending';

function RecoverySample({ surface, still, width, height }: { surface: RecoverySurface; still: RecoveryStill; width: number; height: number }): React.JSX.Element {
  const action = surface === 'cover-nothing' ? 'try-again' : 'restart';
  const legacy = surface === 'legacy' || surface === 'legacy-named-host';
  const namedHost = surface === 'legacy-named-host';
  const selector = legacy ? '.frame-failure-action button:last-child' : `[data-action="${action}"]`;
  const interaction = still === 'hover' || still === 'focus';
  return (
    <Focused selector={interaction ? selector : undefined} hover={still === 'hover'}>
      <div role="group" aria-label={`${surface}, ${still}`} data-recovery-still={still} style={{ position: 'relative', width, height, overflow: 'hidden', border: 'var(--border-width) solid var(--color-border)' }}>
        {legacy ? (
          <FrameRecoverySurface title={namedHost ? t('canvas.frameCover.hostTaken.title', { host: hostOf('https://app.example.test/design') }) : t('frame.covers.pageCrashed.title')} note={namedHost ? t('frame.cover.occupied', { url: 'app.example.test/design' }) : t('frame.covers.pageCrashed.body')} canAsk={still !== 'unavailable'} restarting={still === 'pending'} failed={still === 'failed'} onAsk={noop} onRestart={noop} />
        ) : (
          <FrameCover cover={surface === 'cover-crash' ? 'page-crashed' : 'nothing'} actions={surface === 'cover-crash' ? ['restart'] : ['try-again', 'ask-agent']} width={width} height={height} url={HOME} homeUrl={HOME} isAsking={still === 'disabled'} askFailed={still === 'error'} onAction={noop} />
        )}
      </div>
    </Focused>
  );
}

const recoveryStories = (['cover-crash', 'cover-nothing', 'legacy', 'legacy-named-host'] as const).flatMap((surface) => RECOVERY_SIZES.map(({ id, title, width, height }) => {
  const storyId = `canvas-frame-recovery-${surface}-${id}`;
  const tiny = width < COMPACT_ACTION_MIN.width || height < COMPACT_ACTION_MIN.height;
  const stills: RecoveryStill[] = tiny ? ['default'] : ['default', 'hover', 'focus'];
  if (surface === 'legacy' || surface === 'legacy-named-host') stills.push('unavailable', 'failed', 'pending');
  if (surface === 'cover-nothing' && width >= 360) stills.push('disabled', 'error');
  return {
    id: storyId,
    title: `${surface}: ${title} (${String(width)}×${String(height)})`,
    note: tiny ? 'The selected Frame toolbar owns recovery when the cover is too small; see the compact toolbar stories.' : 'Default, hover and keyboard focus; unavailable, request failure and pending states where supported.',
    wide: true,
    render: () => (
      <div data-testid={`${storyId}-matrix`} style={{ display: 'flex', flexWrap: 'wrap', gap: 24, maxWidth: 1504, padding: 24, background: 'var(--studio-ground)' }}>
        {stills.map((still) => (
          <VStack key={still} gap={1} data-testid={`${storyId}-${still}`}>
            <Text size="sm" color="secondary">{still}</Text>
            <RecoverySample surface={surface} still={still} width={width} height={height} />
          </VStack>
        ))}
      </div>
    ),
  };
}));

const TOOLBAR_DATA: FrameNodeData = {
  homeUrl: HOME,
  currentUrl: HOME,
  name: 'Home',
  title: 'Home',
  health: 'unreachable',
  canGoBack: true,
  canGoForward: true,
};

type ToolbarStill = 'default' | 'hover' | 'focus' | 'healthy';

function CompactRecoveryToolbar({ width, height, still }: { width: number; height: number; still: ToolbarStill }): React.JSX.Element {
  const webviewRef = useRef(null);
  const healthy = still === 'healthy';
  return (
    <Focused selector={still === 'focus' ? '[data-testid="frame-reload"]' : undefined} hover={still === 'hover'}>
      <div role="group" aria-label={`Selected compact Frame, ${still}`} style={{ width, background: 'var(--studio-ground)' }}>
        <FrameToolbar frameId="recovery-toolbar" data={healthy ? { ...TOOLBAR_DATA, health: 'live' } : TOOLBAR_DATA} webviewRef={webviewRef} isAddressOccluded={false} compact isAccented hasControls needsRecovery={!healthy} onRefresh={noop} onAddressEditChange={noop} refreshNonce={0} />
        <div style={{ position: 'relative', width, height, overflow: 'hidden', border: 'var(--border-width) solid var(--color-border)', background: healthy ? 'white' : undefined }}>
          {!healthy && <FrameCover cover="page-crashed" actions={['restart']} width={width} height={height} url={HOME} homeUrl={HOME} onAction={noop} />}
        </div>
      </div>
    </Focused>
  );
}

const compactToolbarStories = RECOVERY_SIZES.filter(({ width }) => width <= 195).map(({ id, title, width, height }) => {
  const storyId = `canvas-frame-recovery-toolbar-${id}`;
  return {
    id: storyId,
    title: `Selected compact toolbar: ${title}`,
    note: 'Reload stays available while the page needs recovery; a healthy Frame keeps its name alone. Back and Forward stay hidden even when the page has history.',
    wide: true,
    render: () => (
      <HStack gap={6} align="start" data-testid={`${storyId}-matrix`} style={{ padding: 24, background: 'var(--studio-ground)' }}>
        {(['default', 'hover', 'focus', 'healthy'] as const).map((still) => (
          <VStack key={still} gap={1} data-testid={`${storyId}-${still}`}>
            <Text size="sm" color="secondary">{still}</Text>
            <CompactRecoveryToolbar width={width} height={height} still={still} />
          </VStack>
        ))}
      </HStack>
    ),
  };
});

const FAILURE_CARDS: readonly SetupFailureCard[] = [
  { step: 'install', cause: 'install' },
  { step: 'start', cause: 'start' },
  { step: 'start', cause: 'ready' },
];

const setupFailureCardStory = {
  id: 'canvas-setup-failure-card',
  title: 'Setup failure card, for each cause',
  render: () => (
    <VStack gap={6} data-testid="canvas-setup-failure-card" style={{ width: 'fit-content', padding: 48, background: 'var(--studio-ground)' }}>
      {FAILURE_CARDS.map((card) => (
        <VStack key={card.cause} gap={1}>
          <Text size="sm" color="secondary">{card.cause}</Text>
          <SetupFailureCardView card={card} onAsk={noop} />
        </VStack>
      ))}
    </VStack>
  ),
};

export const FRAME_COVERS: Category = {
  id: 'covers',
  title: 'Frame covers',
  stories: [
    {
      id: 'canvas-frame-crash',
      title: 'Crashed page',
      render: () => <Cover state="page-crashed" {...BAND_SIZE.full} />,
    },
    ...[
      { id: 'legacy', props: {} },
      { id: 'unavailable', props: { canAsk: false } },
      { id: 'ask-failed', props: { failed: true } },
      { id: 'restarting', props: { restarting: true } },
    ].map(({ id, props }) => ({
      id: `canvas-frame-crash-${id}`,
      title: `Crashed page recovery, ${id}`,
      render: () => (
        <div style={{ position: 'relative', width: 640, height: 400 }}>
          <FrameRecoverySurface {...props} title={t('frame.covers.pageCrashed.title')} note={t('frame.covers.pageCrashed.body')} onAsk={noop} onRestart={noop} />
        </div>
      ),
    })),
    ...[
      { state: 'fit', zoom: 0.46 },
      { state: 'quarter', zoom: 0.25 },
      { state: 'half', zoom: 0.5 },
      { state: 'actual', zoom: 1 },
      { state: 'double', zoom: 2 },
      { state: 'spaced', zoom: 0.5 },
      { state: 'selected', zoom: 0.5 },
      // Their own copies of `half`: a story that is typed in or dragged keeps what that left behind.
      { state: 'edit', zoom: 0.5 },
      { state: 'grip', zoom: 0.5 },
    ].map(({ state, zoom }) => {
      const gap = state === 'spaced' ? 200 : 40;
      const nodes = [0, 1].flatMap((row) => [0, 1, 2].map((column) => ({
        ...frameNode(`labels-${String(row)}-${String(column)}`, ['Home', 'Gallery', 'Journal'][column]!, '', column * 520, row * (360 + gap), { width: 480, height: 360 }),
        selected: state === 'selected' && row === 1 && column === 0,
      })));
      return {
        id: `canvas-frame-labels-${state}`,
        title: `Frame labels: ${state}`,
        wide: true,
        render: () => <Canvas id={`labels-${state}`} nodes={nodes} zoom={zoom} at={{ x: 40, y: state === 'fit' || state === 'quarter' || state === 'spaced' ? 55 : 250 - (360 + gap / 2) * zoom }} box={{ width: 850, height: 510 }} />,
      };
    }),
    ...[
      { state: 'overlap', selected: false },
      { state: 'overlap-selected', selected: true },
    ].map(({ state, selected }) => ({
      id: `canvas-frame-labels-${state}`,
      title: `Frame labels: ${state}`,
      wide: true,
      render: () => (
        <Canvas
          id={`labels-${state}`}
          nodes={[
            frameNode('labels-under', 'Home', '', 0, 0, { width: 420, height: 300 }),
            { ...frameNode('labels-over', 'Gallery', '', 230, 150, { width: 420, height: 280 }), selected },
          ]}
          zoom={1}
          at={{ x: 40, y: 40 }}
          box={{ width: 850, height: 510 }}
        />
      ),
    })),
    ...(['full', 'plain', 'short', 'title', 'art'] as const).map(bandStory),
    ...namedHostOccupiedStories,
    ...(['full', 'plain', 'short'] as const).map((band) => ({
      id: `canvas-frame-cover-loopback-default-${band}`,
      title: `Occupied loopback default ports, ${band}`,
      note: 'Occupied covers are noninteractive. Default HTTP and HTTPS ports keep their numeric titles in every text band.',
      render: () => (
        <VStack gap={4} style={{ width: 'fit-content', padding: 24, background: 'var(--studio-ground)' }}>
          {['http://localhost/', 'https://localhost/'].map((url) => (
            <Cover key={url} state="port-taken" url={url} {...BAND_SIZE[band]} />
          ))}
        </VStack>
      ),
    })),
    smallBandsStory,
    ...recoveryStories,
    ...compactToolbarStories,
    setupFailureCardStory,
    {
      id: 'canvas-frame-covers-no-agent',
      title: 'Frame covers with no agent connected',
      note: 'the ask is left out, with no line in its place',
      render: () => (
        <HStack gap={4} align="start" data-testid="canvas-frame-covers-no-agent" style={{ width: 'fit-content', background: 'var(--studio-ground)', padding: 'var(--spacing-6)' }}>
          {(['not-started', 'stopped', 'nothing'] as const).map((state) => <Cover key={state} state={state} {...BAND_SIZE.full} canAsk={false} />)}
        </HStack>
      ),
    },
    {
      id: 'canvas-frame-covers-seven-fit',
      title: 'Seven frames on one stopped server, zoomed to fit',
      render: () => <Canvas id="canvas-frame-covers-seven-fit" nodes={SEVEN} zoom={FIT} at={centred(FIT)} />,
    },
    {
      id: 'canvas-frame-covers-seven-out',
      title: 'Seven frames on one stopped server, zoomed out',
      render: () => <Canvas id="canvas-frame-covers-seven-out" nodes={SEVEN} zoom={0.06} at={centred(0.06)} />,
    },
    {
      id: 'canvas-frame-covers-seven-work',
      title: 'Seven frames on one stopped server, at a working zoom',
      render: () => <Canvas id="canvas-frame-covers-seven-work" nodes={SEVEN} zoom={0.3} at={{ x: 56, y: 130 }} />,
    },
    {
      id: 'canvas-frame-covers-giant',
      title: 'One stopped frame at the largest zoom, content grown',
      render: () => <Canvas id="canvas-frame-covers-giant" nodes={[frameNode('cover-giant', 'Home', '', 0, 0, DESK)]} zoom={0.9} at={{ x: 25, y: 60 }} box={{ width: 1411, height: 976 }} />,
    },
  ],
};
