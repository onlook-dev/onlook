import { afterAll, expect, mock, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { app } from 'electron';
import { readIdentity, resetIdentityCache, writeIdentity } from '../identity/store.js';
import { createFakeProvider } from './provider-fake.js';

const provider = createFakeProvider({ session: true });
const pictures: Array<{ url: string; finish(value: string | null): void; fail(error: Error): void }> = [];
const focus = mock(() => {});
const restore = mock(() => {});
const originalFocus = app.focus;
app.focus = focus;
mock.module('@onlook/cloud-provider', () => provider.module);
mock.module('../window/host.js', () => ({ everyRenderer: () => [], restoreAllMinimized: restore }));
mock.module('../tabs/broadcast.js', () => ({ broadcastToRenderers: () => {} }));
mock.module('../telemetry/index.js', () => ({ capture: () => {}, identifyPerson: () => {}, resetTelemetryIdentity: () => {} }));
mock.module('../log/index.js', () => ({ log: () => ({ warn: () => {} }) }));
mock.module('../identity/picture.js', () => ({ resolvePicture: (url: string) => new Promise<string | null>((finish, fail) => { pictures.push({ url, finish, fail }); }) }));

const savedRoot = process.env['STUDIO_STATE_ROOT'];
const root = mkdtempSync(join(tmpdir(), 'studio-session-reports-'));
process.env['STUDIO_STATE_ROOT'] = root;
resetIdentityCache();
afterAll(() => {
  app.focus = originalFocus;
  resetIdentityCache();
  if (savedRoot === undefined) delete process.env['STUDIO_STATE_ROOT'];
  else process.env['STUDIO_STATE_ROOT'] = savedRoot;
  rmSync(root, { recursive: true, force: true });
});

test('launch and deferred token identities never focus or restart sync, and stale profile results cannot replace the current account', async () => {
  const first = { source: 'provider' as const, subject: 'account-a', email: 'a@example.test', pictureUrl: 'https://example.test/a.png' };
  const second = { source: 'provider' as const, subject: 'account-b', email: 'b@example.test', pictureUrl: 'https://example.test/b.png' };
  writeIdentity(first);
  const { initializeOnlook, disposeOnlook } = await import('./index.js');
  await initializeOnlook();
  const report = provider.options!.onIdentity!;
  report(first);
  provider.setSession(true);
  report({ ...first, name: 'Updated name' });
  expect(provider.sessions).toEqual([true]);
  expect(provider.calls.filter((call) => call === 'createOnlookClient')).toHaveLength(1);
  expect(focus).not.toHaveBeenCalled();
  expect(restore).not.toHaveBeenCalled();
  expect(provider.publisher.snapshot().profile?.name).toBe('Updated name');

  pictures.at(-1)!.finish(null);
  await Promise.resolve();
  const failedCount = pictures.length;
  provider.setSession(true);
  expect(pictures).toHaveLength(failedCount + 1);
  const omittedPicture = pictures.at(-1)!;
  report({ ...first, pictureUrl: undefined });
  omittedPicture.finish('discarded-picture');
  await Promise.resolve();
  report(first);
  expect(pictures).toHaveLength(failedCount + 2);
  const firstPicture = pictures.at(-1)!;

  report(second);
  expect(provider.sessions).toEqual([true, false, true]);
  const secondPicture = pictures.find((picture) => picture.url === second.pictureUrl)!;
  firstPicture.finish('old-picture');
  await Promise.resolve();
  expect(provider.publisher.snapshot().profile).toEqual({ name: null, email: second.email, picture: null });
  secondPicture.finish('current-picture');
  await Promise.resolve();
  expect(provider.publisher.snapshot().profile?.picture).toBe('current-picture');

  report({ ...second, pictureUrl: 'https://example.test/new.png' });
  pictures.at(-1)!.fail(new Error('picture unavailable'));
  await Promise.resolve();
  const rejectedCount = pictures.length;
  provider.setSession(true);
  expect(pictures).toHaveLength(rejectedCount + 1);
  const pending = pictures.at(-1)!;
  provider.setSession(false, 'signed-out');
  pending.finish('signed-out-picture');
  await Promise.resolve();
  expect(readIdentity()).toBeNull();
  expect(provider.publisher.snapshot().profile).toBeNull();

  report(first);
  provider.setSession(true);
  report({ ...first, pictureUrl: 'https://example.test/last.png' });
  const retiring = pictures.at(-1)!;
  await disposeOnlook();
  const before = provider.publisher.snapshot();
  retiring.finish('disposed-picture');
  report(second);
  await Promise.resolve();
  expect(provider.publisher.snapshot()).toBe(before);
  expect(readIdentity()?.subject).toBe(first.subject);
  expect(focus).not.toHaveBeenCalled();
  expect(restore).not.toHaveBeenCalled();
});
