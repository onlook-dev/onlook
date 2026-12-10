import { localPort } from '@studio/events';
import { projectClaimsPage } from '../server/book.js';
import { workspaceOf } from '../tabs/views.js';

export function installFrameRequestGuard(
  session: Electron.Session,
  guestFor: (id: number) => Electron.WebContents | undefined,
  allows: (guest: Electron.WebContents, url: string) => boolean,
): void {
  session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (request, callback) => {
    if (request.resourceType !== 'mainFrame') {
      callback({});
      return;
    }
    const guest = request.webContentsId === undefined ? undefined : guestFor(request.webContentsId);
    const owner = guest?.hostWebContents;
    const cwd = owner == null ? undefined : workspaceOf(owner.id);
    if (localPort(request.url) === null && (cwd === undefined || !projectClaimsPage(cwd, request.url))) {
      callback({});
      return;
    }
    callback({ cancel: guest === undefined || !allows(guest, request.url) });
  });
}
