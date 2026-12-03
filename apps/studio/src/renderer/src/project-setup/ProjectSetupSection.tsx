import { ProjectSetupBody } from './ProjectSetupPanel.js';
import { askProjectSetup, clearPreviewUrlError, saveProjectSetupPreviewUrl, selectProjectSetupReadFailed, selectProjectSetupSnapshot, useProjectSetupServerLive, useProjectSetupStore } from './store.js';

export function ProjectSetupSection(): React.JSX.Element {
  const snapshot = useProjectSetupStore(selectProjectSetupSnapshot);
  const readFailed = useProjectSetupStore(selectProjectSetupReadFailed);
  const ask = useProjectSetupStore((state) => state.ask);
  const previewUrlSave = useProjectSetupStore((state) => state.previewUrlSave);
  const isServerLive = useProjectSetupServerLive();
  return <ProjectSetupBody snapshot={snapshot} readFailed={readFailed} ask={ask} isServerLive={isServerLive}
    onAsk={() => { void askProjectSetup(); }} previewUrlSave={previewUrlSave}
    onSavePreviewUrl={(serverId, previewUrl) => { void saveProjectSetupPreviewUrl(serverId, previewUrl); }}
    onEditPreviewUrl={clearPreviewUrlError} />;
}
