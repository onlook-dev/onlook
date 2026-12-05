import { afterAll, describe, expect, it, spyOn } from 'bun:test';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cleanupTempFixtures, gitOutput, makeDirWithFiles, makeGitRepo } from '@studio/fixtures';
import type { VersionedProjectSetup } from '@studio/events';
import { t } from '@studio/i18n';
import { createProjectSetupService, redactSetupOutput, type ProjectSetupDeps } from './runner.js';
import { createSetupState, emptyRecord, INVALID_RECORD_REVISION } from './state.js';

afterAll(cleanupTempFixtures);
const definition = { prepare: '', install: { script: '', inputs: [], outputs: [] }, servers: [{ id: 'web', cwd: '.', start: 'sleep 10', port: 48001 }] };

describe('setup runner failures and state', () => {
  it('persists and validates the preview URL independently of the process port', async () => {
    const project = makeDirWithFiles({});
    const root = makeDirWithFiles({});
    const state = createSetupState(() => root);
    const reports: Array<{ port: number; previewUrl: string | undefined }> = [];
    const service = createProjectSetupService({
      state, env: async () => process.env,
      probe: async () => true, identify: async () => ({ pid: process.pid, cwd: project }),
      report: async (_cwd, _folder, port, _signal, previewUrl) => { reports.push({ port, previewUrl }); },
    });
    try {
      expect(service.save(project, definition, null).ok).toBe(true);
      expect(service.setPreviewUrl(project, 'web', 'file:///etc/passwd').ok).toBe(false);
      expect(service.setPreviewUrl(project, 'missing', 'https://my-app.localhost').ok).toBe(false);
      const url = 'https://my-app.localhost/preview?q=1';
      expect(service.setPreviewUrl(project, 'web', url).ok).toBe(true);
      expect(createSetupState(() => root).read(project).saved?.definition.servers[0]).toMatchObject({ port: 48001, previewUrl: url });
      expect(service.setPreviewUrl(project, 'web', '').ok).toBe(true);
      expect(service.read(project).saved?.definition.servers[0]?.previewUrl).toBeUndefined();
      expect(service.setPreviewUrl(project, 'web', url).ok).toBe(true);
      expect((await service.run(project, { action: 'start' })).ok).toBe(true);
      expect(reports).toEqual([{ port: 48001, previewUrl: url }]);
      expect(service.setPreviewUrl(project, 'web', '').ok).toBe(false);
    } finally { await service.dispose(); }
  });

  it('finishes a superseded stop after the project is forgotten without reading its registration again', async () => {
    const project = makeDirWithFiles({});
    const root = makeDirWithFiles({});
    let registered = true;
    const state = createSetupState(() => root);
    const service = createProjectSetupService({ state, allowed: () => registered, report: async () => undefined });
    const forgotten = service.forget(project).then(() => { registered = false; });
    const stopped = service.run(project, { action: 'stop' });
    const outcomes = await Promise.allSettled([forgotten, stopped]);
    expect(outcomes[0]!.status).toBe('fulfilled');
    expect(outcomes[1]!.status).toBe('fulfilled');
    expect(state.read(project)).toEqual(emptyRecord());
    expect(() => service.read(project)).toThrow(t('projectSetup.failure.unregistered'));
    expect(() => service.readStored(project)).toThrow(t('projectSetup.failure.unregistered'));
    expect(() => service.save(project, definition, null)).toThrow(t('projectSetup.failure.unregistered'));
    await expect(service.run(project, { action: 'start' })).rejects.toThrow(t('projectSetup.failure.unregistered'));
    await service.dispose();
  });

  it('keeps a superseded stop snapshot separate from a newly registered setup at the same path', async () => {
    const project = makeDirWithFiles({});
    const root = makeDirWithFiles({});
    const service = createProjectSetupService({ state: createSetupState(() => root), report: async () => undefined });
    const forgotten = service.forget(project).then(() => service.save(project, definition, null));
    const stopped = service.run(project, { action: 'stop' });
    const saved = await forgotten;
    expect(saved.ok).toBe(true);
    expect((await stopped).snapshot.saved).toBeNull();
    expect(service.read(project).saved).toEqual(saved.snapshot.saved);
    await service.dispose();
  });

  it('cancels a pending environment read before forgetting and ignores its late result', async () => {
    const project = makeDirWithFiles({});
    const root = makeDirWithFiles({});
    const state = createSetupState(() => root);
    let release: (env: NodeJS.ProcessEnv) => void = () => undefined;
    const held = new Promise<NodeJS.ProcessEnv>((resolve) => { release = resolve; });
    let changes = 0;
    let registered = true;
    const service = createProjectSetupService({
      state, allowed: () => registered, env: () => held,
      changed: () => { changes += 1; }, report: async () => undefined,
    });
    service.save(project, definition, null);
    const started = service.run(project, { action: 'start' });
    await Promise.resolve();
    await service.forget(project);
    registered = false;
    const retiredChanges = changes;
    expect((await started).ok).toBe(false);
    release(process.env);
    await Promise.resolve();
    await Promise.resolve();
    expect(changes).toBe(retiredChanges);
    expect(state.read(project)).toEqual(emptyRecord());
    await service.dispose();
  });

  it('does not recover a retired server file for a setup that uses its own server', async () => {
    const project = makeGitRepo({ name: 'independent-server', remote: false }).path;
    writeFileSync(join(project, 'server.mjs'), 'export const ready = true;\n');
    gitOutput(project, ['add', 'server.mjs']);
    gitOutput(project, ['commit', '--quiet', '-m', 'Add site server']);
    gitOutput(project, ['rm', '--quiet', 'server.mjs']);
    gitOutput(project, ['-c', 'user.name=Onlook', '-c', 'user.email=studio@noreply.onlook.com', 'commit', '--quiet', '-m', 'chore: retire the starter page server']);
    const root = makeDirWithFiles({});
    for (let launch = 0; launch < 2; launch += 1) {
      const service = createProjectSetupService({
        state: createSetupState(() => root), env: async () => process.env, probe: async () => true,
        identify: async () => ({ pid: process.pid, cwd: project }), report: async () => undefined,
      });
      try {
        if (launch === 0) service.save(project, definition, null);
        expect((await service.run(project, { action: 'start' })).ok).toBe(true);
        expect(existsSync(join(project, 'server.mjs'))).toBe(false);
      } finally { await service.dispose(); }
    }
  });

  it('stops a reconnected own app with one SIGTERM and returns to idle', async () => {
    const project = makeDirWithFiles({});
    const root = makeDirWithFiles({});
    const pid = process.pid + 100000;
    let listening = true;
    const service = createProjectSetupService({
      state: createSetupState(() => root), env: async () => process.env,
      probe: async () => listening, identify: async () => ({ pid, cwd: project }), report: async () => undefined,
    });
    let restore: () => void = () => undefined;
    try {
      service.save(project, definition, null);
      const started = await service.run(project, { action: 'start' });
      expect(started.ok).toBe(true);
      const signal = spyOn(process, 'kill').mockImplementation(() => { listening = false; return true; });
      restore = () => signal.mockRestore();
      const stopped = await service.run(project, { action: 'stop' });
      expect(stopped.ok).toBe(true);
      expect(stopped.snapshot.state).toBe('idle');
      expect(stopped.snapshot.saved).toEqual(started.snapshot.saved);
      expect(signal.mock.calls).toEqual([[pid, 'SIGTERM']]);
    } finally { restore(); await service.dispose(); }
  });

  it('stops successfully when another listener takes the freed port without signalling the replacement', async () => {
    for (const sameFolder of [false, true]) {
      const project = makeDirWithFiles({});
      const root = makeDirWithFiles({});
      const elsewhere = makeDirWithFiles({});
      const pid = process.pid + 100000;
      let replaced = false;
      const service = createProjectSetupService({
        state: createSetupState(() => root), env: async () => process.env, stopGraceMs: 1,
        probe: async () => true,
        identify: async () => replaced ? { pid: pid + 1, cwd: sameFolder ? project : elsewhere } : { pid, cwd: project },
        report: async () => undefined,
      });
      let restore: () => void = () => undefined;
      try {
        service.save(project, definition, null);
        expect((await service.run(project, { action: 'start' })).ok).toBe(true);
        const signal = spyOn(process, 'kill').mockImplementation(() => { replaced = true; return true; });
        restore = () => signal.mockRestore();
        const stopped = await service.run(project, { action: 'stop' });
        expect(stopped.ok).toBe(true);
        expect(stopped.snapshot.state).toBe('idle');
        expect(service.ownsPort(project, definition.servers[0]!.port)).toBe(false);
        expect(signal.mock.calls).toEqual([[pid, 'SIGTERM']]);
      } finally { restore(); await service.dispose(); }
    }
  });

  it('shows a plain stop failure without exposing a process error', async () => {
    const project = makeDirWithFiles({});
    const root = makeDirWithFiles({});
    const service = createProjectSetupService({
      state: createSetupState(() => root), env: async () => process.env,
      probe: async () => true, identify: async () => ({ pid: process.pid + 100000, cwd: project }), report: async () => undefined,
    });
    let restore: () => void = () => undefined;
    try {
      service.save(project, definition, null);
      expect((await service.run(project, { action: 'start' })).ok).toBe(true);
      const signal = spyOn(process, 'kill').mockImplementation(() => { throw new Error('Could not stop the owned process group: Error: denied'); });
      restore = () => signal.mockRestore();
      const stopped = await service.run(project, { action: 'stop' });
      expect(stopped.ok).toBe(false);
      if (stopped.ok) throw new Error('Expected the stop to fail');
      expect(stopped.reason).toBe(t('projectSetup.failure.stopListener'));
      expect(stopped.snapshot.failure?.reason).toBe(t('projectSetup.failure.stopListener'));
    } finally { restore(); await service.dispose(); }
  });

  it('leaves a replacement alone when it appears just before escalation', async () => {
    const project = makeDirWithFiles({});
    const root = makeDirWithFiles({});
    const pid = process.pid + 100000;
    let state: 'running' | 'stopping' = 'running';
    let inspections = 0;
    const service = createProjectSetupService({
      state: createSetupState(() => root), env: async () => process.env, stopGraceMs: 0,
      probe: async () => true,
      identify: async () => {
        if (state === 'stopping') inspections += 1;
        return { pid: inspections >= 2 ? pid + 1 : pid, cwd: project };
      }, report: async () => undefined,
    });
    let restore: () => void = () => undefined;
    try {
      service.save(project, definition, null);
      expect((await service.run(project, { action: 'start' })).ok).toBe(true);
      const signal = spyOn(process, 'kill').mockImplementation(() => { state = 'stopping'; return true; });
      restore = () => signal.mockRestore();
      const stopped = await service.run(project, { action: 'stop' });
      expect(stopped.ok).toBe(true);
      expect(stopped.snapshot.failure).toBeNull();
      expect(signal.mock.calls).toEqual([[pid, 'SIGTERM']]);
    } finally { restore(); await service.dispose(); }
  });

  it('retains Stop ownership when our listener survives SIGKILL or becomes unidentifiable', async () => {
    for (const observation of ['ours', 'unknown', 'moved'] as const) {
      const project = makeDirWithFiles({});
      const root = makeDirWithFiles({});
      const pid = process.pid + 100000;
      let state: 'running' | 'stopping' = 'running';
      const service = createProjectSetupService({
        state: createSetupState(() => root), env: async () => process.env, stopGraceMs: 0, identifyRetryMs: 1,
        probe: async () => true,
        identify: async () => state === 'stopping' && observation === 'unknown' ? undefined : { pid, cwd: state === 'stopping' && observation === 'moved' ? root : project },
        report: async () => undefined,
      });
      let restore: () => void = () => undefined;
      try {
        service.save(project, definition, null);
        expect((await service.run(project, { action: 'start' })).ok).toBe(true);
        const signal = spyOn(process, 'kill').mockImplementation(() => { state = 'stopping'; return true; });
        restore = () => signal.mockRestore();
        const stopped = await service.run(project, { action: 'stop' });
        expect(stopped.ok).toBe(false);
        expect(stopped.snapshot.state).toBe('failed');
        expect(service.ownsPort(project, 48001)).toBe(true);
        expect(signal.mock.calls).toEqual(observation === 'ours' ? [[pid, 'SIGTERM'], [pid, 'SIGKILL']] : [[pid, 'SIGTERM']]);
      } finally { restore(); await service.dispose(); }
    }
  });

  it('diagnoses a verified alternate listening port without treating a printed URL as proof', async () => {
    for (const owned of [true, false]) {
      const project = makeDirWithFiles({});
      const root = makeDirWithFiles({});
      const elsewhere = makeDirWithFiles({});
      const diagnostics: Parameters<NonNullable<ProjectSetupDeps['diagnostics']>>[1][] = [];
      const service = createProjectSetupService({
        state: createSetupState(() => root), env: async () => process.env,
        report: async () => undefined, stopGraceMs: 25, readyTimeoutMs: 150,
        probe: async port => port === 48002,
        identify: async () => ({ pid: process.pid, cwd: owned ? project : elsewhere }),
        diagnostics: (_cwd, measurement) => { diagnostics.push(measurement); },
      });
      try {
        service.save(project, { ...definition, servers: [{ ...definition.servers[0]!, start: 'printf "Local: http://localhost:48002/\\n"; sleep 10' }] }, null);
        expect((await service.run(project, { action: 'start' })).ok).toBe(false);
        expect(diagnostics.find(row => row.reported_port === 48002)).toMatchObject({ expected_port: 48001, cause: 'readiness_timeout', process_exited: false });
        expect(diagnostics.some(row => row.actual_port === 48002)).toBe(owned);
        if (owned) expect(diagnostics.at(-1)).toMatchObject({ actual_port: 48002, cause: 'reported_port_mismatch' });
      } finally { await service.dispose(); }
    }
  });

  it('starts a saved setup after reopening a project whose server file Studio retired', async () => {
    const project = makeGitRepo({ name: 'saved-start', remote: false }).path;
    const content = "export const ready = true;\n\n";
    writeFileSync(join(project, 'server.mjs'), content);
    gitOutput(project, ['add', 'server.mjs']);
    gitOutput(project, ['commit', '--quiet', '-m', 'Add site server']);
    gitOutput(project, ['rm', '--quiet', 'server.mjs']);
    gitOutput(project, ['-c', 'user.name=Onlook', '-c', 'user.email=studio@noreply.onlook.com', 'commit', '--quiet', '-m', 'chore: retire the starter page server']);
    const root = makeDirWithFiles({});
    const first = createProjectSetupService({ state: createSetupState(() => root), report: async () => undefined });
    first.save(project, { ...definition, prepare: 'test -f server.mjs || exit 1' }, null);
    await first.dispose();
    const service = createProjectSetupService({
      state: createSetupState(() => root), env: async () => process.env, probe: async () => true,
      identify: async () => ({ pid: process.pid, cwd: project }), report: async () => undefined,
    });
    try {
      expect(existsSync(join(project, 'server.mjs'))).toBe(false);
      const result = await service.run(project, { action: 'start' });
      expect(result.ok).toBe(true);
      expect(readFileSync(join(project, 'server.mjs'), 'utf8')).toBe(content);
    } finally { await service.dispose(); }
  });

  it('keeps a superseded environment read from replacing the next run failure', async () => {
    const project = makeDirWithFiles({});
    const root = makeDirWithFiles({});
    let release: (env: NodeJS.ProcessEnv) => void = () => undefined;
    const held = new Promise<NodeJS.ProcessEnv>((resolve) => { release = resolve; });
    let reads = 0;
    const service = createProjectSetupService({ state: createSetupState(() => root), env: () => ++reads === 1 ? held : Promise.resolve(process.env), report: async () => undefined, stopGraceMs: 25 });
    try {
      service.save(project, definition, null);
      const first = service.run(project, { action: 'start' });
      await Promise.resolve();
      expect(service.read(project).state).toBe('preparing');
      expect((await service.run(project, { action: 'stop' })).ok).toBe(true);
      expect((await first).ok).toBe(false);
      service.save(project, { ...definition, install: { ...definition.install, script: 'exit 23' } }, service.read(project).saved!.revision);
      const failed = await service.run(project, { action: 'start' });
      expect(failed.ok).toBe(false);
      expect(failed.snapshot.state).toBe('failed');
      expect(failed.snapshot.failure?.stage).toBe('install');
      expect(failed.snapshot.failure?.exitCode).toBe(23);
      release(process.env);
      await Promise.resolve();
      expect(service.read(project)).toEqual(failed.snapshot);
    } finally { release(process.env); await service.dispose(); }
  });

  it('reconnects again after a framework replaces its listener PID in the same project', async () => {
    const project = makeDirWithFiles({});
    const root = makeDirWithFiles({});
    let pid = process.pid;
    const service = createProjectSetupService({
      state: createSetupState(() => root), env: async () => process.env,
      probe: async () => true, identify: async () => ({ pid, cwd: project }), report: async () => undefined,
    });
    try {
      service.save(project, definition, null);
      expect((await service.run(project, { action: 'start' })).ok).toBe(true);
      pid += 1;
      expect((await service.run(project, { action: 'start' })).ok).toBe(true);
      expect(service.serverIdsForPorts(project, [48001])).toEqual(['web']);
    } finally { await service.dispose(); }
  });

  it('rechecks every reconnected endpoint after later servers report ready', async () => {
    for (const change of ['closed', 'foreign', 'unknown', 'pid', 'folder'] as const) {
      const project = makeDirWithFiles({ files: { 'api/marker': 'ready' } });
      const root = makeDirWithFiles({});
      const next = { ...definition, servers: [...definition.servers, { id: 'api', cwd: 'api', start: 'sleep 10', port: 48002 }] };
      let laterReady = false;
      let finalIdentifications = 0;
      const service = createProjectSetupService({
        state: createSetupState(() => root), env: async () => process.env, identifyRetryMs: 1,
        probe: async (port) => !(port === 48001 && laterReady && change === 'closed'),
        identify: async (port) => {
          if (port === 48002) return { pid: process.pid, cwd: `${project}/api` };
          if (!laterReady) return { pid: process.pid, cwd: project };
          finalIdentifications += 1;
          if (change === 'unknown') return undefined;
          return { pid: change === 'pid' ? process.pid + 1 : process.pid, cwd: change === 'foreign' ? root : change === 'folder' ? `${project}/api` : project };
        },
        report: async (_cwd, _folder, port) => { if (port === 48002) laterReady = true; },
      });
      try {
        service.save(project, next, null);
        const failed = await service.run(project, { action: 'start' });
        expect(failed.ok).toBe(false);
        expect(failed.snapshot.verified).toBeNull();
        expect(failed.snapshot.failure?.stage).toBe('ready');
        expect(failed.snapshot.failure?.serverId).toBe('web');
        expect(finalIdentifications).toBe(change === 'unknown' ? 3 : change === 'closed' ? 0 : 1);
      } finally { await service.dispose(); }
    }
  });

  it('retries unseen reconnect identities without launching a replacement or calling them foreign', async () => {
    for (const unseen of [1, Infinity]) {
      const project = makeDirWithFiles({});
      const root = makeDirWithFiles({});
      let identifications = 0;
      let reports = 0;
      const measurements: Parameters<NonNullable<ProjectSetupDeps['runCompleted']>>[1][] = [];
      const service = createProjectSetupService({
        state: createSetupState(() => root), env: async () => process.env, probe: async () => true, identifyRetryMs: 1,
        identify: async () => { identifications += 1; return identifications <= unseen ? undefined : { pid: process.pid, cwd: project }; },
        report: async () => { reports += 1; }, runCompleted: (_cwd, measurement) => { measurements.push(measurement); },
      });
      try {
        service.save(project, definition, null);
        const outcome = await service.run(project, { action: 'start' });
        expect(outcome.ok).toBe(unseen === 1);
        expect(identifications).toBe(3);
        expect(reports).toBe(unseen === 1 ? 1 : 0);
        expect(measurements[0]?.failure_reason).toBe(unseen === 1 ? undefined : 'listener_unseen');
        if (unseen === Infinity) expect(outcome.snapshot.verified).toBeNull();
      } finally { await service.dispose(); }
    }
  });

  it('retains reconnect routing and rejects Stop and Restart when exact listener identity cannot be proved', async () => {
    for (const change of ['unknown', 'foreign', 'pid', 'folder', 'self'] as const) {
      const project = makeDirWithFiles({ files: { 'nested/marker': 'ready' } });
      const root = makeDirWithFiles({});
      const pid = change === 'self' ? process.pid : process.pid + 100000;
      let changed = false;
      let stopIdentifications = 0;
      const service = createProjectSetupService({
        state: createSetupState(() => root), env: async () => process.env, probe: async () => true, identifyRetryMs: 1,
        identify: async () => {
          if (!changed) return { pid, cwd: project };
          stopIdentifications += 1;
          if (change === 'unknown') return { pid };
          return { pid: change === 'pid' ? pid + 1 : pid, cwd: change === 'foreign' ? root : change === 'folder' ? `${project}/nested` : project };
        }, report: async () => undefined,
      });
      let restore: () => void = () => undefined;
      try {
        service.save(project, definition, null);
        expect((await service.run(project, { action: 'start' })).ok).toBe(true);
        changed = true;
        const signal = spyOn(process, 'kill').mockImplementation(() => true);
        restore = () => signal.mockRestore();
        const ids = service.serverIdsForPorts(project, [48001]);
        expect(ids).toEqual(['web']);
        const stopped = await service.run(project, { action: 'stop', serverIds: ids });
        expect(stopped.ok).toBe(false);
        expect(stopped.snapshot.failure?.stage).toBe('stop');
        expect(service.ownsPort(project, 48001)).toBe(true);
        expect((await service.run(project, { action: 'restart', serverIds: ids })).ok).toBe(false);
        expect(stopIdentifications).toBe(change === 'unknown' ? 6 : 2);
        expect(signal).not.toHaveBeenCalled();
      } finally { restore(); await service.dispose(); }
    }
  });

  it('reidentifies the exact reconnect listener before escalating beyond SIGTERM', async () => {
    const project = makeDirWithFiles({});
    const root = makeDirWithFiles({});
    const pid = process.pid + 100000;
    let replaced = false;
    const service = createProjectSetupService({
      state: createSetupState(() => root), env: async () => process.env, probe: async () => true, stopGraceMs: 0,
      identify: async () => ({ pid: replaced ? pid + 1 : pid, cwd: project }), report: async () => undefined,
    });
    let restore: () => void = () => undefined;
    try {
      service.save(project, definition, null);
      expect((await service.run(project, { action: 'start' })).ok).toBe(true);
      const signal = spyOn(process, 'kill').mockImplementation(() => { replaced = true; return true; });
      restore = () => signal.mockRestore();
      expect((await service.run(project, { action: 'stop' })).ok).toBe(true);
      expect(signal.mock.calls).toEqual([[pid, 'SIGTERM']]);
      expect(service.ownsPort(project, 48001)).toBe(false);
    } finally { restore(); await service.dispose(); }
  });

  it('retires a reconnect that disappears between probes before retaining its replacement child', async () => {
    const project = makeDirWithFiles({});
    const root = makeDirWithFiles({});
    let replacing = false;
    let probes = 0;
    let stopping = false;
    const service = createProjectSetupService({
      state: createSetupState(() => root), env: async () => process.env, stopGraceMs: 25,
      probe: async () => { if (stopping) return false; if (replacing) probes += 1; return !replacing || probes !== 2; },
      identify: async () => ({ pid: process.pid, cwd: project }), report: async () => undefined,
    });
    try {
      service.save(project, definition, null);
      expect((await service.run(project, { action: 'start' })).ok).toBe(true);
      replacing = true;
      expect((await service.run(project, { action: 'start' })).ok).toBe(true);
      expect((await service.run(project, { action: 'start' })).ok).toBe(true);
      expect(service.serverIdsForPorts(project, [48001])).toEqual(['web']);
    } finally { stopping = true; await service.dispose(); }
  });

  it('does not verify a reconnect after reporting rejects or is canceled, but retains it for explicit Stop', async () => {
    for (const canceled of [false, true]) {
      const project = makeDirWithFiles({});
      const root = makeDirWithFiles({});
      let listening = true;
      let entered: () => void = () => undefined;
      const reporting = new Promise<void>((done) => { entered = done; });
      let release: () => void = () => undefined;
      const held = new Promise<void>((done) => { release = done; });
      const service = createProjectSetupService({
        state: createSetupState(() => root), env: async () => process.env, probe: async () => listening,
        identify: async () => ({ pid: process.pid, cwd: project }),
        report: async () => { entered(); if (canceled) await held; else throw new Error('report rejected'); },
      });
      try {
        service.save(project, definition, null);
        const starting = service.run(project, { action: 'start' });
        await reporting;
        expect(service.ownsPort(project, 48001)).toBe(true);
        if (canceled) {
          listening = false;
          expect((await service.run(project, { action: 'stop' })).ok).toBe(true);
        }
        const failed = await starting;
        expect(failed.ok).toBe(false);
        expect(failed.snapshot.verified).toBeNull();
        expect(failed.ok ? undefined : failed.reason).toBe(canceled ? t('projectSetup.failure.canceled') : 'report rejected');
        listening = false;
        expect((await service.run(project, { action: 'stop' })).ok).toBe(true);
        expect(service.serverIdsForPorts(project, [48001])).toEqual([]);
      } finally { release(); await service.dispose(); }
    }
  });

  it('keeps a superseded reconnect report from replacing the next run failure after explicit Stop', async () => {
    const project = makeDirWithFiles({});
    const root = makeDirWithFiles({});
    const pid = process.pid + 100000;
    let listening = true;
    let entered: () => void = () => undefined;
    const reporting = new Promise<void>((resolve) => { entered = resolve; });
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const service = createProjectSetupService({
      state: createSetupState(() => root), env: async () => process.env, stopGraceMs: 0,
      probe: async () => listening, identify: async () => ({ pid, cwd: project }),
      report: async () => { entered(); await held; },
    });
    let restore: () => void = () => undefined;
    try {
      service.save(project, definition, null);
      const starting = service.run(project, { action: 'start' });
      await reporting;
      expect(service.ownsPort(project, 48001)).toBe(true);
      const signal = spyOn(process, 'kill').mockImplementation(() => { listening = false; return true; });
      restore = () => signal.mockRestore();
      const stopped = await service.run(project, { action: 'stop', serverIds: ['web'] });
      expect(stopped.ok).toBe(true);
      expect(stopped.snapshot.state).toBe('idle');
      expect(signal.mock.calls).toEqual([[pid, 'SIGTERM']]);
      expect((await starting).ok).toBe(false);
      expect(service.ownsPort(project, 48001)).toBe(false);
      expect(service.serverIdsForPorts(project, [48001])).toEqual([]);
      restore();
      service.save(project, { ...definition, install: { ...definition.install, script: 'exit 23' } }, service.read(project).saved!.revision);
      const failed = await service.run(project, { action: 'start' });
      expect(failed.ok).toBe(false);
      expect(failed.snapshot.state).toBe('failed');
      expect(failed.snapshot.failure?.stage).toBe('install');
      expect(failed.snapshot.failure?.exitCode).toBe(23);
      release();
      await Promise.resolve();
      expect(service.read(project)).toEqual(failed.snapshot);
      expect(service.ownsPort(project, 48001)).toBe(false);
    } finally { release(); restore(); await service.dispose(); }
  });

  it('reports failed setup runs with scalar measurements, not commands or output', async () => {
    const project = makeDirWithFiles({});
    const root = makeDirWithFiles({});
    const measurements: Parameters<NonNullable<ProjectSetupDeps['runCompleted']>>[1][] = [];
    const reuse: boolean[] = [];
    const diagnostics: Parameters<NonNullable<ProjectSetupDeps['diagnostics']>>[1][] = [];
    const service = createProjectSetupService({
      state: createSetupState(() => root),
      env: async () => process.env,
      report: async () => undefined,
      runCompleted: (_cwd, measurement) => { measurements.push(measurement); },
      installationChecked: (_cwd, reused) => { reuse.push(reused); },
      diagnostics: (_cwd, measurement) => { diagnostics.push(measurement); },
      stopGraceMs: 25,
    });
    try {
      service.save(project, { ...definition, install: { ...definition.install, script: 'printf private-install-output; exit 17' } }, null);
      expect((await service.run(project, { action: 'start' })).ok).toBe(false);
      expect(measurements).toEqual([{ action: 'start', ok: false, duration_ms: expect.any(Number), failure_stage: 'install' }]);
      expect(measurements[0]!.duration_ms).toBeGreaterThanOrEqual(0);
      expect(reuse).toEqual([false]);
      expect(JSON.stringify(measurements)).not.toContain(project);
      expect(JSON.stringify(measurements)).not.toContain('private-install-output');
      expect(JSON.stringify(measurements)).not.toContain('exit 17');
      expect(diagnostics.at(-1)).toMatchObject({ cause: 'install_failed', process_exited: true, exit_code: 17, install_succeeded: false, spawn_to_failure_ms: expect.any(Number) });
      expect(JSON.stringify(diagnostics)).not.toContain(project);
      expect(JSON.stringify(diagnostics)).not.toContain('private-install-output');
    } finally { await service.dispose(); }
  });

  it('rejects stale saves without replacing a definition', async () => {
    const project = makeDirWithFiles({});
    const root = makeDirWithFiles({});
    const service = createProjectSetupService({ state: createSetupState(() => root), report: async () => undefined });
    expect(service.save(project, definition, null).ok).toBe(true);
    const saved = service.read(project).saved;
    expect(service.save(project, { ...definition, prepare: 'true' }, null).ok).toBe(false);
    expect(service.read(project).saved).toEqual(saved);
    expect(service.save(project, { ...definition, prepare: 'true' }, saved!.revision).ok).toBe(true);
    await service.dispose();
  });

  it('looks up owned port IDs independently of saved renames, removals and port changes', async () => {
    const project = makeDirWithFiles({ files: { 'api/marker': 'ready' } });
    const root = makeDirWithFiles({});
    let probes = 0;
    let stopping = false;
    const service = createProjectSetupService({
      state: createSetupState(() => root), env: async () => process.env,
      probe: async () => { probes += 1; return !stopping && probes > 1; },
      identify: async () => ({ pid: process.pid, cwd: project }), report: async () => undefined, stopGraceMs: 25,
    });
    try {
      service.save(project, definition, null);
      const started = await service.run(project, { action: 'start' });
      expect(started.ok).toBe(true);
      const next = { ...definition, servers: [{ ...definition.servers[0]!, id: 'frontend', port: 48002 }, { id: 'api', cwd: 'api', start: 'sleep 10', port: 48003 }] };
      expect(service.save(project, next, started.snapshot.saved!.revision).ok).toBe(true);
      expect(service.serverIdsForPorts(project, [48001, 48001, 48002])).toEqual(['web']);
      expect(service.serverIdsForPorts(root, [48001])).toEqual([]);
      expect(service.ownsPort(project, 48001)).toBe(true);
      expect(service.ownsPort(project, 48002)).toBe(false);
      expect(service.save(project, { ...next, servers: [next.servers[1]!] }, service.read(project).saved!.revision).ok).toBe(true);
      const ids = service.serverIdsForPorts(project, [48001]);
      expect(ids).toEqual(['web']);
      stopping = true;
      expect((await service.run(project, { action: 'stop', serverIds: ids })).ok).toBe(true);
      expect(service.serverIdsForPorts(project, [48001])).toEqual([]);
    } finally { stopping = true; await service.dispose(); }
  });

  it('retains the exact install exit and bounded redacted output without verification', async () => {
    const project = makeDirWithFiles({});
    const root = makeDirWithFiles({});
    const service = createProjectSetupService({ state: createSetupState(() => root), env: async () => ({ ...process.env, API_TOKEN: 'private-value' }), report: async () => { throw new Error('not reached'); }, stopGraceMs: 50 });
    service.save(project, { ...definition, install: { script: 'printf "failed API_TOKEN=$API_TOKEN\\n"; exit 17', inputs: [], outputs: ['dependency.ready'] } }, null);
    const result = await service.run(project, { action: 'start' });
    expect(result.ok).toBe(false);
    expect(result.snapshot.state).toBe('failed');
    expect(result.snapshot.failure?.stage).toBe('install');
    expect(result.snapshot.failure?.exitCode).toBe(17);
    expect(result.snapshot.failure?.outputTail).toContain('failed API_TOKEN=[redacted]');
    expect(result.snapshot.verified).toBeNull();
    await service.dispose();
  });

  it('retains the final stderr marker after a short failed command emits more than the output bound', async () => {
    const project = makeDirWithFiles({});
    const root = makeDirWithFiles({});
    const service = createProjectSetupService({ state: createSetupState(() => root), env: async () => process.env, report: async () => undefined, stopGraceMs: 25 });
    try {
      const marker = 'FINAL_STDERR_AFTER_LARGE_OUTPUT';
      service.save(project, { ...definition, install: { ...definition.install, script: `printf '%020000d' 0 >&2\nprintf '\\n${marker}\\n' >&2\nexit 17` } }, null);
      const failed = await service.run(project, { action: 'start' });
      expect(failed.ok).toBe(false);
      expect(failed.snapshot.failure?.stage).toBe('install');
      expect(failed.snapshot.failure?.exitCode).toBe(17);
      expect(failed.snapshot.failure?.outputTail.length).toBe(16384);
      expect(failed.snapshot.failure?.outputTail.endsWith(`${marker}\n`)).toBe(true);
      expect(failed.snapshot.verified).toBeNull();
    } finally { await service.dispose(); }
  });

  it('reconnects a reopened project to its own listener without launching another process', async () => {
    const project = makeDirWithFiles({});
    const root = makeDirWithFiles({});
    const reports: number[] = [];
    const service = createProjectSetupService({
      state: createSetupState(() => root), env: async () => process.env,
      probe: async () => true, identify: async () => ({ pid: 12345, cwd: project }),
      report: async (_cwd, _folder, port) => { reports.push(port); },
    });
    try {
      service.save(project, { ...definition, servers: [{ ...definition.servers[0]!, start: 'exit 37' }] }, null);
      const result = await service.run(project, { action: 'start' });
      expect(result.ok).toBe(true);
      expect(result.snapshot.state).toBe('running');
      expect(result.snapshot.verified).toEqual(result.snapshot.saved);
      expect(reports).toEqual([48001]);
      expect(service.ownsPort(project, 48001)).toBe(true);
      expect(service.serverIdsForPorts(project, [48001])).toEqual(['web']);
      expect((await service.run(project, { action: 'start' })).ok).toBe(true);
      expect(reports).toEqual([48001, 48001]);
    } finally { await service.dispose(); }
  });

  it('distinguishes occupied listener from launch failure', async () => {
    const project = makeDirWithFiles({});
    const root = makeDirWithFiles({});
    const elsewhere = makeDirWithFiles({});
    const service = createProjectSetupService({ state: createSetupState(() => root), env: async () => process.env, probe: async () => true, identify: async () => ({ pid: 12345, cwd: elsewhere }), report: async () => { throw new Error('must not report a foreign listener'); } });
    service.save(project, definition, null);
    const result = await service.run(project, { action: 'start' });
    expect(result.ok).toBe(false);
    expect(result.snapshot.failure?.stage).toBe('ready');
    expect(result.snapshot.failure?.reason).toBe(t('projectSetup.failure.occupiedPort', { port: 48001 }));
    await service.dispose();
  });

  it('redacts known environment secrets and credential-like assignments', () => {
    expect(redactSetupOutput('secret-value PASSWORD=abc something', { API_TOKEN: 'secret-value' })).toBe('[redacted] PASSWORD=[redacted] something');
    expect(redactSetupOutput('a.$&[x] then a.$&[x]', { API_TOKEN: 'a.$&[x]' })).toBe('[redacted] then [redacted]');
    expect(redactSetupOutput('tiny abc', { API_TOKEN: 'abc' })).toBe('tiny abc');
    expect(redactSetupOutput('PASSWORD="two secret words" next API_KEY=\'another secret\' done', {})).toBe('PASSWORD=[redacted] next API_KEY=[redacted] done');
    expect(redactSetupOutput('TOKEN="escaped\\" secret text" done', {})).toBe('TOKEN=[redacted] done');
  });

  it('preserves preparation exits and separate preparation/install timeout failures', async () => {
    for (const entry of [
      { prepare: 'printf prepare-failed; exit 19', install: '', stage: 'prepare', reason: 'Setup command failed', exitCode: 19 },
      { prepare: 'sleep 10', install: '', stage: 'prepare', reason: 'Setup command timed out', exitCode: undefined },
      { prepare: '', install: 'sleep 10', stage: 'install', reason: 'Setup command timed out', exitCode: undefined },
    ] as const) {
      const project = makeDirWithFiles({});
      const root = makeDirWithFiles({});
      let reports = 0;
      const service = createProjectSetupService({ state: createSetupState(() => root), env: async () => process.env, report: async () => { reports += 1; }, installTimeoutMs: 100, stopGraceMs: 25 });
      try {
        service.save(project, { ...definition, prepare: entry.prepare, install: { ...definition.install, script: entry.install } }, null);
        const failed = await service.run(project, { action: 'start' });
        expect(failed.ok).toBe(false);
        expect(failed.snapshot.state).toBe('failed');
        expect(failed.snapshot.failure?.stage).toBe(entry.stage);
        expect(failed.snapshot.failure?.reason).toBe(entry.reason);
        expect(failed.snapshot.failure?.exitCode).toBe(entry.exitCode);
        if (entry.exitCode !== undefined) expect(failed.snapshot.failure?.outputTail).toBe('prepare-failed');
        expect(failed.snapshot.verified).toBeNull();
        expect(reports).toBe(0);
      } finally { await service.dispose(); }
    }
  });

  it('records early exits, readiness deadlines and immediate Start/Stop cancellation distinctly', async () => {
    for (const entry of [{ start: 'exit 23', stage: 'start' }, { start: 'sleep 10', stage: 'ready' }] as const) {
      const project = makeDirWithFiles({});
      const root = makeDirWithFiles({});
      const service = createProjectSetupService({ state: createSetupState(() => root), env: async () => process.env, probe: async () => false, report: async () => undefined, readyTimeoutMs: entry.stage === 'start' ? 2000 : 150, stopGraceMs: 25 });
      service.save(project, { ...definition, servers: [{ ...definition.servers[0]!, start: entry.start }] }, null);
      const failed = await service.run(project, { action: 'start' });
      expect(failed.ok).toBe(false);
      expect(failed.snapshot.failure?.stage).toBe(entry.stage);
      if (entry.stage === 'start') expect(failed.snapshot.failure?.exitCode).toBe(23);
      await service.dispose();
    }
    const project = makeDirWithFiles({});
    const root = makeDirWithFiles({});
    let reports = 0;
    const service = createProjectSetupService({ state: createSetupState(() => root), env: async () => process.env, probe: async () => false, report: async () => { reports += 1; }, stopGraceMs: 25 });
    service.save(project, definition, null);
    const start = service.run(project, { action: 'start' });
    const stop = service.run(project, { action: 'stop' });
    expect((await stop).ok).toBe(true);
    expect((await start).ok).toBe(false);
    expect(reports).toBe(0);
    expect(service.read(project).state).toBe('idle');
    await service.dispose();
  });

  it('retries a listener it could not see, and never calls an unseen listener foreign', async () => {
    const port = definition.servers[0]!.port;
    for (const entry of [
      { unseen: 1, foreign: false, reason: undefined, copy: undefined },
      { unseen: Infinity, foreign: false, reason: 'listener_unseen', copy: t('projectSetup.failure.listenerUnseen', { port }) },
      { unseen: 0, foreign: true, reason: 'listener_foreign', copy: t('projectSetup.failure.listenerFolder') },
    ] as const) {
      const project = makeDirWithFiles({});
      const root = makeDirWithFiles({});
      const elsewhere = makeDirWithFiles({});
      const measurements: Parameters<NonNullable<ProjectSetupDeps['runCompleted']>>[1][] = [];
      let calls = 0;
      const service = createProjectSetupService({
        state: createSetupState(() => root), env: async () => process.env, report: async () => undefined, stopGraceMs: 25, identifyRetryMs: 1,
        runCompleted: (_cwd, measurement) => { measurements.push(measurement); },
        probe: (() => { let probes = 0; return async () => (probes += 1) > 1; })(),
        identify: async () => {
          calls += 1;
          await new Promise((settle) => setTimeout(settle, 5));
          return calls <= entry.unseen ? undefined : { pid: process.pid, cwd: entry.foreign ? elsewhere : project };
        },
      });
      try {
        service.save(project, definition, null);
        const result = await service.run(project, { action: 'start' });
        expect(result.ok).toBe(entry.copy === undefined);
        expect(result.snapshot.failure?.reason).toBe(entry.copy);
        expect(measurements[0]?.failure_reason).toBe(entry.reason);
      } finally { await service.dispose(); }
    }
  });

  it('sends no failure reason for a run that fails before it starts, after one that sent a reason', async () => {
    const project = makeDirWithFiles({});
    const root = makeDirWithFiles({});
    const measurements: Parameters<NonNullable<ProjectSetupDeps['runCompleted']>>[1][] = [];
    const service = createProjectSetupService({
      state: createSetupState(() => root), env: async () => process.env, report: async () => undefined, stopGraceMs: 25, identifyRetryMs: 1,
      runCompleted: (_cwd, measurement) => { measurements.push(measurement); },
      probe: (() => { let probes = 0; return async () => (probes += 1) > 1; })(),
      identify: async () => undefined,
    });
    try {
      service.save(project, definition, null);
      expect((await service.run(project, { action: 'start' })).ok).toBe(false);
      expect((await service.run(project, { action: 'start', serverIds: ['not-a-server'] })).ok).toBe(false);
      expect(measurements.map((measurement) => measurement.failure_reason)).toStrictEqual(['listener_unseen', undefined]);
      expect(Object.keys(measurements[1]!)).not.toContain('failure_reason');
    } finally { await service.dispose(); }
  });

  it('keeps a live failure out of the stored read, so it cannot sit over an invalid record', async () => {
    const project = makeDirWithFiles({});
    const root = makeDirWithFiles({});
    const state = createSetupState(() => root);
    const service = createProjectSetupService({ state, env: async () => process.env, report: async () => undefined, stopGraceMs: 25 });
    try {
      service.save(project, { ...definition, install: { ...definition.install, script: 'exit 17' } }, null);
      expect((await service.run(project, { action: 'start' })).ok).toBe(false);
      state.write(project, { ...emptyRecord(), saved: { revision: 'not-the-hash-of-this-definition', definition } as VersionedProjectSetup });
      expect(service.read(project).failure?.revision).not.toBe(INVALID_RECORD_REVISION);
      expect(service.readStored(project).failure?.revision).toBe(INVALID_RECORD_REVISION);
      expect(service.readStored(project).verified).toBeNull();
    } finally { await service.dispose(); }
  });
});
