import { webContents, type WebContents } from 'electron';
import { isDeepStrictEqual } from 'node:util';
import { handle, on } from '../ipc/bridge.js';
import { IPC_EMIT, IPC_INVOKE, IPC_SEND, type ComposerDraft, type IpcPayload } from '@studio/events';
import { log } from '../log/index.js';
import { workspaceOf } from '../tabs/views.js';
import { DraftFlushCoordinator } from './flush.js';
import { readComposerDraft, writeComposerDraft } from './state.js';

const logger = log('drafts');
const flushes = new DraftFlushCoordinator((viewId, reason) => {
  logger.warn('Composer draft flush did not finish', { viewId, reason });
});

export async function flushComposerDrafts(contents?: WebContents): Promise<void> {
  const targets = contents === undefined ? webContents.getAllWebContents() : [contents];
  await Promise.all(targets
    .filter((target) => !target.isDestroyed() && workspaceOf(target.id) !== undefined)
    .map((target) => flushes.flush({
      id: target.id,
      owner: workspaceOf(target.id)!,
      isDestroyed: () => target.isDestroyed(),
      isCrashed: () => target.isCrashed(),
      request: (requestId) => {
        const payload: IpcPayload<typeof IPC_EMIT.draftFlushRequested> = { requestId };
        target.send(IPC_EMIT.draftFlushRequested, payload);
      },
      onDestroyed: (listener) => {
        target.once('destroyed', listener);
        target.once('render-process-gone', listener);
        return () => {
          target.removeListener('destroyed', listener);
          target.removeListener('render-process-gone', listener);
        };
      },
    })));
}

export function registerDraftsHandlers(onCompose?: (cwd: string) => void): void {
  handle(IPC_INVOKE.draftState, (_project, req): ComposerDraft => readComposerDraft(req.cwd), () => ({ text: '', images: [] }));
  on(IPC_SEND.draftSave, (_project, save) => {
    const previous = onCompose === undefined ? undefined : readComposerDraft(save.cwd);
    writeComposerDraft(save.cwd, save.draft);
    if (previous === undefined) return;
    const current = readComposerDraft(save.cwd);
    if ((current.text !== '' || current.images.length > 0 || (current.skills?.length ?? 0) > 0 || (current.artifacts?.length ?? 0) > 0) && !isDeepStrictEqual(previous, current)) onCompose?.(save.cwd);
  });
  on(IPC_SEND.draftFlushed, (_project, payload, event) => {
    flushes.acknowledge(event.sender.id, payload?.requestId);
  });
}
