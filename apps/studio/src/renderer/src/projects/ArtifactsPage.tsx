import { Button } from '@astryxdesign/core/Button';
import { VStack } from '@astryxdesign/core/Layout';
import { useMemo } from 'react';
import type { ArtifactSummary } from '@studio/events';
import { SampleList } from '../canvas/sample/SampleList.js';
import { refreshArtifactListing } from '../canvas/sample/listing.js';
import { t } from '@studio/i18n';
import { recentArtifacts } from '../canvas/sample/catalogDisplay.js';

export function ArtifactsPage({ records, error }: { records: ArtifactSummary[] | null; error: boolean }): React.JSX.Element {
  const shown = useMemo(() => records === null ? null : recentArtifacts(records), [records]);
  return <VStack gap={6} data-testid="projects-artifacts-page">
    <SampleList records={shown} error={error} isProjectsView deferControls />
    {error && <Button label={t('artifact.library.retry')} variant="secondary" onClick={() => { void refreshArtifactListing(); }} />}
  </VStack>;
}
