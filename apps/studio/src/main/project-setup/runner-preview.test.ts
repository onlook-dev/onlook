import { afterAll, describe, expect, it, spyOn } from 'bun:test';
import * as fs from 'node:fs';
import { join } from 'node:path';
import { cleanupTempFixtures, makeDirWithFiles } from '@studio/fixtures';
import type { PreviewClaim } from '@studio/events';
import { t } from '@studio/i18n';
import { createProjectSetupService } from './runner.js';
import { createSetupState } from './state.js';

afterAll(cleanupTempFixtures);

const definition = {
  prepare: '', install: { script: '', inputs: [], outputs: [] },
  servers: [{ id: 'web', cwd: '.', start: 'portless web vite', port: 49000 }],
};
const proxyFiles = { 'proxy.port': '443', 'proxy.pid': String(process.pid), 'proxy.tls': '1', 'routes.json': '[]' };

describe('the setup service owns preview resolution', () => {
  it('does no preview reads or subscriptions for a plain multi-server project on load, save, start and ready', async () => {
    const project = makeDirWithFiles({ files: {
      'package.json': '{"scripts":{"dev":"vite"}}', 'web/package.json': '{}', 'api/package.json': '{}', 'docs/package.json': '{}',
    } });
    const root = makeDirWithFiles({});
    const state = createSetupState(() => root);
    state.read(project);
    const changes: string[] = [];
    const reports: number[] = [];
    const service = createProjectSetupService({
      state, env: async () => process.env, shell: () => '/bin/sh',
      probe: async () => true, identify: async (_port, context) => ({ pid: process.pid, cwd: context?.workspacePath }),
      report: async (_cwd, _folder, port) => { reports.push(port); }, previewChanged: (cwd) => changes.push(cwd),
    });
    const reads = spyOn(fs, 'readFileSync');
    const watches = spyOn(fs, 'watch');
    const watchFiles = spyOn(fs, 'watchFile');
    try {
      service.refreshPreviews(project);
      const configured = { ...definition, servers: ['bun run dev', 'npm run dev', 'pnpm dev', 'yarn dev'].map((start, index) => ({
        id: `server-${index}`, cwd: ['.', 'web', 'api', 'docs'][index]!, start, port: 49000 + index,
      })) };
      expect(service.save(project, configured, null).ok).toBe(true);
      service.refreshPreviews(project);
      expect(reads).toHaveBeenCalledTimes(0);
      expect((await service.run(project, { action: 'start' })).ok).toBe(true);
      expect(reports).toEqual([49000, 49001, 49002, 49003]);
      expect(service.read(project).previews).toBeUndefined();
      const lookupReads = spyOn(state, 'read');
      try {
        expect(configured.servers.map((server) => service.resolvePreview(project, server.port, server.cwd))).toEqual(configured.servers.map((server) => ({ kind: 'port', port: server.port })));
        expect(lookupReads).toHaveBeenCalledTimes(0);
      } finally { lookupReads.mockRestore(); }
      expect(changes).toEqual([]);
      expect(reads.mock.calls.map(([path]) => String(path))).toEqual(configured.servers.map((server) => join(state.key(project), server.cwd, 'package.json')));
      expect(watches).toHaveBeenCalledTimes(0);
      expect(watchFiles).toHaveBeenCalledTimes(0);
    } finally {
      reads.mockRestore(); watches.mockRestore(); watchFiles.mockRestore();
      await service.dispose();
    }
  });

  it('keeps folder matching exact for saved manual claims and projects stale revisions to a port', async () => {
    const project = makeDirWithFiles({ files: { 'apps/web/package.json': '{}' } });
    const root = makeDirWithFiles({});
    const state = createSetupState(() => root);
    const service = createProjectSetupService({ state, report: async () => undefined });
    try {
      const configured = { ...definition, servers: [{ ...definition.servers[0]!, cwd: 'apps/web', start: 'npm run dev', previewUrl: 'https://app.example.test/design?mode=dark' }] };
      const saved = service.save(project, configured, null);
      expect(saved.ok).toBe(true);
      const claim: PreviewClaim = { kind: 'manual', port: 49000, url: 'https://app.example.test/design?mode=dark' };
      expect(service.resolvePreview(project, 49000, join(project, 'apps/web'))).toEqual(claim);
      expect(service.resolvePreview(project, 49000, 'apps/web')).toEqual(claim);
      expect(service.resolvePreview(project, 49000, project)).toEqual({ kind: 'port', port: 49000 });
      expect(service.read(project).previews).toEqual({ web: claim });
      const reads = spyOn(state, 'read').mockImplementation(() => { throw new Error('Unexpected setup decode during claim lookup'); });
      const realpaths = spyOn(fs, 'realpathSync');
      try {
        expect(service.resolvePreview(project, 49000, 'apps/web')).toEqual(claim);
        expect(service.resolvePreview(project, 49000, join(project, 'apps/web'))).toEqual(claim);
        expect(service.resolvePreview(join(project, 'unloaded'), 49000)).toEqual({ kind: 'port', port: 49000 });
        expect(realpaths).toHaveBeenCalledTimes(0);
      } finally { reads.mockRestore(); realpaths.mockRestore(); }
      const next = service.save(project, { ...configured, servers: [{ ...configured.servers[0]!, previewUrl: 'https://new.example.test/' }] }, saved.snapshot.saved!.revision);
      expect(next.ok).toBe(true);
      expect(service.resolvePreview(project, 49000, 'apps/web')).toEqual({ kind: 'manual', port: 49000, url: 'https://new.example.test/' });
      state.write(project, { ...state.read(project), saved: saved.snapshot.saved });
      expect(service.resolvePreview(project, 49000, 'apps/web')).toEqual({ kind: 'port', port: 49000 });
      expect(service.read(project).previews).toBeUndefined();
      service.refreshPreviews(project);
      expect(service.resolvePreview(project, 49000, 'apps/web')).toEqual(claim);
      await service.forget(project);
      expect(service.resolvePreview(project, 49000, 'apps/web')).toEqual({ kind: 'port', port: 49000 });
    } finally { await service.dispose(); }
  });

  it('uses the captured runner environment and refreshes only on load, save or the next Start, never ready', async () => {
    const project = makeDirWithFiles({});
    const root = makeDirWithFiles({});
    const proxy = makeDirWithFiles({ files: proxyFiles });
    let environment: NodeJS.ProcessEnv = {};
    const reports: PreviewClaim[] = [];
    const notifications: string[] = [];
    const service = createProjectSetupService({
      state: createSetupState(() => root), env: async () => environment, shell: () => '/bin/sh',
      probe: async () => true, identify: async (_port, context) => {
        fs.writeFileSync(join(proxy, 'proxy.port'), '2443');
        return { pid: process.pid, cwd: context?.workspacePath };
      },
      report: async () => { reports.push(service.resolvePreview(project, 49000)); },
      previewChanged: () => notifications.push('preview'),
    });
    try {
      expect(service.save(project, definition, null).ok).toBe(true);
      expect((await service.run(project, { action: 'start' })).ok).toBe(true);
      expect(service.resolvePreview(project, 49000)).toEqual({ kind: 'port', port: 49000 });
      environment = { ...process.env, PORTLESS_STATE_DIR: proxy };
      fs.writeFileSync(join(proxy, 'proxy.port'), '1443');
      expect((await service.run(project, { action: 'start' })).ok).toBe(true);
      const detected: PreviewClaim = { kind: 'detected', port: 49000, url: 'https://web.localhost:1443/' };
      expect(service.resolvePreview(project, 49000)).toEqual(detected);
      expect(service.read(project).previews).toEqual({ web: detected });
      expect(reports).toEqual([{ kind: 'port', port: 49000 }, detected]);
      expect(notifications).toEqual(['preview']);
      expect((await service.run(project, { action: 'start' })).ok).toBe(true);
      const updated: PreviewClaim = { kind: 'detected', port: 49000, url: 'https://web.localhost:2443/' };
      expect(service.read(project).previews).toEqual({ web: updated });
      expect(reports).toEqual([{ kind: 'port', port: 49000 }, detected, updated]);
      expect(notifications).toEqual(['preview', 'preview']);
      expect(service.resolvePreview(project, 49001)).toEqual({ kind: 'port', port: 49001 });
    } finally { await service.dispose(); }
  });

  it('refuses a conflicting manual preview at save with a distinct message, without replacing the saved revision', async () => {
    const project = makeDirWithFiles({});
    const root = makeDirWithFiles({});
    const service = createProjectSetupService({ state: createSetupState(() => root), previewBlocked: () => true, report: async () => undefined });
    try {
      const first = service.save(project, definition, null);
      expect(first.ok).toBe(true);
      const saved = service.save(project, { ...definition, servers: [{ ...definition.servers[0]!, previewUrl: 'https://held.test/' }] }, first.snapshot.saved!.revision);
      expect(saved).toMatchObject({ ok: false, reason: t('projectSetup.preview.conflict') });
      expect(saved.snapshot.saved).toEqual(first.snapshot.saved);
      if (!saved.ok) expect(saved.reason).not.toBe(t('projectSetup.preview.invalid'));
    } finally { await service.dispose(); }
  });

  it('preserves an unchanged occupied preview through unrelated saves and a peer preview edit', async () => {
    const project = makeDirWithFiles({ files: { 'api/package.json': '{}' } });
    const root = makeDirWithFiles({});
    let blocked = false;
    const service = createProjectSetupService({ state: createSetupState(() => root), previewBlocked: (_cwd, url) => blocked && new URL(url).hostname === 'held.test', report: async () => undefined });
    const url = 'https://held.test/design';
    try {
      let saved = service.save(project, { ...definition, servers: [
        { ...definition.servers[0]!, start: 'npm run dev', previewUrl: url },
        { id: 'api', cwd: 'api', start: 'npm run dev', port: 49001 },
      ] }, null);
      expect(saved.ok).toBe(true);
      blocked = true;
      for (const change of ['prepare', 'install', 'start', 'peer'] as const) {
        const next = structuredClone(saved.snapshot.saved!.definition);
        if (change === 'prepare') next.prepare = 'export MODE=development';
        else if (change === 'install') next.install.script = 'npm install';
        else if (change === 'start') next.servers[0]!.start = 'npm run dev -- --host';
        else next.servers[1]!.previewUrl = 'https://available.test/api';
        saved = service.save(project, next, saved.snapshot.saved!.revision);
        expect(saved.ok).toBe(true);
        expect(saved.snapshot.saved!.definition).toEqual(next);
        expect(saved.snapshot.previews?.web).toEqual({ kind: 'conflict', port: 49000, url, heldBy: 'another-project' });
        expect(service.resolvePreview(project, 49000)).toEqual({ kind: 'port', port: 49000 });
      }
      const changed = structuredClone(saved.snapshot.saved!.definition);
      changed.servers[0]!.previewUrl = 'https://held.test/changed';
      const refused = service.save(project, changed, saved.snapshot.saved!.revision);
      expect(refused).toMatchObject({ ok: false, reason: t('projectSetup.preview.conflict') });
      expect(refused.snapshot.saved).toEqual(saved.snapshot.saved);
      delete changed.servers[0]!.previewUrl;
      const cleared = service.save(project, changed, saved.snapshot.saved!.revision);
      expect(cleared.ok).toBe(true);
      expect(cleared.snapshot.previews?.web).toBeUndefined();
    } finally { await service.dispose(); }
  });

  it('drops a conflicting detected address and still prepares, starts and reports its port', async () => {
    const project = makeDirWithFiles({});
    const root = makeDirWithFiles({});
    const proxy = makeDirWithFiles({ files: proxyFiles });
    const reports: PreviewClaim[] = [];
    const service = createProjectSetupService({
      state: createSetupState(() => root), env: async () => ({ ...process.env, PORTLESS_STATE_DIR: proxy }), shell: () => '/bin/sh',
      probe: async () => true, identify: async (_port, context) => ({ pid: process.pid, cwd: context?.workspacePath }),
      previewBlocked: () => true,
      report: async () => { reports.push(service.resolvePreview(project, 49000)); },
    });
    try {
      expect(service.save(project, definition, null).ok).toBe(true);
      expect((await service.run(project, { action: 'start' })).ok).toBe(true);
      expect(reports).toEqual([{ kind: 'port', port: 49000 }]);
      expect(service.read(project).previews).toEqual({ web: { kind: 'conflict', port: 49000, url: 'https://web.localhost/', heldBy: 'another-project' } });
      expect(() => service.admitPreview(project, 49000, project)).not.toThrow();
    } finally { await service.dispose(); }
  });

  for (const kind of ['manual', 'detected'] as const) {
    it(`keeps a late ${kind} conflict explicit without preventing Start or admission and clears it on the next Start`, async () => {
      const project = makeDirWithFiles({});
      const root = makeDirWithFiles({});
      const proxy = makeDirWithFiles({ files: proxyFiles });
      let blocked = false;
      let refuseAtReport = true;
      const reports: PreviewClaim[] = [];
      const service = createProjectSetupService({
        state: createSetupState(() => root), env: async () => ({ PORTLESS_STATE_DIR: proxy }), shell: () => '/bin/sh',
        probe: async () => true, identify: async (_port, context) => ({ pid: process.pid, cwd: context?.workspacePath }),
        previewBlocked: () => blocked,
        report: async () => {
          blocked = refuseAtReport;
          service.admitPreview(project, 49000, project);
          reports.push(service.resolvePreview(project, 49000));
        },
      });
      try {
        const configured = { ...definition, servers: [{ ...definition.servers[0]!, ...(kind === 'manual' ? { previewUrl: 'https://web.localhost/' } : {}) }] };
        expect(service.save(project, configured, null).ok).toBe(true);
        const started = await service.run(project, { action: 'start' });
        expect(started.ok).toBe(true);
        expect(started.snapshot.previews).toEqual({ web: { kind: 'conflict', port: 49000, url: 'https://web.localhost/', heldBy: 'another-project' } });
        expect(service.claimsPreview(project, 'https://web.localhost/design')).toBe(true);
        expect(service.claimsPreview(project, 'https://unknown.localhost/design')).toBe(false);
        expect(reports).toEqual([{ kind: 'port', port: 49000 }]);
        expect(() => service.admitPreview(project, 49000, project)).not.toThrow();
        blocked = false;
        refuseAtReport = false;
        const restarted = await service.run(project, { action: 'start' });
        expect(restarted.ok).toBe(true);
        expect(restarted.snapshot.previews).toEqual({ web: { kind, port: 49000, url: 'https://web.localhost/' } });
        expect(reports).toEqual([{ kind: 'port', port: 49000 }, { kind, port: 49000, url: 'https://web.localhost/' }]);
      } finally { await service.dispose(); }
    });
  }

  for (const ending of ['canceled', 'superseded']) {
    it(`does not apply a captured environment after its run is ${ending}`, async () => {
      const project = makeDirWithFiles({});
      const root = makeDirWithFiles({});
      const proxy = makeDirWithFiles({ files: proxyFiles });
      const capture = Promise.withResolvers<NodeJS.ProcessEnv>();
      const entered = Promise.withResolvers<void>();
      const capturedEnvironment = { PORTLESS_STATE_DIR: proxy };
      let environment = capture.promise;
      const notifications: string[] = [];
      const service = createProjectSetupService({
        state: createSetupState(() => root), env: () => { entered.resolve(); return environment; },
        shell: () => undefined, report: async () => undefined,
        changed: () => notifications.push('setup'), previewChanged: () => notifications.push('preview'),
      });
      try {
        expect(service.save(project, definition, null).ok).toBe(true);
        const running = service.run(project, { action: 'start' });
        await entered.promise;
        expect((await service.run(project, { action: 'stop' })).ok).toBe(true);
        await running;
        let currentClaim: PreviewClaim = { kind: 'port', port: 49000 };
        if (ending === 'superseded') {
          const currentProxy = makeDirWithFiles({ files: { ...proxyFiles, 'proxy.port': '1443' } });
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
        environment = capture.promise;
        await service.run(project, { action: 'start' });
        const detected: PreviewClaim = { kind: 'detected', port: 49000, url: 'https://web.localhost/' };
        expect(service.resolvePreview(project, 49000)).toEqual(detected);
        expect(service.read(project).previews).toEqual({ web: detected });
      } finally { capture.resolve(capturedEnvironment); await service.dispose(); }
    });
  }
});
