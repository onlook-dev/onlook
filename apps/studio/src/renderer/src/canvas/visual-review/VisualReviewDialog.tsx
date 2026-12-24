import { useEffect, useState } from 'react';
import type {
  VisualReviewCaptureProblem,
  VisualReviewFailure,
  VisualReviewIncompatibility,
  VisualReviewLayout,
  VisualReviewOutcome,
  VisualReviewWarning,
} from '@studio/events';
import { Button } from '@astryxdesign/core/Button';
import { Heading } from '@astryxdesign/core/Heading';
import { HStack, VStack } from '@astryxdesign/core/Layout';
import { SegmentedControl, SegmentedControlItem } from '@astryxdesign/core/SegmentedControl';
import { Slider } from '@astryxdesign/core/Slider';
import { Spinner } from '@astryxdesign/core/Spinner';
import { Text } from '@astryxdesign/core/Text';
import { intlLocale, t, type StringKey } from '@studio/i18n';
import { studio } from '../../bridge.js';
import { Dialog } from '../../overlay/Dialog.js';
import { useCanvasStore } from '../store.js';
import { CompareView, type CompareMode } from './CompareView.js';
import { useEvidenceImages } from './evidence.js';
import { useVisualReview } from './state.js';
import './visual-review.css';

const FAILURE: Record<VisualReviewFailure, StringKey> = {
  'frame-not-in-project': 'visualReview.failure.frame-not-in-project',
  'frame-unavailable': 'visualReview.failure.frame-unavailable',
  busy: 'visualReview.failure.busy',
  cancelled: 'visualReview.failure.cancelled',
  'capture-failed': 'visualReview.failure.capture-failed',
  'compare-failed': 'visualReview.failure.compare-failed',
  overloaded: 'visualReview.failure.overloaded',
  'no-baseline': 'visualReview.failure.no-baseline',
  'baseline-exists': 'visualReview.failure.baseline-exists',
  'unreadable-evidence': 'visualReview.failure.unreadable-evidence',
  'unsupported-evidence': 'visualReview.failure.unsupported-evidence',
  'write-failed': 'visualReview.failure.write-failed',
  'project-closed': 'visualReview.failure.project-closed',
};

const PROBLEM: Record<VisualReviewCaptureProblem, StringKey> = {
  'not-visible': 'visualReview.failure.capture-failed.not-visible',
  timeout: 'visualReview.failure.capture-failed.timeout',
  'page-changed': 'visualReview.failure.capture-failed.page-changed',
  'viewport-changed': 'visualReview.failure.capture-failed.viewport-changed',
  'no-live-page': 'visualReview.failure.capture-failed.no-live-page',
  unverified: 'visualReview.failure.capture-failed.unverified',
  other: 'visualReview.failure.capture-failed.other',
};

const WARNING: Record<VisualReviewWarning, StringKey> = {
  'fresh-page': 'visualReview.warning.fresh-page',
  'baseline-fresh-page': 'visualReview.warning.baseline-fresh-page',
  'fonts-loading': 'visualReview.warning.fonts-loading',
  'animations-running': 'visualReview.warning.animations-running',
  'scroll-differs': 'visualReview.warning.scroll-differs',
  'scroll-unverified': 'visualReview.warning.scroll-unverified',
  'resized-during-capture': 'visualReview.warning.resized-during-capture',
};

const INCOMPATIBLE: Record<VisualReviewIncompatibility, StringKey> = {
  'size-mismatch': 'visualReview.incompatible.size-mismatch',
  'url-changed': 'visualReview.incompatible.url-changed',
  'viewport-changed': 'visualReview.incompatible.viewport-changed',
  'unreadable-image': 'visualReview.incompatible.unreadable-image',
};

type LayoutRow = 'viewport' | 'overflow' | 'past' | 'clipped' | 'scrollable' | 'text';

