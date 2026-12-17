import type { ShareSnapshot } from '@studio/events';
import { SharePanelSurface } from '../../canvas/sample/SharePanel.js';
import { ExportPanelSurface } from '../../canvas/sample/ExportPanel.js';
import { IMAGE_FORMATS } from '../../canvas/sample/exportPanelState.js';
import { Focused, noop, type Gallery } from './Showroom.js';

const live = { url: 'https://example.test/s/spring-catalog', publishedRevision: '1' };
const review = { phase: 'needs-review', findings: ['credential-like', 'local-address'] } as const;
const failed = { phase: 'failed', issue: 'publish' } as const;
const shared = { ...live, phase: 'shared' } as const;
const updateFailed = { ...shared, issue: 'update' } as const;
const updateBlocked = { ...review, live } as const;

function Panel({ snapshot, details = false, changed = false, fixing = false, frame = false }: {
  snapshot: ShareSnapshot; details?: boolean; changed?: boolean; fixing?: boolean; frame?: boolean;
}): React.JSX.Element {
  return <div style={{ position: 'relative', width: 307, height: 378, overflow: 'hidden' }}>
    <ExportPanelSurface targets={[]} formats={[]} allowed={IMAGE_FORMATS} isExporting={false} refusal={null} savedName={null} unexportable={null} onExport={noop} onClose={noop}
      share={<SharePanelSurface snapshot={snapshot} isFrame={frame} detailsInitiallyOpen={details} outOfDate={changed} pending={false} copied={false} fixing={fixing} command={noop} fix={noop} />} />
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
    { id: 'outcomes', title: 'Update and moderation outcomes', wide: true, render: () => <Row><Panel snapshot={updateBlocked} details /><Panel snapshot={updateFailed} /><Panel snapshot={updateFailed} details /><Panel snapshot={{ phase: 'disabled', reason: 'disabled-by-onlook' }} /></Row> },
    { id: 'other', title: 'Frame and retirement', wide: true, render: () => <Row><Panel snapshot={{ phase: 'not-shared' }} frame /><Panel snapshot={{ phase: 'taking-down' }} /><Panel snapshot={{ phase: 'taken-down' }} /><Panel snapshot={{ phase: 'signing-in' }} /></Row> },
    { id: 'interaction', title: 'Focus and hover', wide: true, render: () => <Row><Focused selector={'[role="switch"]'}><Panel snapshot={{ phase: 'not-shared' }} /></Focused><Focused selector={'[role="switch"]'} hover><Panel snapshot={{ phase: 'not-shared' }} /></Focused></Row> },
  ] }],
};
