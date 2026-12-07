import { normalizePreviewUrl, type IpcRequest, type ProjectSetupResult, type ProjectSetupSnapshot } from '@studio/events';
import { t } from '@studio/i18n';

interface PreviewSettingsDeps {
  read(cwd: string): ProjectSetupSnapshot;
  save(cwd: string, definition: unknown, expectedRevision: string): ProjectSetupResult;
}

export function savePreviewUrl(deps: PreviewSettingsDeps, cwd: string, request: IpcRequest<'projectSetup:preview-url'>): ProjectSetupResult {
  const snapshot = deps.read(cwd);
  const fail = (reason: string): ProjectSetupResult => ({ ok: false, snapshot, reason });
  if (!request || typeof request.serverId !== 'string' || typeof request.expectedRevision !== 'string' || typeof request.previewUrl !== 'string') {
    return fail(t('projectSetup.preview.invalid'));
  }
  const saved = snapshot.saved;
  if (saved === null || saved.revision !== request.expectedRevision) return fail(t('projectSetup.failure.staleRevision'));
  if (!saved.definition.servers.some((server) => server.id === request.serverId)) return fail(t('projectSetup.failure.invalidServer'));
  const previewUrl = request.previewUrl.trim() === '' ? undefined : normalizePreviewUrl(request.previewUrl);
  if (previewUrl === null) return fail(t('projectSetup.preview.invalid'));
  return deps.save(cwd, {
    ...saved.definition,
    servers: saved.definition.servers.map((server) => {
      if (server.id !== request.serverId) return server;
      const { previewUrl: _previous, ...rest } = server;
      return { ...rest, ...(previewUrl === undefined ? {} : { previewUrl }) };
    }),
  }, request.expectedRevision);
}
