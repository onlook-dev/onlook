import { afterAll, describe, expect, it } from 'bun:test';
import { realpathSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cleanupTempFixtures, makeDirWithFiles } from '@studio/fixtures';
import type { PreviewClaim, ProjectSetupSnapshot } from '@studio/events';
import { createProjectSetupService } from './runner.js';
import { createSetupState, versionDefinition } from './state.js';

afterAll(cleanupTempFixtures);

const definition = {
  prepare: '', install: { script: '', inputs: [], outputs: [] },
  servers: [
    { id: 'web', cwd: '.', start: 'npm run dev', port: 49000 },
    { id: 'manual', cwd: 'manual', start: 'node server.js', port: 49001, previewUrl: 'https://manual.example.test/design' },
  ],
};
const manual: PreviewClaim = { kind: 'manual', port: 49001, url: 'https://manual.example.test/design' };
const port: PreviewClaim = { kind: 'port', port: 49000 };
const detected: PreviewClaim = { kind: 'detected', port: 49000, url: 'https://web.localhost:1443/' };

interface Subscription {
  cwd: string;
  changed: () => void;
  unavailable: () => void;
  closed: boolean;
}

function previewFixture(options: { files?: Record<string, string>; install?: (subscription: Subscription) => void } = {}) {
  const project = realpathSync(makeDirWithFiles({ files: {
    'package.json': JSON.stringify({ scripts: { dev: 'portless web vite', serve: 'portless updated vite' } }),
    'manual/package.json': '{}',
    ...options.files,
  } }));
  const root = makeDirWithFiles({});
  const proxy = makeDirWithFiles({ files: {
    'proxy.port': '1443', 'proxy.pid': String(process.pid), 'proxy.tls': '1', 'routes.json': '[]',
  } });
  const environment: NodeJS.ProcessEnv = { PORTLESS_STATE_DIR: proxy };
  const state = createSetupState(() => root);
  const subscriptions: Subscription[] = [];
  const notifications: { kind: 'preview' | 'setup'; cwd: string; snapshot: ProjectSetupSnapshot }[] = [];
  const service = createProjectSetupService({
    state, env: async () => environment,
    shell: () => undefined, report: async () => undefined,
    changed: (cwd, snapshot) => notifications.push({ kind: 'setup', cwd, snapshot }),
    previewChanged: (cwd) => notifications.push({ kind: 'preview', cwd, snapshot: service.read(cwd) }),
    watchPreviewInputs: (cwd, changed, unavailable) => {
      const subscription = { cwd, changed, unavailable, closed: false };
      subscriptions.push(subscription);
      options.install?.(subscription);
      return () => { subscription.closed = true; };
    },
  });
  return { project, state, environment, subscriptions, notifications, service };
}