const LAYOUT_LABEL: Record<LayoutRow, StringKey> = {
  viewport: 'visualReview.layout.viewport',
  overflow: 'visualReview.layout.overflow',
  past: 'visualReview.layout.pastViewport',
  clipped: 'visualReview.layout.clipped',
  scrollable: 'visualReview.layout.scrollable',
  text: 'visualReview.layout.clippedText',
};

function count(value: number): string {
  return new Intl.NumberFormat(intlLocale()).format(value);
}

/** What the page measured at each capture. Rows that got worse are marked; nothing is called a defect. */
function LayoutReport({ baseline, current }: { baseline: VisualReviewLayout | null; current: VisualReviewLayout | null }): React.JSX.Element | null {
  if (baseline === null || current === null) return null;
  const rows: { row: LayoutRow; before: number; after: number; pixels: boolean }[] = [
    { row: 'viewport', before: baseline.viewportWidth, after: current.viewportWidth, pixels: true },
    { row: 'overflow', before: baseline.horizontalOverflow, after: current.horizontalOverflow, pixels: true },
    { row: 'past', before: baseline.elementsPastViewport, after: current.elementsPastViewport, pixels: false },
    { row: 'clipped', before: baseline.clippedElements, after: current.clippedElements, pixels: false },
    { row: 'scrollable', before: baseline.scrollableElements, after: current.scrollableElements, pixels: false },
    { row: 'text', before: baseline.clippedText, after: current.clippedText, pixels: false },
  ];
  const shown = (value: number, pixels: boolean): string => (pixels ? t('visualReview.layout.pixels', { count: count(value) }) : count(value));
  return (
    <VStack gap={1} data-testid="visual-review-layout">
      <Text size="sm" weight="medium">{t('visualReview.layout.title')}</Text>
      <table className="visual-review-layout">
        <thead>
          <tr>
            <td aria-hidden="true" />
            <th scope="col">{t('visualReview.label.baseline')}</th>
            <th scope="col">{t('visualReview.label.current')}</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(({ row, before, after, pixels }) => {
            // More scroll containers or a wider viewport is not worse; only overflow and clipping are.
            const increased = row !== 'viewport' && row !== 'scrollable' && after > before;
            return (
              <tr key={row} data-increased={increased} data-testid={`visual-review-layout-${row}`}>
                <th scope="row">
                  {t(LAYOUT_LABEL[row])}
                  {row === 'text' ? <span className="visual-review-layout-heuristic"> ({t('visualReview.layout.heuristic')})</span> : null}
                </th>
                <td>{shown(before, pixels)}</td>
                <td>
                  {shown(after, pixels)}
                  {increased ? <span className="visual-review-layout-worse">{t('visualReview.layout.increased')}</span> : null}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {!current.complete || !baseline.complete ? (
        <Text size="2xs" color="secondary" data-testid="visual-review-layout-incomplete">{t('visualReview.layout.incomplete')}</Text>
      ) : null}
      <Text size="2xs" color="secondary">{t('visualReview.layout.note')}</Text>
    </VStack>
  );
}

function when(iso: string | undefined): string {
  if (iso === undefined) return '';
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString(intlLocale(), { dateStyle: 'medium', timeStyle: 'short' });
}

function failureLine(outcome: Extract<VisualReviewOutcome, { ok: false }>): string {
  if (outcome.reason === 'capture-failed' && outcome.problem !== undefined) return t(PROBLEM[outcome.problem]);
  return t(FAILURE[outcome.reason]);
}

export function VisualReviewDialog(): React.JSX.Element {
  const frameId = useVisualReview((state) => state.frameId);
  const close = useVisualReview((state) => state.close);
  const node = useCanvasStore((state) => (state.doc === null || frameId === null ? undefined : state.doc.nodes[frameId]));
  const [outcome, setOutcome] = useState<VisualReviewOutcome | null>(null);
  const [phase, setPhase] = useState<'idle' | 'baseline' | 'compare'>('idle');
  const [mode, setMode] = useState<CompareMode>('side');
  const [wipe, setWipe] = useState(50);
  const [overlay, setOverlay] = useState(55);
  const [selectedRegion, setSelectedRegion] = useState<number | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [confirmReplace, setConfirmReplace] = useState(false);
  const titleId = 'visual-review-title';

  useEffect(() => {
    if (frameId === null) {
      setOutcome(null);
      return;
    }
    let live = true;
    setOutcome(null);
    setMode('side');
    setSelectedRegion(null);
    setConfirmDelete(false);
    setConfirmReplace(false);
    void studio().visualReviewState({ frameId }).then((next) => {
      if (live) setOutcome(next ?? { ok: false, reason: 'project-closed' });
    });
    return () => { live = false; };
  }, [frameId]);

  const state = outcome?.ok === true ? outcome.state : null;
  const failure = outcome !== null && !outcome.ok ? outcome : null;
  const baseline = state?.baseline ?? null;
  const latest = state?.latest ?? null;
  const busy = phase !== 'idle';
  const images = useEvidenceImages(frameId, baseline?.id ?? null, latest?.id ?? null, latest?.metrics != null);
  const frameName = latest?.facts.frameName ?? baseline?.facts.frameName ?? (node?.kind === 'browser' ? node.name : '');
  const url = latest?.facts.url ?? baseline?.facts.url ?? (node?.kind === 'browser' ? node.content.homeUrl : '');
  const viewport = latest?.facts.viewport ?? baseline?.facts.viewport ?? null;
  const capturedAt = latest?.facts.capturedAt ?? baseline?.facts.capturedAt;
  const imageSize = latest?.facts.image ?? baseline?.facts.image ?? null;
  const metrics = latest?.metrics ?? null;
  const regions = metrics?.regions ?? [];
  const warnings = latest?.warnings ?? [];

  const run = async (kind: 'baseline' | 'compare', call: () => Promise<VisualReviewOutcome | undefined>): Promise<void> => {
    setPhase(kind);
    try {
      const next = await call();
      setOutcome(next ?? { ok: false, reason: 'project-closed' });
      setSelectedRegion(null);
      setConfirmDelete(false);
      setConfirmReplace(false);
    } finally {
      setPhase('idle');
    }
  };

  const captureBaseline = (replace: boolean): Promise<void> => {
    if (frameId === null) return Promise.resolve();
    return run('baseline', () => studio().visualReviewCaptureBaseline(replace ? { frameId, replace: true } : { frameId }));
  };
  const captureCurrent = (): Promise<void> => {
    if (frameId === null) return Promise.resolve();
    return run('compare', () => studio().visualReviewCompare({ frameId }));
  };
  const cancelCapture = (): void => {
    if (frameId !== null) void studio().visualReviewCancel({ frameId });
  };
  const removeBaseline = (): Promise<void> => {
    if (frameId === null) return Promise.resolve();
    return run('baseline', () => studio().visualReviewDeleteBaseline({ frameId }));
  };

  return (
    <Dialog
      isOpen={frameId !== null}
      onOpenChange={(open) => { if (!open) close(); }}
      purpose="info"
      width="min(980px, calc(100vw - 32px))"
      maxHeight={700}
      aria-labelledby={titleId}
      data-testid="visual-review-dialog"
    >
      <VStack gap={3} className="visual-review">
        <HStack justify="between" align="start" gap={3}>
          <VStack gap={1}>
            <Heading level={2} id={titleId}>{t('visualReview.title')}</Heading>
            <Text size="2xs" color="secondary" data-testid="visual-review-frame-line">
              {t('visualReview.frameLine', { frame: frameName, url })}
            </Text>
            {viewport !== null ? (
              <Text size="2xs" color="secondary">
                {t('visualReview.viewport', { width: viewport.width, height: viewport.height, scale: viewport.devicePixelRatio })}
                {capturedAt === undefined ? '' : ` · ${t('visualReview.capturedAt', { time: when(capturedAt) })}`}
              </Text>
            ) : null}
          </VStack>
          <Button label={t('visualReview.close')} variant="ghost" size="sm" onClick={close} />
        </HStack>

        <HStack gap={2} align="center" wrap="wrap">
          {baseline === null ? (
            <Button
              label={t('visualReview.baseline.capture')}
              variant="primary"
              size="sm"
              isDisabled={busy}
              onClick={() => { void captureBaseline(false); }}
              data-testid="visual-review-capture-baseline"
            />
          ) : (
            <>
              <Button
                label={t('visualReview.current.capture')}
                variant="primary"
                size="sm"
                isDisabled={busy}
                onClick={() => { void captureCurrent(); }}
                data-testid="visual-review-capture-current"
              />
              <Button
                label={t('visualReview.baseline.replace')}
                variant="secondary"
                size="sm"
                isDisabled={busy}
                onClick={() => { setConfirmReplace(true); }}
                data-testid="visual-review-replace-baseline"
              />
              <Button
                label={t('visualReview.baseline.delete')}
                variant="secondary"
                size="sm"
                isDisabled={busy}
                onClick={() => { setConfirmDelete(true); }}
                data-testid="visual-review-delete-baseline"
              />
            </>
          )}
          {busy ? (
            <HStack gap={2} align="center">
              <Spinner size="sm" shade="subtle" />
              <Text size="sm" color="secondary">{t('visualReview.capturing')}</Text>
              <Button label={t('visualReview.cancel')} variant="secondary" size="sm" onClick={cancelCapture} data-testid="visual-review-cancel" />
            </HStack>
          ) : null}
        </HStack>

        {confirmReplace ? (
          <HStack gap={2} align="center" data-testid="visual-review-replace-confirm">
            <Text size="sm">{t('visualReview.baseline.replaceConfirm')}</Text>
            <Button label={t('visualReview.baseline.replaceAction')} variant="secondary" size="sm" onClick={() => { void captureBaseline(true); }} data-testid="visual-review-replace-confirm-action" />
            <Button label={t('visualReview.baseline.keep')} variant="ghost" size="sm" onClick={() => { setConfirmReplace(false); }} />
          </HStack>
        ) : null}

        {confirmDelete ? (
          <HStack gap={2} align="center" data-testid="visual-review-delete-confirm">
            <Text size="sm">{t('visualReview.baseline.deleteConfirm')}</Text>
            <Button label={t('visualReview.baseline.deleteAction')} variant="secondary" size="sm" onClick={() => { void removeBaseline(); }} data-testid="visual-review-delete-confirm-action" />
            <Button label={t('visualReview.baseline.keep')} variant="ghost" size="sm" onClick={() => { setConfirmDelete(false); }} />
          </HStack>
        ) : null}

        {failure !== null ? (
          <Text size="sm" color="secondary" data-testid="visual-review-failure">{failureLine(failure)}</Text>
        ) : outcome === null ? (
          <HStack gap={2} align="center">
            <Spinner size="sm" shade="subtle" />
            <Text size="sm" color="secondary">{t('visualReview.loading')}</Text>
          </HStack>
        ) : baseline === null ? (
          <Text size="sm" color="secondary" data-testid="visual-review-no-baseline">{t('visualReview.baseline.none')}</Text>
        ) : (
          <VStack gap={3}>
            <Text size="sm" color="secondary" data-testid="visual-review-baseline-status">
              {t('visualReview.baseline.saved', { time: when(baseline.savedAt) })}
            </Text>
            {latest === null ? (
              <Text size="sm" color="secondary" data-testid="visual-review-compare-none">{t('visualReview.compare.none')}</Text>
            ) : (
              <VStack gap={3}>
                {latest.incompatible !== null ? (
                  <Text size="sm" color="secondary" data-testid="visual-review-incompatible">{t(INCOMPATIBLE[latest.incompatible])}</Text>
                ) : null}
                {metrics !== null ? (
                  <SegmentedControl value={mode} onChange={(value) => { setMode(value as CompareMode); }} label={t('visualReview.mode.label')} size="sm" layout="hug" data-testid="visual-review-modes">
                    <SegmentedControlItem value="side" label={t('visualReview.mode.side')} />
                    <SegmentedControlItem value="overlay" label={t('visualReview.mode.overlay')} />
                    <SegmentedControlItem value="difference" label={t('visualReview.mode.difference')} />
                    <SegmentedControlItem value="wipe" label={t('visualReview.mode.wipe')} />
                  </SegmentedControl>
                ) : null}
                {mode === 'overlay' && metrics !== null ? (
                  <Slider label={t('visualReview.overlay.label')} min={0} max={100} value={overlay} onChange={setOverlay} valueDisplay="text" />
                ) : null}
                {mode === 'wipe' && metrics !== null ? (
                  <Slider label={t('visualReview.wipe.label')} min={0} max={100} value={wipe} onChange={setWipe} valueDisplay="text" />
                ) : null}
                <CompareView
                  mode={metrics === null ? 'side' : mode}
                  images={images}
                  frameName={frameName}
                  imageSize={imageSize}
                  baselineTime={when(baseline.facts.capturedAt)}
                  currentTime={when(latest.facts.capturedAt)}
                  regions={regions}
                  selectedRegion={selectedRegion}
                  onSelectRegion={setSelectedRegion}
                  wipe={wipe}
                  overlay={overlay}
                />
                <LayoutReport baseline={latest.baselineFacts.layout} current={latest.facts.layout} />
                {metrics !== null ? (
                  <VStack gap={2}>
                    <HStack gap={3} wrap="wrap">
                      <Text size="sm" data-testid="visual-review-metrics">
                        {t('visualReview.metrics', { changed: count(metrics.changedPixels), percent: metrics.percentChanged, total: count(metrics.totalPixels) })}
                      </Text>
                      {metrics.antialiasedPixels > 0 ? (
                        <Text size="sm" color="secondary">{t('visualReview.metrics.aa', { count: count(metrics.antialiasedPixels) })}</Text>
                      ) : null}
                    </HStack>
                    <VStack gap={1}>
                      <Text size="sm" weight="medium">{t('visualReview.regions.title')}</Text>
                      {regions.length === 0 ? (
                        <Text size="sm" color="secondary">{t('visualReview.regions.none')}</Text>
                      ) : (
                        <ul className="visual-review-regions" data-testid="visual-review-regions">
                          {regions.map((region, index) => (
                            <li key={`${String(region.x)}-${String(region.y)}-${String(index)}`}>
                              <button
                                type="button"
                                aria-pressed={selectedRegion === index}
                                onClick={() => { setSelectedRegion(selectedRegion === index ? null : index); }}
                              >
                                {t('visualReview.region.item', { index: index + 1, width: region.width, height: region.height, changed: count(region.changedPixels) })}
                              </button>
                            </li>
                          ))}
                        </ul>
                      )}
                      {metrics.regionsTruncated ? <Text size="sm" color="secondary">{t('visualReview.regions.truncated')}</Text> : null}
                    </VStack>
                  </VStack>
                ) : null}
                {warnings.length > 0 ? (
                  <VStack gap={1} data-testid="visual-review-warnings">
                    <Text size="sm" weight="medium">{t('visualReview.warnings.title')}</Text>
                    <ul className="visual-review-warnings">
                      {warnings.map((warning) => (
                        <li key={warning}><Text size="sm" color="secondary">{t(WARNING[warning])}</Text></li>
                      ))}
                    </ul>
                  </VStack>
                ) : null}
              </VStack>
            )}
          </VStack>
        )}
      </VStack>
    </Dialog>
  );
}
