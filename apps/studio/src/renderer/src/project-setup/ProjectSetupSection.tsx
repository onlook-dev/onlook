import { ProjectSetupBody } from './ProjectSetupPanel.js';
import { askProjectSetup, selectProjectSetupReadFailed, selectProjectSetupSnapshot, useProjectSetupStore } from './store.js';

export function ProjectSetupSection(): React.JSX.Element {
  const snapshot = useProjectSetupStore(selectProjectSetupSnapshot);
  const readFailed = useProjectSetupStore(selectProjectSetupReadFailed);
  const ask = useProjectSetupStore((state) => state.ask);
  return <ProjectSetupBody snapshot={snapshot} readFailed={readFailed} ask={ask} onAsk={() => { void askProjectSetup(); }} />;
}
