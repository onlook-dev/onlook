import { expect, it } from 'bun:test';
import { onFrameReloadRequest, requestFrameReload, scheduleFrameReload } from './reloadRequests.js';

it('tells each listener which Frames to reload, until it stops listening', () => {
  const heard: string[][] = [];
  const stop = onFrameReloadRequest((ids) => heard.push([...ids]));
  requestFrameReload(['a', 'b']);
  stop();
  requestFrameReload(['c']);
  expect(heard).toEqual([['a', 'b']]);
});

it('reloads each Frame once for presses inside one wait', async () => {
  const heard: string[][] = [];
  const stop = onFrameReloadRequest((ids) => heard.push([...ids].sort()));
  scheduleFrameReload(['a'], 5);
  scheduleFrameReload(['a', 'b'], 5);
  await new Promise((resolve) => setTimeout(resolve, 20));
  stop();
  expect(heard).toEqual([['a', 'b']]);
});
