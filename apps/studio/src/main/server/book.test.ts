import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it, spyOn } from 'bun:test';
import type { PreviewClaim, ServerPortMeasurement } from '@studio/events';
import { t } from '@studio/i18n';
import { createSetupState } from '../project-setup/state.js';
import { initializeProjectSetup, projectSetupService, resetProjectSetupForTesting } from '../project-setup/service.js';
import { cleanupTempFixtures, makeWorkspaceRoot, restoreWorkspaceRoot } from '@studio/fixtures';
import {
  createServerEntry,
  discriminatePortReport,
  entryForFolder,
  extendServerEntry,
  forgetServerBookProject,
  invalidatePortMeasurements,
  moveServerEntryPort,
  portHeldByOtherProject,
  previewHeldByOtherProject,
  projectOwnsPage,
  portMeasurementInvalidator,
  recordPortMeasurement,
  removeServerEntry,
  resetServerBookCache,
  serverBookEntries,
} from './book.js';

afterAll(() => {
  restoreWorkspaceRoot();
  cleanupTempFixtures();
});

function useOwnWorkspaceRoot(name: string): { root: string; worktree: string; folder: string } {
  const root = makeWorkspaceRoot({ name: `server-book-${name}` });
  process.env['STUDIO_WORKSPACE_ROOT'] = root;
  resetServerBookCache();
  // Real directories: normalizePath's realpath arm only fires for paths that exist.
  const worktree = join(root, 'repo', 'main');
  const folder = worktree;
  mkdirSync(worktree, { recursive: true });
  return { root, worktree, folder };
}