describe('preview input watch ownership in the setup service', () => {
  it('keeps a cold getter snapshot port/manual-only until an explicit refresh', async () => {
    const { project, state, notifications, service } = previewFixture();
    try {
      state.write(project, { ...state.read(project), saved: versionDefinition(definition) });
      expect(service.resolvePreview(project, 49000)).toEqual(port);
      expect(service.resolvePreview(project, 49001, 'manual')).toEqual(manual);
      expect(service.read(project).previews).toEqual({ manual });
      expect(notifications).toEqual([]);

      expect((await service.run(project, { action: 'start' })).ok).toBe(false);
      expect(service.resolvePreview(project, 49000)).toEqual(detected);
      expect(service.read(project).previews).toEqual({ web: detected, manual });
    } finally { await service.dispose(); }
  });

  it('drops only detected claims when an installed watcher fails and publishes the current snapshot', async () => {
    const { project, environment, subscriptions, notifications, service } = previewFixture();
    try {
      expect(service.save(project, definition, null).ok).toBe(true);
      expect((await service.run(project, { action: 'start' })).ok).toBe(false);
      expect(service.resolvePreview(project, 49000)).toEqual(detected);
      expect(service.read(project).previews).toEqual({ web: detected, manual });

      environment.PORTLESS_STATE_DIR = makeDirWithFiles({});
      expect(service.refreshPreviews(project)).toBe(false);
      expect(service.resolvePreview(project, 49000)).toEqual(detected);
      const active = subscriptions.at(-1)!;
      expect(active.closed).toBe(false);
      expect(active.cwd).toBe(project);
      const before = [...notifications];
      active.unavailable();

      expect(active.closed).toBe(true);
      expect(service.resolvePreview(project, 49000)).toEqual(port);
      expect(service.resolvePreview(project, 49001, 'manual')).toEqual(manual);
      const current = service.read(project);
      expect(current.previews).toEqual({ manual });
      expect(notifications).toEqual([
        ...before,
        { kind: 'preview', cwd: project, snapshot: current },
        { kind: 'setup', cwd: project, snapshot: current },
      ]);
    } finally { await service.dispose(); }
  });

  it('ignores old-owner input and failure callbacks after save and forget without suppressing the current owner', async () => {
    const { project, subscriptions, notifications, service } = previewFixture();
    try {
      expect(service.save(project, definition, null).ok).toBe(true);
      await service.run(project, { action: 'start' });
      expect(service.read(project).previews).toEqual({ web: detected, manual });
      const retired = subscriptions.at(-1)!;
      const saved = service.save(project, {
        ...definition,
        servers: definition.servers.map((server) => server.id === 'web' ? { ...server, start: 'npm run serve' } : server),
      }, service.read(project).saved!.revision);
      expect(saved.ok).toBe(true);
      const active = subscriptions.at(-1)!;
      expect(retired.closed).toBe(true);
      expect(active.closed).toBe(false);
      const updated: PreviewClaim = { kind: 'detected', port: 49000, url: 'https://updated.localhost:1443/' };
      expect(service.read(project).previews).toEqual({ web: updated, manual });

      writeFileSync(join(project, 'package.json'), JSON.stringify({ scripts: { serve: 'portless final vite' } }));
      const current = service.read(project);
      const before = [...notifications];
      for (const callback of [retired.unavailable, retired.changed]) {
        callback();
        expect(service.resolvePreview(project, 49000)).toEqual(updated);
        expect(service.read(project)).toEqual(current);
        expect(notifications).toEqual(before);
        expect(active.closed).toBe(false);
      }

      active.changed();
      const final: PreviewClaim = { kind: 'detected', port: 49000, url: 'https://final.localhost:1443/' };
      expect(service.resolvePreview(project, 49000)).toEqual(final);
      expect(service.read(project).previews).toEqual({ web: final, manual });
      expect(notifications.slice(before.length)).toEqual([
        { kind: 'preview', cwd: project, snapshot: service.read(project) },
        { kind: 'setup', cwd: project, snapshot: service.read(project) },
      ]);

      await service.forget(project);
      expect(active.closed).toBe(true);
      const forgotten = service.read(project);
      expect(forgotten.saved).toBeNull();
      expect(forgotten.previews).toBeUndefined();
      const afterForget = [...notifications];
      for (const callback of [retired.unavailable, retired.changed, active.unavailable, active.changed]) {
        callback();
        expect(service.resolvePreview(project, 49000)).toEqual(port);
        expect(service.resolvePreview(project, 49001, 'manual')).toEqual({ kind: 'port', port: 49001 });
        expect(service.read(project)).toEqual(forgotten);
        expect(notifications).toEqual(afterForget);
      }
    } finally { await service.dispose(); }
  });

  it.each(['throws', 'reports unavailable synchronously'] as const)('never publishes a detected preview when watch installation %s', async (failure) => {
    const { project, notifications, service } = previewFixture({ install: (subscription) => {
      if (failure === 'throws') throw new Error('preview inputs cannot be watched');
      subscription.unavailable();
    } });
    try {
      expect(service.save(project, definition, null).ok).toBe(true);
      expect((await service.run(project, { action: 'start' })).ok).toBe(false);
      expect(service.resolvePreview(project, 49000)).toEqual(port);
      expect(service.resolvePreview(project, 49001, 'manual')).toEqual(manual);
      expect(service.read(project).previews).toEqual({ manual });
      expect(notifications.length).toBeGreaterThan(0);
      for (const notification of notifications) {
        expect(notification.cwd).toBe(project);
        expect(notification.snapshot.previews).toEqual({ manual });
      }
      const before = [...notifications];
      expect(service.refreshPreviews(project)).toBe(false);
      expect(service.read(project).previews).toEqual({ manual });
      expect(notifications).toEqual(before);
    } finally { await service.dispose(); }
  });

  it('does not transfer a retained folder claim through a retargeted symlink before refresh', async () => {
    const { project, notifications, service } = previewFixture({ files: {
      'first/package.json': JSON.stringify({ scripts: { dev: 'portless first vite' } }),
      'second/package.json': JSON.stringify({ scripts: { dev: 'portless second vite' } }),
    } });
    const link = join(project, 'web');
    const first = join(project, 'first');
    const second = join(project, 'second');
    symlinkSync(first, link);
    try {
      expect(service.save(project, {
        ...definition,
        servers: definition.servers.map((server) => server.id === 'web' ? { ...server, cwd: 'web' } : server),
      }, null).ok).toBe(true);
      await service.run(project, { action: 'start' });
      const firstClaim: PreviewClaim = { kind: 'detected', port: 49000, url: 'https://first.localhost:1443/' };
      expect(service.resolvePreview(project, 49000, first)).toEqual(firstClaim);
      expect(service.resolvePreview(project, 49000, link)).toEqual(firstClaim);
      expect(service.read(project).previews).toEqual({ web: firstClaim, manual });

      unlinkSync(link);
      symlinkSync(second, link);
      const before = [...notifications];
      expect(service.resolvePreview(project, 49000, second)).toEqual(port);
      expect(service.resolvePreview(project, 49000, link)).toEqual(port);
      expect(service.read(project).previews).toEqual({ web: firstClaim, manual });
      expect(service.resolvePreview(project, 49000, first)).toEqual(firstClaim);
      expect(notifications).toEqual(before);

      expect(service.refreshPreviews(project)).toBe(true);
      const secondClaim: PreviewClaim = { kind: 'detected', port: 49000, url: 'https://second.localhost:1443/' };
      expect(service.resolvePreview(project, 49000, first)).toEqual(port);
      expect(service.resolvePreview(project, 49000, second)).toEqual(secondClaim);
      expect(service.resolvePreview(project, 49000, link)).toEqual(secondClaim);
      expect(service.read(project).previews).toEqual({ web: secondClaim, manual });
      expect(notifications).toEqual([
        ...before,
        { kind: 'preview', cwd: project, snapshot: service.read(project) },
      ]);
    } finally { await service.dispose(); }
  });
});
