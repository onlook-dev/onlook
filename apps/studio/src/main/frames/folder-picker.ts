import { basename, win32 } from 'node:path';
import { t } from '@studio/i18n';
import type { PickFolderRequest, PickFolderResult } from '@studio/events';
import { isWslPath, wslProject } from '../env/wsl.js';
import { listWslDistributions, openWslDistribution, wslDirectoryExists } from '../env/wsl-distros.js';

interface PickerDeps {
  platform: NodeJS.Platform;
  wslEnabled: boolean;
  open: (options: Electron.OpenDialogOptions) => Promise<Electron.OpenDialogReturnValue>;
  message: (options: Electron.MessageBoxOptions) => Promise<Electron.MessageBoxReturnValue>;
  distributions?: typeof listWslDistributions;
  distributionRoot?: typeof openWslDistribution;
  directoryExists?: typeof wslDirectoryExists;
}

const canceled: PickFolderResult = { canceled: true };

/** The same picker is used by Add codebase, the switcher and Import project. The ordinary OS dialog stays unchanged without WSL. */
export async function pickProjectFolder(req: PickFolderRequest, deps: PickerDeps): Promise<PickFolderResult> {
  const wsl = deps.platform === 'win32' && deps.wslEnabled;
  const wslOnly = req.location === 'wsl';
  let defaultPath: string | undefined;
  const warn = async (message: string, detail: string): Promise<PickFolderResult> => {
    await deps.message({ title: t('app.name'), type: 'warning', message, detail, buttons: [t('project.dialog.wslClose')] });
    return canceled;
  };

  if (wsl) {
    const distros = await (deps.distributions ?? listWslDistributions)(deps.platform);
    if (distros.length > 0) {
      const locations = wslOnly ? distros : [undefined, ...distros];
      const cancelId = locations.length;
      const selected = await deps.message({
        title: t('app.name'), type: 'question', message: t('project.dialog.wslLocation'),
        detail: t('project.dialog.wslLocationDetail'),
        buttons: [...locations.map((distro) => distro === undefined
          ? t('project.dialog.windowsFolders') : t('project.dialog.wslDistro', { distro })), t('project.dialog.wslCancel')],
        defaultId: 0, cancelId,
      });
      if (selected.response < 0 || selected.response >= cancelId) return canceled;
      const distro = locations[selected.response];
      if (distro !== undefined) {
        defaultPath = await (deps.distributionRoot ?? openWslDistribution)(distro);
        if (defaultPath === undefined) return warn(t('project.dialog.wslUnavailable'), t('project.dialog.wslUnavailableDetail', { distro }));
      }
    } else if (wslOnly) {
      return warn(t('project.dialog.wslUnavailable'), t('project.dialog.wslNoDistros'));
    }
  } else if (wslOnly) {
    return warn(t('project.dialog.wslUnavailable'), t('project.dialog.wslDisabled'));
  }

  const result = await deps.open({
    title: req.title,
    buttonLabel: req.buttonLabel,
    properties: ['openDirectory', 'createDirectory'],
    ...(defaultPath === undefined ? {} : { defaultPath }),
  });
  const [path] = result.filePaths;
  if (result.canceled || !path) return canceled;
  if (isWslPath(path, deps.platform)) {
    if (!wsl) return warn(t('project.dialog.wslUnavailable'), t('project.dialog.wslDisabled'));
    let normalized: string | undefined;
    try { normalized = wslProject(path, deps.platform, true)?.hostPath; } catch {}
    if (normalized === undefined || !await (deps.directoryExists ?? wslDirectoryExists)(normalized)) {
      return warn(t('project.dialog.wslInvalidFolder'), t('project.dialog.wslInvalidFolderDetail'));
    }
    return { canceled: false, folder: { path: normalized, name: win32.basename(normalized), runtime: 'wsl' } };
  }
  // Windows can silently open its last location when a network share becomes unavailable.
  if (wslOnly || defaultPath !== undefined) return warn(t('project.dialog.wslInvalidFolder'), t('project.dialog.wslInvalidFolderDetail'));
  return { canceled: false, folder: { path, name: deps.platform === 'win32' ? win32.basename(path) : basename(path) } };
}