describe('the server book — recording, proven first', () => {
  for (const [admission, conflict] of [
    ['create', true], ['create', false], ['extend', true], ['extend', false], ['move', true], ['move', false],
  ] as const) {
    it(`${admission} admits a pre-saved manual preview only when its origin is available, conflict ${conflict}`, async () => {
      const { root, worktree } = useOwnWorkspaceRoot(`manual-origin-admission-${admission}-${conflict}`);
      const owner = join(root, 'repo', 'owner');
      mkdirSync(owner, { recursive: true });
      resetProjectSetupForTesting();
      initializeProjectSetup({
        state: createSetupState(() => root), env: async () => ({}),
        shell: () => undefined, report: async () => undefined,
        previewBlocked: portHeldByOtherProject,
      });
      const service = projectSetupService();
      const previewUrl = `https://${conflict ? 'shared' : 'available'}.localhost/design`;
      const page = new URL('/next?mode=dark', previewUrl).href;
      const preview: PreviewClaim = { kind: 'manual', port: 49000, url: previewUrl };
      const definition = { prepare: '', install: { script: '', inputs: [], outputs: [] }, servers: [{ id: 'web', cwd: '.', start: 'node server.js', port: 49000, previewUrl }] };
      try {
        expect(service.save(owner, { ...definition, servers: [{ id: 'owner', cwd: '.', start: 'node server.js', port: 49001, previewUrl: 'https://shared.localhost/' }] }, null).ok).toBe(true);
        const saved = service.save(worktree, definition, null);
        expect(saved.ok).toBe(true);
        expect(saved.snapshot.previews).toEqual({ web: preview });
        expect(service.resolvePreview(worktree, 49000, worktree)).toEqual(preview);
        expect(serverBookEntries(owner)).toEqual([]);
        expect(serverBookEntries(worktree)).toEqual([]);
        expect(projectOwnsPage(owner, page)).toBe(false);
        expect(projectOwnsPage(worktree, page)).toBe(false);

        createServerEntry(owner, { folder: owner, port: 49001, ownership: 'agent-started' });
        const ownerBefore = serverBookEntries(owner);
        expect(ownerBefore).toHaveLength(1);
        expect(ownerBefore[0]!.ports[0]!.preview).toEqual({ kind: 'manual', port: 49001, url: 'https://shared.localhost/' });
        expect(projectOwnsPage(owner, 'https://shared.localhost/next')).toBe(true);
        const existing = admission === 'create' ? undefined : createServerEntry(worktree, { folder: worktree, port: 49002, ownership: 'agent-started' });
        const before = serverBookEntries(worktree);
        const admit = () => {
          if (admission === 'create') {
            createServerEntry(worktree, { folder: worktree, port: 49000, ownership: 'agent-started' });
          } else if (admission === 'extend') {
            extendServerEntry(worktree, existing!.id, 49000);
          } else {
            moveServerEntryPort(worktree, existing!.id, { from: 49002, to: 49000 });
          }
        };

        if (conflict) {
          expect(admit).toThrow(t('projectSetup.preview.conflict'));
          expect(serverBookEntries(worktree)).toEqual(before);
          expect(service.read(worktree).previews).toBeUndefined();
          expect(service.resolvePreview(worktree, 49000, worktree)).toEqual({ kind: 'port', port: 49000 });
        } else {
          expect(admit).not.toThrow();
          const entries = serverBookEntries(worktree);
          expect(entries).toHaveLength(1);
          if (existing) expect(entries[0]!.id).toBe(existing.id);
          expect(entries[0]!.ports).toEqual((admission === 'extend' ? [49002, 49000] : [49000]).map((port) => ({
            port, measured: 'unverified', everLive: false,
            preview: port === 49000 ? preview : { kind: 'port', port },
          })));
          expect(service.read(worktree).previews).toEqual({ web: preview });
          expect(service.resolvePreview(worktree, 49000, worktree)).toEqual(preview);
        }
        expect(service.read(worktree).saved).toEqual(saved.snapshot.saved);
        expect(projectOwnsPage(worktree, page)).toBe(!conflict);
        expect(serverBookEntries(owner)).toEqual(ownerBefore);
        expect(projectOwnsPage(owner, 'https://shared.localhost/next')).toBe(true);
      } finally {
        await service.dispose();
        resetProjectSetupForTesting();
      }
    });

    it(`${admission} keeps a book entry for a pre-resolved detected preview with conflict ${conflict}`, async () => {
      const { root, worktree } = useOwnWorkspaceRoot(`cached-origin-admission-${admission}`);
      const owner = join(root, 'repo', 'owner');
      const proxy = join(root, 'proxy');
      mkdirSync(owner, { recursive: true });
      mkdirSync(proxy);
      writeFileSync(join(proxy, 'proxy.port'), '443');
      writeFileSync(join(proxy, 'proxy.pid'), String(process.pid));
      writeFileSync(join(proxy, 'proxy.tls'), '1');
      writeFileSync(join(proxy, 'routes.json'), '[]');
      resetProjectSetupForTesting();
      initializeProjectSetup({
        state: createSetupState(() => root), env: async () => ({ PORTLESS_STATE_DIR: proxy }),
        shell: () => '/bin/sh', probe: async () => true,
        identify: async () => ({ pid: 12345, cwd: worktree }),
        report: async () => undefined,
        previewBlocked: portHeldByOtherProject,
      });
      const service = projectSetupService();
      const previewUrl = `https://${conflict ? 'shared' : 'available'}.localhost/`;
      const page = `${previewUrl}design?mode=dark`;
      const definition = {
        prepare: '', install: { script: '', inputs: [], outputs: [] },
        servers: [{ id: 'web', cwd: '.', start: `portless ${conflict ? 'shared' : 'available'} vite`, port: 49000 }],
      };
      try {
        expect(service.save(owner, { ...definition, servers: [{ id: 'owner', cwd: '.', start: 'node server.js', port: 49001, previewUrl: 'https://shared.localhost/' }] }, null).ok).toBe(true);
        expect(service.save(worktree, definition, null).ok).toBe(true);
        const started = await service.run(worktree, { action: 'start' });
        expect(started.ok).toBe(true);
        expect(started.snapshot.state).toBe('running');
        const detected: PreviewClaim = { kind: 'detected', port: 49000, url: previewUrl };
        expect(started.snapshot.previews).toEqual({ web: detected });
        expect(service.resolvePreview(worktree, 49000, worktree)).toEqual(detected);
        expect(serverBookEntries(owner)).toEqual([]);
        expect(serverBookEntries(worktree)).toEqual([]);
        expect(projectOwnsPage(owner, page)).toBe(false);
        expect(projectOwnsPage(worktree, page)).toBe(false);

        createServerEntry(owner, { folder: owner, port: 49001, ownership: 'agent-started' });
        const ownerBefore = serverBookEntries(owner);
        const existing = admission === 'create' ? undefined : createServerEntry(worktree, { folder: worktree, port: 49002, ownership: 'agent-started' });
        expect(projectOwnsPage(owner, page)).toBe(conflict);
        expect(projectOwnsPage(worktree, page)).toBe(false);
        if (admission === 'create') {
          createServerEntry(worktree, { folder: worktree, port: 49000, ownership: 'agent-started' });
        } else if (admission === 'extend') {
          extendServerEntry(worktree, existing!.id, 49000);
        } else {
          moveServerEntryPort(worktree, existing!.id, { from: 49002, to: 49000 });
        }

        const expected: PreviewClaim = conflict ? { kind: 'port', port: 49000 } : detected;
        expect(service.resolvePreview(worktree, 49000, worktree)).toEqual(expected);
        expect(service.read(worktree).previews).toEqual(conflict ? undefined : { web: detected });
        const entries = serverBookEntries(worktree);
        expect(entries).toHaveLength(1);
        if (existing) expect(entries[0]!.id).toBe(existing.id);
        expect(entries[0]!.ports).toEqual((admission === 'extend' ? [49002, 49000] : [49000]).map((port) => ({
          port, measured: 'unverified', everLive: false,
          preview: port === 49000 ? expected : { kind: 'port', port },
        })));
        expect(projectOwnsPage(worktree, page)).toBe(!conflict);
        service.refreshPreviews(worktree);
        expect(service.resolvePreview(worktree, 49000, worktree)).toEqual(expected);
        expect(serverBookEntries(worktree)).toEqual(entries);
        expect(projectOwnsPage(owner, 'https://shared.localhost/design')).toBe(true);
        expect(serverBookEntries(owner)).toEqual(ownerBefore);
      } finally {
        await service.dispose();
        resetProjectSetupForTesting();
      }
    });
  }

  it('rejects a manual preview conflict at save without changing either project and accepts an available origin', async () => {
    const { root, worktree } = useOwnWorkspaceRoot('manual-preview-save-conflict');
    const owner = join(root, 'repo', 'owner');
    mkdirSync(owner, { recursive: true });
    resetProjectSetupForTesting();
    initializeProjectSetup({
      state: createSetupState(() => root), env: async () => ({}),
      shell: () => undefined, report: async () => undefined,
      previewBlocked: portHeldByOtherProject,
    });
    const service = projectSetupService();
    const definition = { prepare: '', install: { script: '', inputs: [], outputs: [] }, servers: [{ id: 'web', cwd: '.', start: 'node server.js', port: 49000 }] };
    try {
      expect(service.save(owner, { ...definition, servers: [{ id: 'owner', cwd: '.', start: 'node server.js', port: 49001, previewUrl: 'https://held.localhost/' }] }, null).ok).toBe(true);
      createServerEntry(owner, { folder: owner, port: 49001, ownership: 'agent-started' });
      const ownerBefore = serverBookEntries(owner);
      const saved = service.save(worktree, definition, null);
      expect(saved.ok).toBe(true);
      createServerEntry(worktree, { folder: worktree, port: 49000, ownership: 'agent-started' });
      const before = serverBookEntries(worktree);
      const revision = saved.snapshot.saved!.revision;
      const withPreview = (previewUrl: string) => ({ ...definition, servers: [{ ...definition.servers[0]!, previewUrl }] });
      const refused = service.save(worktree, withPreview('https://held.localhost/design'), revision);
      expect(refused).toMatchObject({ ok: false, reason: t('projectSetup.preview.conflict') });
      expect(refused.snapshot.saved).toEqual(saved.snapshot.saved);
      expect(refused.snapshot.previews).toBeUndefined();
      expect(service.resolvePreview(worktree, 49000, worktree)).toEqual({ kind: 'port', port: 49000 });
      expect(serverBookEntries(worktree)).toEqual(before);
      expect(projectOwnsPage(worktree, 'https://held.localhost/design')).toBe(false);
      const accepted = service.save(worktree, withPreview('https://available.localhost/design'), revision);
      expect(accepted.ok).toBe(true);
      const preview: PreviewClaim = { kind: 'manual', port: 49000, url: 'https://available.localhost/design' };
      expect(accepted.snapshot.previews).toEqual({ web: preview });
      expect(service.resolvePreview(worktree, 49000, worktree)).toEqual(preview);
      expect(serverBookEntries(worktree)).toEqual([{ ...before[0]!, ports: [{ ...before[0]!.ports[0]!, preview }] }]);
      expect(projectOwnsPage(worktree, 'https://available.localhost/next')).toBe(true);
      expect(projectOwnsPage(owner, 'https://held.localhost/design')).toBe(true);
      expect(serverBookEntries(owner)).toEqual(ownerBefore);
    } finally {
      await service.dispose();
      resetProjectSetupForTesting();
    }
  });

  it('resolves other projects one port at a time and stops at the first matching origin', async () => {
    const { root, worktree } = useOwnWorkspaceRoot('lazy-preview-ownership');
    const other = join(root, 'repo', 'other');
    const later = join(root, 'repo', 'later');
    mkdirSync(other, { recursive: true });
    mkdirSync(later, { recursive: true });
    createServerEntry(worktree, { folder: worktree, port: 3000, ownership: 'agent-started' });
    const entry = createServerEntry(other, { folder: other, port: 4310, ownership: 'agent-started' });
    extendServerEntry(other, entry.id, 4311);
    createServerEntry(other, { folder: join(other, 'api'), port: 4312, ownership: 'agent-started' });
    createServerEntry(later, { folder: later, port: 5173, ownership: 'agent-started' });
    resetProjectSetupForTesting();
    initializeProjectSetup({ state: createSetupState(() => root), env: async () => ({}), report: async () => undefined });
    const service = projectSetupService();
    const resolvePreview = spyOn(service, 'resolvePreview').mockImplementation((_cwd, port) => ({ kind: 'manual', port, url: 'https://app.example.test/design' }));
    try {
      expect(previewHeldByOtherProject(worktree, 'https://app.example.test/other?mode=dark')).toBe(true);
      expect(resolvePreview.mock.calls).toEqual([[realpathSync(other), 4310, realpathSync(other)]]);
      resolvePreview.mockClear();
      resolvePreview.mockImplementation((_cwd, port) => port === 4311 ? { kind: 'detected', port, url: 'https://app.example.test/design' } : { kind: 'port', port });
      expect(previewHeldByOtherProject(worktree, 'https://app.example.test/other')).toBe(true);
      expect(resolvePreview.mock.calls).toEqual([[realpathSync(other), 4310, realpathSync(other)], [realpathSync(other), 4311, realpathSync(other)]]);
    } finally { resolvePreview.mockRestore(); await service.dispose(); resetProjectSetupForTesting(); }
  });

  it('ignores self claims, invalid origins and plain ports when guarding preview origins', async () => {
    const { root, worktree } = useOwnWorkspaceRoot('preview-origin-guards');
    const other = join(root, 'repo', 'other');
    mkdirSync(other, { recursive: true });
    createServerEntry(worktree, { folder: worktree, port: 3000, ownership: 'agent-started' });
    resetProjectSetupForTesting();
    initializeProjectSetup({ state: createSetupState(() => root), env: async () => ({}), report: async () => undefined });
    const service = projectSetupService();
    const resolvePreview = spyOn(service, 'resolvePreview').mockImplementation((_cwd, port) => ({ kind: 'port', port }));
    try {
      expect(previewHeldByOtherProject(worktree, 'https://app.example.test/')).toBe(false);
      expect(resolvePreview).not.toHaveBeenCalled();
      createServerEntry(other, { folder: other, port: 4310, ownership: 'agent-started' });
      expect(previewHeldByOtherProject(worktree, 'not a URL')).toBe(false);
      expect(resolvePreview).not.toHaveBeenCalled();
      expect(previewHeldByOtherProject(worktree, 'http://localhost:4310/')).toBe(false);
      expect(resolvePreview.mock.calls).toEqual([[realpathSync(other), 4310, realpathSync(other)]]);
      resolvePreview.mockClear();
      expect(projectOwnsPage(worktree, 'http://localhost:9999/')).toBe(true);
      expect(resolvePreview).not.toHaveBeenCalled();
    } finally { resolvePreview.mockRestore(); await service.dispose(); resetProjectSetupForTesting(); }
  });

  it('guards claimed preview origins across projects without treating an unclaimed name as a numeric port', async () => {
    const { root, worktree } = useOwnWorkspaceRoot('preview-origin-ownership');
    const other = join(root, 'repo', 'other');
    mkdirSync(other, { recursive: true });
    resetProjectSetupForTesting();
    initializeProjectSetup({ state: createSetupState(() => root), env: async () => ({}), report: async () => undefined, previewBlocked: portHeldByOtherProject });
    const service = projectSetupService();
    const definition = (previewUrl: string) => ({ prepare: '', install: { script: '', inputs: [], outputs: [] }, servers: [{ id: 'web', cwd: '.', start: 'node server.js', port: 4310, previewUrl }] });
    try {
      expect(service.save(other, definition('https://app.example.test/design'), null).ok).toBe(true);
      const entry = createServerEntry(other, { folder: other, port: 4310, ownership: 'agent-started' });
      recordPortMeasurement(other, entry.id, 4310, 'live');
      expect(previewHeldByOtherProject(worktree, 'https://app.example.test/other?mode=dark')).toBe(true);
      expect(portHeldByOtherProject(worktree, 'https://app.example.test/other')).toBe(true);
      expect(service.save(worktree, definition('https://app.example.test/different'), null).ok).toBe(false);
      expect(projectOwnsPage(other, 'https://app.example.test/other')).toBe(true);
      expect(projectOwnsPage(worktree, 'https://app.example.test/other')).toBe(false);
      expect(projectOwnsPage(other, 'https://unclaimed.localhost/')).toBe(false);
      expect(projectOwnsPage(other, 'http://localhost:9999/')).toBe(true);
      expect(portHeldByOtherProject(worktree, 'https://unclaimed.localhost:4310/')).toBe(false);
      expect(portHeldByOtherProject(worktree, 'http://app.example.test/')).toBe(false);
      removeServerEntry(other, entry.id);
      expect(previewHeldByOtherProject(worktree, 'https://app.example.test/')).toBe(false);
    } finally { await service.dispose(); resetProjectSetupForTesting(); }
  });
  it('a claim reads back, folder-keyed, with its port unverified', () => {
    const { worktree, folder } = useOwnWorkspaceRoot('claim-reads-back');
    const entry = createServerEntry(worktree, { folder, port: 5173, ownership: 'agent-started' });

    const found = entryForFolder(worktree, folder);
    expect(found?.id).toBe(entry.id);
    expect(found?.ownership).toBe('agent-started');
    expect(found?.ports).toEqual([{ port: 5173, measured: 'unverified', everLive: false }]);
    expect(found?.everMeasuredLive).toBe(false);
  });

  it('answers the same entry for a second spelling of the same folder', () => {
    const { worktree, folder } = useOwnWorkspaceRoot('folder-identity');
    const entry = createServerEntry(worktree, { folder, port: 3000, ownership: 'unknown' });
    const otherSpelling = join(folder, 'nested', '..');
    mkdirSync(join(folder, 'nested'), { recursive: true });
    expect(entryForFolder(worktree, otherSpelling)?.id).toBe(entry.id);
  });

  it("keeps projects apart — one worktree cannot read another's claims", () => {
    const { root, worktree, folder } = useOwnWorkspaceRoot('project-isolation');
    const otherWorktree = join(root, 'repo', 'other');
    mkdirSync(otherWorktree, { recursive: true });

    createServerEntry(worktree, { folder, port: 3000, ownership: 'agent-started' });
    expect(serverBookEntries(otherWorktree)).toEqual([]);
    expect(entryForFolder(otherWorktree, folder)).toBeUndefined();
  });

  it('survives a cache drop — the claims are on disk, not in the module', () => {
    const { worktree, folder } = useOwnWorkspaceRoot('persistence');
    const entry = createServerEntry(worktree, { folder, port: 4000, ownership: 'users-own' });
    recordPortMeasurement(worktree, entry.id, 4000, 'live');

    resetServerBookCache();
    const reread = entryForFolder(worktree, folder);
    expect(reread?.id).toBe(entry.id);
    expect(reread?.ports).toEqual([{ port: 4000, measured: 'live', everLive: true }]);
    expect(reread?.everMeasuredLive).toBe(true);
  });
});

