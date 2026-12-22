import type { ShareSnapshot } from '@studio/events';
import { SharePanelSurface } from '../../canvas/sample/SharePanel.js';
import { ExportPanelSurface } from '../../canvas/sample/ExportPanel.js';
import { IMAGE_FORMATS } from '../../canvas/sample/exportPanelState.js';
import type { ShareNotice } from '../../canvas/sample/shareMachine.js';
import { Focused, noop, type Gallery } from './Showroom.js';

const live = { url: 'https://example.test/s/spring-catalog', publishedRevision: '1' };
const longLive = { url: 'https://example.test/s/spring-catalog-seasonal-lookbook-preview/r/8f21c4a9d7e3b6/pages/overview', publishedRevision: '2' };
const shortLive = { url: 'https://example.test/s/a7', publishedRevision: '3' };
const review = { phase: 'needs-review', findings: ['credential-like', 'local-address'] } as const;
const failed = { phase: 'failed', issue: 'publish' } as const;
const shared = { ...live, phase: 'shared' } as const;
const sharedLong = { ...longLive, phase: 'shared' } as const;
const sharedShort = { ...shortLive, phase: 'shared' } as const;
const stopIgnored = { ...shared, issue: 'stop' } as const;
const stopFailed = { phase: 'failed', issue: 'stop' } as const;
const updateFailed = { ...shared, issue: 'update' } as const;
const updateBlocked = { ...review, live } as const;

function Panel({ snapshot, details = false, changed = false, fixing = false, frame = false, unconfirmed = false, stopping = false, notice = null }: {
  snapshot?: ShareSnapshot; details?: boolean; changed?: boolean; fixing?: boolean; frame?: boolean;
  unconfirmed?: boolean; stopping?: boolean; notice?: ShareNotice | null;
}): React.JSX.Element {
  // A stop is in flight for the whole of the stopping phase, so the panel is always pending there (ONL-3776).
  return <div style={{ position: 'relative', width: 307, height: 378, overflow: 'hidden' }}>
    <ExportPanelSurface targets={[]} formats={[]} allowed={IMAGE_FORMATS} isExporting={false} refusal={null} savedName={null} unexportable={null} onExport={noop} onClose={noop}
      share={<SharePanelSurface snapshot={snapshot} isFrame={frame} detailsInitiallyOpen={details} outOfDate={changed} pending={stopping} copied={false} fixing={fixing}
        interactive={!unconfirmed} stopping={stopping} notice={notice} command={noop} fix={noop} />} />
  </div>;
}

function Row({ children }: { children: React.ReactNode }): React.JSX.Element {
  return <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12, maxWidth: 1280 }}>{children}</div>;
}

export const CANVAS_SHARE_GALLERY: Gallery = {
  id: 'canvas-share', title: 'Share & export', categories: [{ id: 'states', title: 'Link states', stories: [
    { id: 'begin', title: 'Start and review', wide: true, render: () => <Row><Panel snapshot={{ phase: 'not-shared' }} /><Panel snapshot={{ phase: 'checking' }} /><Panel snapshot={review} /><Panel snapshot={review} details /></Row> },
    { id: 'publish', title: 'Fix and publish', wide: true, render: () => <Row><Panel snapshot={review} fixing /><Panel snapshot={{ phase: 'publishing' }} /><Panel snapshot={failed} /><Panel snapshot={failed} details /></Row> },
    { id: 'live', title: 'Live and updating', wide: true, render: () => <Row><Panel snapshot={shared} /><Panel snapshot={shared} changed /><Panel snapshot={{ phase: 'updating', live }} /><Panel snapshot={updateBlocked} /></Row> },
    { id: 'length', title: 'Long link and short link', wide: true, render: () => <Row><Panel snapshot={sharedLong} /><Panel snapshot={sharedShort} /></Row> },
    { id: 'audience', title: 'Audience row without a menu glyph', render: () => <Panel snapshot={sharedShort} /> },
    { id: 'remembered', title: 'Remembered live card, and a first look resolving', wide: true, render: () => <Row><Panel snapshot={sharedLong} unconfirmed /><Panel unconfirmed /></Row> },
    { id: 'outcomes', title: 'Update and moderation outcomes', wide: true, render: () => <Row><Panel snapshot={updateBlocked} details /><Panel snapshot={updateFailed} /><Panel snapshot={updateFailed} details /><Panel snapshot={{ phase: 'disabled', reason: 'disabled-by-onlook' }} /></Row> },
    { id: 'switch-off', title: 'Switched off, card hidden at once', render: () => <Panel stopping /> },
    { id: 'switch-on', title: 'Switched back on while the takedown runs', render: () => <Panel snapshot={sharedLong} stopping /> },
    { id: 'stopped', title: 'Stopped, and stopped by moderation', wide: true, render: () => <Row><Panel snapshot={{ phase: 'taken-down' }} /><Panel snapshot={{ phase: 'disabled', reason: 'disabled-by-onlook' }} /></Row> },
    { id: 'still-shared', title: 'Switching off did not take', render: () => <Panel snapshot={shared} notice="still-shared" /> },
    { id: 'still-shared-retry', title: 'Still shared, with a way to try again', wide: true, render: () => <Row><Panel snapshot={stopIgnored} notice="still-shared" /><Panel snapshot={stopFailed} notice="still-shared" /></Row> },
    { id: 'resumed', title: 'Switched back on, still live', render: () => <Panel snapshot={shared} /> },
    { id: 'other', title: 'Frame and retirement', wide: true, render: () => <Row><Panel snapshot={{ phase: 'not-shared' }} frame /><Panel snapshot={{ phase: 'taking-down' }} /><Panel snapshot={{ phase: 'taken-down' }} /><Panel snapshot={{ phase: 'signing-in' }} /></Row> },
    { id: 'interaction', title: 'Focus and hover', wide: true, render: () => <Row><Focused selector={'[role="switch"]'}><Panel snapshot={{ phase: 'not-shared' }} /></Focused><Focused selector={'[role="switch"]'} hover><Panel snapshot={{ phase: 'not-shared' }} /></Focused></Row> },
  ] }],
};
