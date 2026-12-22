import { HStack } from '@astryxdesign/core/Layout';
import type { ArtifactSummary } from '@studio/events';
import { t } from '@studio/i18n';

import { SampleCardActions, SampleCardView, type SampleCardViewProps } from '../../canvas/sample/SampleList.js';
import { SampleLivePageView, type SampleLivePageViewProps } from '../../canvas/sample/SampleLivePage.js';
import { SamplePagePreviewView, type SamplePagePreviewViewProps } from '../../canvas/sample/SamplePagePreview.js';
import { noop, type Category } from './Showroom.js';

const PAGE = { path: 'pages/index.html', name: 'Home' };
const SAMPLE: ArtifactSummary = { id: '12340000-1111-4111-8111-000000000001', title: 'Pricing', pagePath: PAGE.path, pages: [PAGE], updatedAt: '2026-10-09T00:00:00Z', readOnly: false };

type Card = Partial<Omit<SampleCardViewProps, 'preview'>> & { state?: SamplePagePreviewViewProps['state'] };

function card(image: string, { artifact = SAMPLE, state = { outcome: 'ready', image } as SamplePagePreviewViewProps['state'], ...props }: Card): React.JSX.Element {
  return (
    <div style={{ width: 260 }}>
      <SampleCardView
        artifact={artifact}
        label={artifact.title}
        {...props}
        preview={
          <SamplePagePreviewView page={PAGE} state={state} onInspect={noop} onRetry={noop} showName={props.isLegacy ?? false}
            actions={<SampleCardActions artifact={artifact} exporting={props.exporting ?? false} deleting={props.deleting ?? false} onPlace={noop} onSave={noop} onDelete={noop} onRename={noop} />} />
        }
      />
    </div>
  );
}

function livePage(props: Omit<SampleLivePageViewProps, 'onRetry'>): React.JSX.Element {
  return <HStack width={760}><SampleLivePageView onRetry={noop} {...props} /></HStack>;
}

export function sampleCardCategories(image: string): Category[] {
  return [
    {
      id: 'sample-cards',
      title: 'Sample cards',
      stories: [
        { id: 'sample-card', title: 'With its picture', render: () => card(image, {}) },
        { id: 'sample-card-missing', title: 'Its page is gone', render: () => card(image, { state: { outcome: 'missing' } }) },
        { id: 'sample-card-exporting', title: 'Exporting', render: () => card(image, { exporting: true }) },
        { id: 'sample-card-exported', title: 'Exported', render: () => card(image, { result: { outcome: 'saved', name: 'Pricing.pdf' } }) },
        { id: 'sample-card-export-refused', title: 'Export refused', render: () => card(image, { result: { outcome: 'refused', reason: t('artifact.export.writeFailed') } }) },
        { id: 'sample-card-deleting', title: 'Deleting', render: () => card(image, { deleting: true }) },
        { id: 'sample-card-delete-failed', title: 'Delete failed', render: () => card(image, { deleteFailed: true }) },
        { id: 'sample-card-read-only', title: 'Made by a newer Onlook', render: () => card(image, { artifact: { ...SAMPLE, readOnly: true } }) },
        { id: 'sample-card-legacy', title: 'An older sample', render: () => card(image, { artifact: { ...SAMPLE, readOnly: true, blockedDocuments: 2 }, isLegacy: true }) },
      ],
    },
    {
      id: 'sample-live-page',
      title: 'An opened sample’s page',
      stories: [
        { id: 'sample-live-page-reading', title: 'Reading', render: () => livePage({ outcome: 'reading' }) },
        { id: 'sample-live-page-ready', title: 'Ready', render: () => livePage({ outcome: 'ready', page: <img src={image} alt="" style={{ width: '100%', height: '100%', objectFit: 'cover', objectPosition: 'top' }} /> }) },
        { id: 'sample-live-page-missing', title: 'Missing', render: () => livePage({ outcome: 'missing' }) },
        { id: 'sample-live-page-unavailable', title: 'Unavailable', render: () => livePage({ outcome: 'unavailable' }) },
      ],
    },
  ];
}