describe('portHeldByOtherProject', () => {
  it('finds a port measured live in this session without changing either book', () => {
    const { root, worktree } = useOwnWorkspaceRoot('other-project-port');
    const other = join(root, 'repo', 'preview');
    mkdirSync(other, { recursive: true });
    const entry = createServerEntry(other, { folder: other, port: 3000, ownership: 'unknown' });
    extendServerEntry(other, entry.id, 5173);
    recordPortMeasurement(other, entry.id, 5173, 'live');
    const before = serverBookEntries(other);

    expect(portHeldByOtherProject(worktree, 'http://localhost:5173/design')).toBe(true);
    expect(portHeldByOtherProject(worktree, 'http://localhost:3000')).toBe(false);
    expect(portHeldByOtherProject(worktree, 'http://localhost:4000')).toBe(false);
    expect(serverBookEntries(worktree)).toEqual([]);
    expect(serverBookEntries(other)).toEqual(before);
  });

  it('does not treat a saved live claim as a current owner after a restart', () => {
    const { root, worktree } = useOwnWorkspaceRoot('past-session-owner');
    const other = join(root, 'repo', 'preview');
    mkdirSync(other, { recursive: true });
    const entry = createServerEntry(other, { folder: other, port: 3000, ownership: 'agent-started' });
    recordPortMeasurement(other, entry.id, 3000, 'live');
    const before = serverBookEntries(other);
    expect(portHeldByOtherProject(worktree, 'http://localhost:3000')).toBe(true);

    resetServerBookCache();

    expect(serverBookEntries(other)).toEqual(before);
    expect(portHeldByOtherProject(worktree, 'http://localhost:3000')).toBe(false);
    recordPortMeasurement(other, entry.id, 3000, 'live');
    expect(portHeldByOtherProject(worktree, 'http://localhost:3000')).toBe(true);
  });

  it('invalidates current ownership without erasing saved server history', () => {
    const { root, worktree } = useOwnWorkspaceRoot('invalidated-owner');
    const other = join(root, 'repo', 'preview');
    mkdirSync(other, { recursive: true });
    const entry = createServerEntry(other, { folder: other, port: 3000, ownership: 'agent-started' });
    recordPortMeasurement(other, entry.id, 3000, 'live');
    const before = serverBookEntries(other);

    invalidatePortMeasurements(other);

    expect(serverBookEntries(other)).toEqual(before);
    expect(portHeldByOtherProject(worktree, 'http://localhost:3000')).toBe(false);
  });

  it('uses the latest live owner when a port changes projects', () => {
    const { root, worktree, folder } = useOwnWorkspaceRoot('reassigned-owner');
    const other = join(root, 'repo', 'preview');
    mkdirSync(other, { recursive: true });
    const previous = createServerEntry(other, { folder: other, port: 3000, ownership: 'agent-started' });
    const current = createServerEntry(worktree, { folder, port: 3000, ownership: 'agent-started' });
    recordPortMeasurement(other, previous.id, 3000, 'live');
    recordPortMeasurement(worktree, current.id, 3000, 'live');
    recordPortMeasurement(other, previous.id, 3000, 'dead');

    expect(portHeldByOtherProject(worktree, 'http://localhost:3000')).toBe(false);
    expect(portHeldByOtherProject(other, 'http://localhost:3000')).toBe(true);
  });

  it('invalidates only the stopped port when another app in the Project still runs', () => {
    const { root, worktree } = useOwnWorkspaceRoot('one-stopped-port');
    const other = join(root, 'repo', 'preview');
    mkdirSync(other, { recursive: true });
    const entry = createServerEntry(other, { folder: other, port: 3000, ownership: 'studio-started' });
    extendServerEntry(other, entry.id, 5173);
    recordPortMeasurement(other, entry.id, 3000, 'live');
    recordPortMeasurement(other, entry.id, 5173, 'live');

    expect(portMeasurementInvalidator(other, 3000)()).toBe(true);

    expect(portHeldByOtherProject(worktree, 'http://localhost:3000')).toBe(false);
    expect(portHeldByOtherProject(worktree, 'http://localhost:5173')).toBe(true);
  });

  it('does not invalidate a fresh measurement when an earlier stop completes', () => {
    const { root, worktree } = useOwnWorkspaceRoot('fresh-owner-during-stop');
    const other = join(root, 'repo', 'preview');
    mkdirSync(other, { recursive: true });
    const entry = createServerEntry(other, { folder: other, port: 3000, ownership: 'agent-started' });
    recordPortMeasurement(other, entry.id, 3000, 'live');
    const invalidate = portMeasurementInvalidator(other, 3000);
    recordPortMeasurement(other, entry.id, 3000, 'live');

    expect(invalidate()).toBe(false);
    expect(portHeldByOtherProject(worktree, 'http://localhost:3000')).toBe(true);
    expect(portMeasurementInvalidator(other, 3000)()).toBe(true);
    expect(portHeldByOtherProject(worktree, 'http://localhost:3000')).toBe(false);
  });

  it('still denies another project’s live port when this project has a stale live claim', () => {
    const { root, worktree, folder } = useOwnWorkspaceRoot('shared-live-port');
    const own = createServerEntry(worktree, { folder, port: 5173, ownership: 'agent-started' });
    recordPortMeasurement(worktree, own.id, 5173, 'live');
    expect(portHeldByOtherProject(worktree, 'http://localhost:5173')).toBe(false);

    const other = join(root, 'repo', 'preview');
    mkdirSync(other, { recursive: true });
    const held = createServerEntry(other, { folder: other, port: 5173, ownership: 'users-own' });
    recordPortMeasurement(other, held.id, 5173, 'live');

    expect(portHeldByOtherProject(worktree, 'http://localhost:5173')).toBe(true);
  });

  it('ignores its own project under canonical, dotted, trailing-slash and symlink spellings', () => {
    const { root, worktree, folder } = useOwnWorkspaceRoot('canonical-project-port');
    mkdirSync(join(worktree, 'nested'), { recursive: true });
    const alias = join(root, 'preview-link');
    symlinkSync(worktree, alias, 'dir');
    const entry = createServerEntry(alias, { folder, port: 5173, ownership: 'agent-started' });
    recordPortMeasurement(alias, entry.id, 5173, 'live');

    for (const spelling of [worktree, `${worktree}/nested/..`, `${worktree}/`, alias]) {
      expect(portHeldByOtherProject(spelling, 'http://localhost:5173')).toBe(false);
    }
    expect(portHeldByOtherProject(join(root, 'repo', 'preview'), 'http://localhost:5173')).toBe(true);
  });

  it.each(['dead', 'stranger', 'unverified'] as const)(
    'ignores another project’s %s port even if it was previously live',
    (measurement) => {
      const { root, worktree } = useOwnWorkspaceRoot(`other-project-${measurement}-port`);
      const other = join(root, 'repo', 'preview');
      mkdirSync(other, { recursive: true });
      const entry = createServerEntry(other, { folder: other, port: 5173, ownership: 'agent-started' });
      recordPortMeasurement(other, entry.id, 5173, 'live');
      recordPortMeasurement(other, entry.id, 5173, measurement);

      expect(portHeldByOtherProject(worktree, 'http://localhost:5173')).toBe(false);
    },
  );

  it.each([
    ['http://localhost:5173', 5173],
    ['http://127.0.0.1:5173/design', 5173],
    ['http://[::1]:5173', 5173],
    ['http://0.0.0.0:5173', 5173],
    ['http://localhost', 80],
    ['http://127.0.0.1:80', 80],
    ['http://[::1]/design', 80],
    ['https://localhost', 443],
    ['https://127.0.0.1:443', 443],
    ['https://[::1]/design', 443],
  ] as const)('uses localPort semantics for %s', (url, port) => {
    const { root, worktree } = useOwnWorkspaceRoot('local-url-port');
    const other = join(root, 'repo', 'preview');
    mkdirSync(other, { recursive: true });
    const entry = createServerEntry(other, { folder: other, port, ownership: 'agent-started' });
    recordPortMeasurement(other, entry.id, port, 'live');

    expect(portHeldByOtherProject(worktree, url)).toBe(true);
  });

  it('never treats a named localhost address as holding another project’s port', () => {
    const { root, worktree } = useOwnWorkspaceRoot('named-host-port');
    const other = join(root, 'repo', 'preview');
    mkdirSync(other, { recursive: true });
    const entry = createServerEntry(other, { folder: other, port: 443, ownership: 'agent-started' });
    extendServerEntry(other, entry.id, 80);
    extendServerEntry(other, entry.id, 5173);
    for (const port of [443, 80, 5173]) recordPortMeasurement(other, entry.id, port, 'live');
    for (const url of ['https://web.localhost/', 'http://web.localhost/', 'https://web.localhost:5173/design']) {
      expect(portHeldByOtherProject(worktree, url)).toBe(false);
    }
    expect(portHeldByOtherProject(worktree, 'https://localhost/')).toBe(true);
    expect(portHeldByOtherProject(worktree, 'http://localhost/')).toBe(true);
    expect(portHeldByOtherProject(worktree, 'http://localhost:5173/')).toBe(true);
  });

  it('resolves preview claims for readers without persisting derived claims', () => {
    const { worktree, folder } = useOwnWorkspaceRoot('resolved-preview');
    const entry = createServerEntry(worktree, { folder, port: 3000, ownership: 'agent-started' });
    const preview = { kind: 'detected' as const, port: 3000, url: 'https://web.localhost/design?mode=dark' };
    expect(serverBookEntries(worktree, () => preview)[0]!.ports[0]!.preview).toEqual(preview);
    expect(entryForFolder(worktree, folder)?.ports).toEqual(entry.ports);
    expect(serverBookEntries(worktree, () => ({ kind: 'port', port: 3000 }))[0]!.ports[0]!.preview).toEqual({ kind: 'port', port: 3000 });
  });

  it('ignores absent, invalid, non-HTTP and non-loopback URLs', () => {
    const { root, worktree } = useOwnWorkspaceRoot('ignored-url-port');
    const other = join(root, 'repo', 'preview');
    mkdirSync(other, { recursive: true });
    const entry = createServerEntry(other, { folder: other, port: 5173, ownership: 'agent-started' });
    recordPortMeasurement(other, entry.id, 5173, 'live');

    for (const url of [
      '',
      'not a URL',
      'localhost:5173',
      'http://localhost:invalid',
      'http://localhost:65536',
      'ftp://localhost:5173',
      'file://localhost/design',
      'https://preview.example.test:5173',
      'http://127.0.0.1.example.test:5173',
      'http://192.0.2.1:5173',
    ]) {
      expect(portHeldByOtherProject(worktree, url)).toBe(false);
    }
  });

  it('ignores removed entries and removed projects, including late claims', () => {
    const { root, worktree } = useOwnWorkspaceRoot('removed-project-port');
    const other = join(root, 'repo', 'preview');
    mkdirSync(other, { recursive: true });
    const entry = createServerEntry(other, { folder: other, port: 5173, ownership: 'agent-started' });
    recordPortMeasurement(other, entry.id, 5173, 'live');
    expect(portHeldByOtherProject(worktree, 'http://localhost:5173')).toBe(true);

    removeServerEntry(other, entry.id);
    expect(portHeldByOtherProject(worktree, 'http://localhost:5173')).toBe(false);

    const replacement = createServerEntry(other, { folder: other, port: 5173, ownership: 'agent-started' });
    recordPortMeasurement(other, replacement.id, 5173, 'live');
    expect(portHeldByOtherProject(worktree, 'http://localhost:5173')).toBe(true);

    forgetServerBookProject(`${other}/`);
    const current = createServerEntry(worktree, { folder: worktree, port: 5173, ownership: 'agent-started' });
    recordPortMeasurement(worktree, current.id, 5173, 'live');
    const late = createServerEntry(other, { folder: other, port: 5173, ownership: 'agent-started' });
    recordPortMeasurement(other, late.id, 5173, 'live');
    expect(portHeldByOtherProject(worktree, 'http://localhost:5173')).toBe(false);
    expect(portHeldByOtherProject(other, 'http://localhost:5173')).toBe(true);

    resetServerBookCache();
    expect(portHeldByOtherProject(worktree, 'http://localhost:5173')).toBe(false);
  });
});

