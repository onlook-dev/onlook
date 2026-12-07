import { expect, it, spyOn } from 'bun:test';
import { localPort, urlOrigin } from '@studio/events';
import * as serverBook from '../server/book.js';
import { views } from '../tabs/views.js';
import { frameBindings } from './bindings.js';
import { installFrameRequestGuard } from './requests.js';

it('blocks main-frame requests for sibling ports even when no navigation event fires', () => {
  let beforeRequest: Parameters<Electron.WebRequest['onBeforeRequest']>[0];
  const guest = { id: 7 } as Electron.WebContents;
  const denied: string[] = [];
  const session = { webRequest: { onBeforeRequest: (_filter: unknown, listener: typeof beforeRequest) => { beforeRequest = listener; } } } as unknown as Electron.Session;
  installFrameRequestGuard(session, id => id === guest.id ? guest : undefined, (_guest, url) => {
    denied.push(url);
    return new URL(url).port !== '4700';
  });
  const request = (url: string, resourceType: string, webContentsId = guest.id) => {
    let result: Electron.CallbackResponse | undefined;
    beforeRequest!({ url, resourceType, webContentsId } as Electron.OnBeforeRequestListenerDetails, response => { result = response; });
    return result;
  };
  expect(request('http://localhost:4700/menu', 'mainFrame')).toEqual({ cancel: true });
  expect(request('http://localhost:4701/menu', 'mainFrame')).toEqual({ cancel: false });
  expect(request('http://localhost:4701/menu', 'mainFrame', 99)).toEqual({ cancel: true });
  for (const resource of ['subFrame', 'script', 'xhr', 'image']) {
    expect(request('http://localhost:4700/resource', resource)).toEqual({});
  }
  expect(request('https://example.com/', 'mainFrame')).toEqual({});
  expect(request('https://example.com/', 'mainFrame', 99)).toEqual({});
  expect(request('https://preview.example.test:4700/menu', 'mainFrame')).toEqual({});
  expect(request('https://web.localhost:4700/menu', 'mainFrame')).toEqual({});
  expect(denied).toEqual([
    'http://localhost:4700/menu',
    'http://localhost:4701/menu',
  ]);
});

it.each(['https://preview.example.test/design', 'https://app.localhost/design'])('skips cross-project scans for unclaimed requests but guards %s and loopback', (claimedUrl) => {
  const cwd = '/frame-requests-project';
  const owner = { id: 70_017 } as Electron.WebContents;
  const guest = { id: 70_018, hostWebContents: owner, isDestroyed: () => false } as Electron.WebContents;
  const workspace = spyOn(views, 'workspaceOf').mockReturnValue(cwd);
  const ownsPage = spyOn(serverBook, 'projectOwnsPage').mockImplementation((_cwd, url) => localPort(url) !== null || urlOrigin(url) === urlOrigin(claimedUrl));
  const crossProject = spyOn(serverBook, 'portHeldByOtherProject').mockReturnValue(true);
  let beforeRequest: Parameters<Electron.WebRequest['onBeforeRequest']>[0];
  const session = { webRequest: { onBeforeRequest: (_filter: unknown, listener: typeof beforeRequest) => { beforeRequest = listener; } } } as unknown as Electron.Session;
  installFrameRequestGuard(session, id => id === guest.id ? guest : undefined, (contents, url) => frameBindings.allowsNavigation(contents, url));
  const request = (url: string, webContentsId = guest.id) => {
    let result: Electron.CallbackResponse | undefined;
    beforeRequest!({ url, resourceType: 'mainFrame', webContentsId } as Electron.OnBeforeRequestListenerDetails, response => { result = response; });
    return result;
  };
  try {
    for (const url of ['https://example.com/', 'https://unclaimed.example.test/design', 'https://web.localhost:4700/menu']) {
      expect(request(url)).toEqual({});
      expect(request(url, 99)).toEqual({});
    }
    expect(crossProject).toHaveBeenCalledTimes(0);
    for (const url of [claimedUrl, 'http://localhost:4700/menu', 'https://127.0.0.1/', 'http://[::1]:4700/', 'http://0.0.0.0:4700/']) {
      expect(request(url)).toEqual({ cancel: true });
      expect(crossProject).toHaveBeenLastCalledWith(cwd, url);
    }
    expect(crossProject).toHaveBeenCalledTimes(5);
    crossProject.mockReturnValue(false);
    expect(request(claimedUrl)).toEqual({ cancel: false });
    expect(request('http://localhost:4700/menu')).toEqual({ cancel: false });
    expect(crossProject).toHaveBeenCalledTimes(7);
  } finally {
    frameBindings.forget(owner);
    crossProject.mockRestore();
    ownsPage.mockRestore();
    workspace.mockRestore();
  }
});
