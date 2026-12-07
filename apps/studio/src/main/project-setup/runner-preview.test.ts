import { afterAll, describe, expect, it } from 'bun:test';
import { join } from 'node:path';
import { realpathSync, writeFileSync } from 'node:fs';
import { cleanupTempFixtures, makeDirWithFiles } from '@studio/fixtures';
import type { PreviewClaim } from '@studio/events';
import { createProjectSetupService } from './runner.js';
import { createSetupState } from './state.js';

afterAll(cleanupTempFixtures);

const definition = {
  prepare: '', install: { script: '', inputs: [], outputs: [] },
  servers: [{ id: 'web', cwd: '.', start: 'portless web vite', port: 49000 }],
};

describe('the setup service owns preview resolution', () => {
  it('publishes no extra server-book change for projects without a preview URL', async () => {
    const project = makeDirWithFiles({ files: { 'server.js': '' } });
    const root = makeDirWithFiles({});
    const changes: string[] = [];
    const service = createProjectSetupService({
      state: createSetupState(() => root), env: async () => ({}),
      shell: () => undefined, report: async () => undefined,
      previewChanged: (cwd) => changes.push(cwd),
    });
    try {
      expect(service.save(project, { ...definition, servers: [{ ...definition.servers[0]!, start: 'node server.js' }] }, null).ok).toBe(true);
      expect(service.read(project).previews).toBeUndefined();
      await service.run(project, { action: 'start' });
      service.refreshPreviews(project);
      expect(service.resolvePreview(project, 49000, project)).toEqual({ kind: 'port', port: 49000 });
      expect(changes).toEqual([]);
    } finally { await service.dispose(); }
  });

  it('keeps folder matching exact for saved manual claims without watching inputs', async () => {
    const project = makeDirWithFiles({ files: { 'apps/web/package.json': '{}' } });
    const root = makeDirWithFiles({});
    const subscriptions: (() => void)[] = [];
    const service = createProjectSetupService({
      state: createSetupState(() => root), env: async () => ({}),
      report: async () => undefined,
      watchPreviewInputs: (_cwd, changed) => { subscriptions.push(changed); return () => undefined; },
    });
    try {
      const configured = { ...definition, servers: [{ ...definition.servers[0]!, cwd: 'apps/web', start: 'npm run dev', previewUrl: 'https://app.example.test/design?mode=dark' }] };
      const saved = service.save(project, configured, null);
      expect(saved.ok).toBe(true);
      const claim: PreviewClaim = { kind: 'manual', port: 49000, url: 'https://app.example.test/design?mode=dark' };
      expect(service.resolvePreview(project, 49000, join(project, 'apps/web'))).toEqual(claim);
      expect(service.resolvePreview(project, 49000, 'apps/web')).toEqual(claim);
      expect(service.resolvePreview(project, 49000, project)).toEqual({ kind: 'port', port: 49000 });
      expect(service.read(project).previews?.['web']).toEqual(claim);
      const next = service.save(project, { ...configured, servers: [{ ...configured.servers[0]!, previewUrl: 'https://new.example.test/' }] }, saved.snapshot.saved!.revision);
      expect(next.ok).toBe(true);
      expect(service.resolvePreview(project, 49000, 'apps/web')).toEqual({ kind: 'manual', port: 49000, url: 'https://new.example.test/' });
      expect(subscriptions).toEqual([]);
      await service.forget(project);
      expect(service.resolvePreview(project, 49000, 'apps/web')).toEqual({ kind: 'port', port: 49000 });
      expect(subscriptions).toEqual([]);
    } finally { await service.dispose(); }
  });

  it('ignores detected preview input subscriptions after their saved definition is replaced or forgotten', async () => {
    const project = makeDirWithFiles({ files: { 'apps/web/package.json': JSON.stringify({ scripts: { dev: 'portless web vite', serve: 'portless updated vite' } }) } });
    const root = makeDirWithFiles({});
    const proxy = makeDirWithFiles({ files: { 'proxy.port': '443', 'proxy.pid': String(process.pid), 'proxy.tls': '1', 'routes.json': '[]' } });
    const subscriptions: (() => void)[] = [];
    const notifications: string[] = [];
    const service = createProjectSetupService({
      state: createSetupState(() => root), env: async () => ({ PORTLESS_STATE_DIR: proxy }),
      shell: () => undefined, report: async () => undefined,
      changed: () => notifications.push('setup'), previewChanged: () => notifications.push('preview'),
      watchPreviewInputs: (_cwd, changed) => { subscriptions.push(changed); return () => undefined; },
    });
    try {
      const configured = { ...definition, servers: [{ ...definition.servers[0]!, cwd: 'apps/web', start: 'npm run dev' }] };
      service.save(project, configured, null);
      await service.run(project, { action: 'start' });
      expect(service.resolvePreview(project, 49000, 'apps/web')).toEqual({ kind: 'detected', port: 49000, url: 'https://web.localhost/' });
      const retired = subscriptions.at(-1)!;
      expect(retired).toBeDefined();
      const next = service.save(project, { ...configured, servers: [{ ...configured.servers[0]!, start: 'npm run serve' }] }, service.read(project).saved!.revision);
      expect(next.ok).toBe(true);
      const active = subscriptions.at(-1)!;
      expect(active).toBeDefined();
      expect(active).not.toBe(retired);
      writeFileSync(join(project, 'apps/web/package.json'), JSON.stringify({ scripts: { serve: 'portless final vite' } }));
      const before = [...notifications];
      retired();
      expect(notifications).toEqual(before);
      expect(service.resolvePreview(project, 49000, 'apps/web')).toEqual({ kind: 'detected', port: 49000, url: 'https://updated.localhost/' });
      active();
      expect(service.resolvePreview(project, 49000, 'apps/web')).toEqual({ kind: 'detected', port: 49000, url: 'https://final.localhost/' });
      expect(notifications).toEqual([...before, 'preview', 'setup']);
      await service.forget(project);
      const forgotten = [...notifications];
      active();
      retired();
      expect(notifications).toEqual(forgotten);
      expect(service.resolvePreview(project, 49000, 'apps/web')).toEqual({ kind: 'port', port: 49000 });
    } finally { await service.dispose(); }
  });

  it('uses the captured runner environment and refreshes it on the next run', async () => {
    const project = makeDirWithFiles({});
    const stateRoot = makeDirWithFiles({});
    const proxy = makeDirWithFiles({ files: { 'proxy.port': '443', 'proxy.pid': String(process.pid), 'proxy.tls': '1', 'routes.json': JSON.stringify([{ hostname: 'web.localhost', port: 49000, pid: process.pid, cwd: realpathSync(project) }]) } });
    let environment: NodeJS.ProcessEnv = { PORTLESS_HTTPS: '0', PORTLESS_PORT: '1888' };
    const service = createProjectSetupService({
      state: createSetupState(() => stateRoot), env: async () => environment,
      shell: () => undefined, report: async () => undefined,
    });
    try {
      service.save(project, definition, null);
      expect(service.resolvePreview(project, 49000)).toEqual({ kind: 'port', port: 49000 });
      expect((await service.run(project, { action: 'start' })).ok).toBe(false);
      expect(service.resolvePreview(project, 49000)).toEqual({ kind: 'port', port: 49000 });
      expect(service.read(project).previews).toBeUndefined();
      environment = { PORTLESS_STATE_DIR: proxy };
      await service.run(project, { action: 'start' });
      expect(service.resolvePreview(project, 49000)).toEqual({ kind: 'detected', port: 49000, url: 'https://web.localhost/' });
      expect(service.read(project).previews?.['web']).toEqual(service.resolvePreview(project, 49000));
      expect(service.resolvePreview(project, 49001)).toEqual({ kind: 'port', port: 49001 });
    } finally { await service.dispose(); }
  });

  it('keeps broadcasts on the resolved snapshot until an input change replaces it', async () => {
    const project = makeDirWithFiles({ files: { 'package.json': JSON.stringify({ scripts: { dev: 'portless web vite' } }) } });
    const root = makeDirWithFiles({});
    const proxy = makeDirWithFiles({ files: { 'proxy.port': '443', 'proxy.pid': String(process.pid), 'proxy.tls': '1', 'routes.json': '[]' } });
    let inputsChanged: (() => void) | undefined;
    const previews: string[] = [];
    const setups: string[] = [];
    const service = createProjectSetupService({
      state: createSetupState(() => root), env: async () => ({ PORTLESS_STATE_DIR: proxy }),
      shell: () => undefined, report: async () => undefined,
      watchPreviewInputs: (_cwd, changed) => { inputsChanged = changed; return () => undefined; },
      previewChanged: () => previews.push(service.resolvePreview(project, 49000, project).kind),
      changed: () => setups.push('setup'),
    });
    try {
      service.save(project, { ...definition, servers: [{ ...definition.servers[0]!, start: 'npm run dev' }] }, null);
      await service.run(project, { action: 'start' });
      const before = service.resolvePreview(project, 49000, project);
      expect(before).toEqual({ kind: 'detected', port: 49000, url: 'https://web.localhost/' });
      expect(inputsChanged).toBeDefined();
      const unchangedPreviews = [...previews];
      const unchangedSetups = [...setups];
      inputsChanged!();
      expect(previews).toEqual(unchangedPreviews);
      expect(setups).toEqual(unchangedSetups);
      writeFileSync(join(project, 'package.json'), JSON.stringify({ scripts: { dev: 'portless updated vite' } }));
      expect(service.read(project).previews?.['web']).toEqual(before);
      expect(service.resolvePreview(project, 49000, project)).toEqual(before);
      const published = [...previews];
      inputsChanged!();
      expect(service.resolvePreview(project, 49000, project)).toEqual({ kind: 'detected', port: 49000, url: 'https://updated.localhost/' });
      expect(previews).toEqual([...published, 'detected']);
      expect(setups).toEqual([...unchangedSetups, 'setup']);
      inputsChanged!();
      expect(previews).toEqual([...published, 'detected']);
      expect(setups).toEqual([...unchangedSetups, 'setup']);
    } finally { await service.dispose(); }
  });

  it('watches quoted portless commands and refreshes their exposed preview', async () => {
    const project = makeDirWithFiles({});
    const root = makeDirWithFiles({});
    const proxy = makeDirWithFiles({ files: { 'proxy.port': '443', 'proxy.pid': String(process.pid), 'proxy.tls': '1', 'routes.json': '[]' } });
    let inputsChanged: (() => void) | undefined;
    const notifications: string[] = [];
    const service = createProjectSetupService({
      state: createSetupState(() => root), env: async () => ({ PORTLESS_STATE_DIR: proxy }),
      shell: () => undefined, report: async () => undefined,
      changed: () => notifications.push('setup'), previewChanged: () => notifications.push('preview'),
      watchPreviewInputs: (_cwd, changed) => { inputsChanged = changed; return () => undefined; },
    });
    try {
      expect(service.save(project, { ...definition, servers: [{ ...definition.servers[0]!, start: "'portless' web vite" }] }, null).ok).toBe(true);
      await service.run(project, { action: 'start' });
      expect(service.resolvePreview(project, 49000, project)).toEqual({ kind: 'detected', port: 49000, url: 'https://web.localhost/' });
      expect(inputsChanged).toBeDefined();
      const before = [...notifications];
      inputsChanged!();
      expect(notifications).toEqual(before);
      writeFileSync(join(proxy, 'proxy.port'), '1443');
      inputsChanged!();
      const claim: PreviewClaim = { kind: 'detected', port: 49000, url: 'https://web.localhost:1443/' };
      expect(service.resolvePreview(project, 49000, project)).toEqual(claim);
      expect(service.read(project).previews?.['web']).toEqual(claim);
      expect(notifications).toEqual([...before, 'preview', 'setup']);
      inputsChanged!();
      expect(notifications).toEqual([...before, 'preview', 'setup']);
      expect(service.refreshPreviews(project)).toBe(false);
      expect(notifications).toEqual([...before, 'preview', 'setup']);
    } finally { await service.dispose(); }
  });

  it('keeps a plain npm script on its port without input-change notifications', async () => {
    const project = makeDirWithFiles({ files: { 'package.json': JSON.stringify({ scripts: { dev: 'vite' } }) } });
    const root = makeDirWithFiles({});
    const proxy = makeDirWithFiles({ files: { 'proxy.port': '443', 'proxy.pid': String(process.pid), 'proxy.tls': '1', 'routes.json': '[]' } });
    let inputsChanged: (() => void) | undefined;
    const notifications: string[] = [];
    const service = createProjectSetupService({
      state: createSetupState(() => root), env: async () => ({ PORTLESS_STATE_DIR: proxy }),
      shell: () => undefined, report: async () => undefined,
      changed: () => notifications.push('setup'), previewChanged: () => notifications.push('preview'),
      watchPreviewInputs: (_cwd, changed) => { inputsChanged = changed; return () => undefined; },
    });
    try {
      expect(service.save(project, { ...definition, servers: [{ ...definition.servers[0]!, start: 'npm run dev' }] }, null).ok).toBe(true);
      await service.run(project, { action: 'start' });
      expect(inputsChanged).toBeDefined();
      const before = [...notifications];
      inputsChanged!();
      expect(notifications).toEqual(before);
      writeFileSync(join(project, 'package.json'), JSON.stringify({ scripts: { dev: 'vite --host' } }));
      writeFileSync(join(proxy, 'routes.json'), JSON.stringify([{ hostname: 'other.localhost', port: 49001, pid: process.pid, cwd: realpathSync(project) }]));
      inputsChanged!();
      inputsChanged!();
      expect(service.refreshPreviews(project)).toBe(false);
      expect(service.resolvePreview(project, 49000, project)).toEqual({ kind: 'port', port: 49000 });
      expect(service.read(project).previews).toBeUndefined();
      expect(notifications).toEqual(before);
    } finally { await service.dispose(); }
  });

  it.each(['canceled', 'superseded'] as const)('does not apply a captured environment after its run is %s', async (ending) => {
    const project = makeDirWithFiles({});
    const stateRoot = makeDirWithFiles({});
    const proxy = makeDirWithFiles({ files: { 'proxy.port': '443', 'proxy.pid': String(process.pid), 'proxy.tls': '1', 'routes.json': JSON.stringify([{ hostname: 'web.localhost', port: 49000, pid: process.pid, cwd: realpathSync(project) }]) } });
    const capture = Promise.withResolvers<NodeJS.ProcessEnv>();
    const entered = Promise.withResolvers<void>();
    const capturedEnvironment = { PORTLESS_STATE_DIR: proxy };
    let environment = capture.promise;
    const notifications: string[] = [];
    const service = createProjectSetupService({
      state: createSetupState(() => stateRoot), env: () => { entered.resolve(); return environment; },
      shell: () => undefined, report: async () => undefined,
      changed: () => notifications.push('setup'), previewChanged: () => notifications.push('preview'),
      watchPreviewInputs: () => () => undefined,
    });
    try {
      expect(service.save(project, definition, null).ok).toBe(true);
      const running = service.run(project, { action: 'start' });
      await entered.promise;
      expect((await service.run(project, { action: 'stop' })).ok).toBe(true);
      await running;
      let currentClaim: PreviewClaim = { kind: 'port', port: 49000 };
      if (ending === 'superseded') {
        const currentProxy = makeDirWithFiles({ files: { 'proxy.port': '1443', 'proxy.pid': String(process.pid), 'proxy.tls': '1', 'routes.json': '[]' } });
        environment = Promise.resolve({ PORTLESS_STATE_DIR: currentProxy });
        await service.run(project, { action: 'start' });
        currentClaim = { kind: 'detected', port: 49000, url: 'https://web.localhost:1443/' };
      }
      expect(service.resolvePreview(project, 49000)).toEqual(currentClaim);
      const previews = service.read(project).previews;
      expect(previews).toEqual(ending === 'superseded' ? { web: currentClaim } : undefined);
      const before = [...notifications];
      capture.resolve(capturedEnvironment);
      await capture.promise;
      await running;
      expect(notifications).toEqual(before);
      expect(service.resolvePreview(project, 49000)).toEqual(currentClaim);
      expect(service.read(project).previews).toEqual(previews);
      expect(notifications).toEqual(before);

      environment = capture.promise;
      await service.run(project, { action: 'start' });
      const detectedClaim: PreviewClaim = { kind: 'detected', port: 49000, url: 'https://web.localhost/' };
      expect(service.resolvePreview(project, 49000)).toEqual(detectedClaim);
      expect(service.read(project).previews).toEqual({ web: detectedClaim });
    } finally { capture.resolve(capturedEnvironment); await service.dispose(); }
  });
});