describe('measurement recording', () => {
  it('reports ownership changes without treating a refreshed measurement as a change', () => {
    const { worktree, folder } = useOwnWorkspaceRoot('ownership-changes');
    const entry = createServerEntry(worktree, { folder, port: 3000, ownership: 'agent-started' });

    expect(recordPortMeasurement(worktree, entry.id, 3000, 'live')).toBe(true);
    expect(recordPortMeasurement(worktree, entry.id, 3000, 'live')).toBe(false);
    expect(recordPortMeasurement(worktree, entry.id, 3000, 'dead')).toBe(true);
    expect(recordPortMeasurement(worktree, entry.id, 3000, 'dead')).toBe(false);
    expect(recordPortMeasurement(worktree, entry.id, 3001, 'live')).toBe(false);
  });

  it('live is sticky in everLive and in the entry — ever means ever', () => {
    const { worktree, folder } = useOwnWorkspaceRoot('ever-lived');
    const entry = createServerEntry(worktree, { folder, port: 3000, ownership: 'agent-started' });

    recordPortMeasurement(worktree, entry.id, 3000, 'live');
    recordPortMeasurement(worktree, entry.id, 3000, 'dead');

    const after = entryForFolder(worktree, folder);
    expect(after?.ports).toEqual([{ port: 3000, measured: 'dead', everLive: true }]);
    expect(after?.everMeasuredLive).toBe(true);
  });

  it('records against the named port only — a two-port entry keeps them apart', () => {
    const { worktree, folder } = useOwnWorkspaceRoot('per-port');
    const entry = createServerEntry(worktree, { folder, port: 3000, ownership: 'agent-started' });
    extendServerEntry(worktree, entry.id, 3001);

    recordPortMeasurement(worktree, entry.id, 3001, 'live');
    expect(entryForFolder(worktree, folder)?.ports).toEqual([
      { port: 3000, measured: 'unverified', everLive: false },
      { port: 3001, measured: 'live', everLive: true },
    ]);
  });

  it('a container stranger carries the listener fact only as long as the caller says so (ONL-2359)', () => {
    const { worktree, folder } = useOwnWorkspaceRoot('container-listener');
    const entry = createServerEntry(worktree, { folder, port: 3000, ownership: 'agent-started' });

    recordPortMeasurement(worktree, entry.id, 3000, 'stranger', 'container');
    expect(entryForFolder(worktree, folder)?.ports[0]).toEqual({
      port: 3000,
      measured: 'stranger',
      everLive: false,
      listener: 'container',
    });

    recordPortMeasurement(worktree, entry.id, 3000, 'stranger');
    expect(entryForFolder(worktree, folder)?.ports[0]).not.toHaveProperty('listener');

    recordPortMeasurement(worktree, entry.id, 3000, 'live');
    expect(entryForFolder(worktree, folder)?.ports[0]).not.toHaveProperty('listener');
  });
});

describe('discriminatePortReport — pure', () => {
  const live = (ports: number[]): Map<number, ServerPortMeasurement> =>
    new Map(ports.map((p) => [p, 'live'] as const));

  it('a port already claimed is known — nothing to decide', () => {
    expect(discriminatePortReport([3000, 3001], 3001, live([3000, 3001]))).toEqual({
      kind: 'known',
    });
  });

  it('extends when every previously-claimed port still measures live', () => {
    expect(discriminatePortReport([3000], 5173, live([3000]))).toEqual({ kind: 'extend' });
  });

  it('moves when a previously-claimed port measures dead — paired with that port', () => {
    const measured = new Map<number, ServerPortMeasurement>([
      [3000, 'live'],
      [3001, 'dead'],
    ]);
    expect(discriminatePortReport([3000, 3001], 5173, measured)).toEqual({
      kind: 'move',
      deadPort: 3001,
      pairedMeasurement: 'dead',
    });
  });

  it('a stranger on a claimed port is not "still live" — the report is a move', () => {
    const measured = new Map<number, ServerPortMeasurement>([[3000, 'stranger']]);
    expect(discriminatePortReport([3000], 5173, measured)).toEqual({
      kind: 'move',
      deadPort: 3000,
      pairedMeasurement: 'stranger',
    });
  });

  it('a port the caller never measured counts dead — silence is not liveness', () => {
    expect(discriminatePortReport([3000], 5173, new Map())).toEqual({
      kind: 'move',
      deadPort: 3000,
      pairedMeasurement: 'dead',
    });
  });
});

describe('extend and move, on the book', () => {
  it('extend adds the port to the same entry — one server, more ports', () => {
    const { worktree, folder } = useOwnWorkspaceRoot('extend');
    const entry = createServerEntry(worktree, { folder, port: 3000, ownership: 'agent-started' });
    extendServerEntry(worktree, entry.id, 3001);
    extendServerEntry(worktree, entry.id, 3001);

    const after = entryForFolder(worktree, folder);
    expect(serverBookEntries(worktree)).toHaveLength(1);
    expect(after?.ports.map((p) => p.port)).toEqual([3000, 3001]);
  });

  it('move replaces exactly the dead port; the entry and its history survive', () => {
    const { worktree, folder } = useOwnWorkspaceRoot('move');
    const entry = createServerEntry(worktree, { folder, port: 3000, ownership: 'agent-started' });
    extendServerEntry(worktree, entry.id, 3001);
    recordPortMeasurement(worktree, entry.id, 3000, 'live');
    recordPortMeasurement(worktree, entry.id, 3001, 'live');

    moveServerEntryPort(worktree, entry.id, { from: 3000, to: 5173 });

    const after = entryForFolder(worktree, folder);
    expect(after?.id).toBe(entry.id);
    expect(after?.ports.map((p) => p.port)).toEqual([5173, 3001]);
    expect(after?.ports.find((p) => p.port === 5173)).toEqual({
      port: 5173,
      measured: 'unverified',
      everLive: false,
    });
    expect(after?.ports.find((p) => p.port === 3001)?.everLive).toBe(true);
    expect(after?.everMeasuredLive).toBe(true);
  });
});

describe('removeServerEntry — the one single-entry removal (ONL-2152)', () => {
  it('drops exactly the named entry and leaves its neighbours', () => {
    const { worktree, folder } = useOwnWorkspaceRoot('remove');
    const api = join(worktree, 'api');
    mkdirSync(api, { recursive: true });
    const starter = createServerEntry(worktree, { folder, port: 4310, ownership: 'studio-started' });
    const other = createServerEntry(worktree, { folder: api, port: 4000, ownership: 'agent-started' });

    removeServerEntry(worktree, starter.id);

    expect(serverBookEntries(worktree).map((e) => e.id)).toEqual([other.id]);
    expect(entryForFolder(worktree, folder)).toBeUndefined();
  });

  it('an unknown id is a no-op, never a throw', () => {
    const { worktree, folder } = useOwnWorkspaceRoot('remove-unknown');
    const entry = createServerEntry(worktree, { folder, port: 4310, ownership: 'studio-started' });
    removeServerEntry(worktree, 'not-an-entry');
    expect(serverBookEntries(worktree).map((e) => e.id)).toEqual([entry.id]);
  });
});

describe('forgetServerBookProject — a whole bucket, for a worktree that is going (ONL-2152)', () => {
  it("drops every claim of the named project and none of another's", () => {
    const { root, worktree, folder } = useOwnWorkspaceRoot('forget');
    const other = join(root, 'repo', 'other');
    mkdirSync(other, { recursive: true });
    createServerEntry(worktree, { folder, port: 4310, ownership: 'studio-started' });
    createServerEntry(worktree, { folder: join(worktree, 'api'), port: 4000, ownership: 'agent-started' });
    const kept = createServerEntry(other, { folder: other, port: 3000, ownership: 'agent-started' });

    forgetServerBookProject(worktree);

    expect(serverBookEntries(worktree)).toEqual([]);
    expect(serverBookEntries(other).map((e) => e.id)).toEqual([kept.id]);
  });

  it('an unknown project is a no-op', () => {
    const { root } = useOwnWorkspaceRoot('forget-unknown');
    expect(() => forgetServerBookProject(join(root, 'nowhere'))).not.toThrow();
  });
});
