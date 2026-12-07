import { afterAll, describe, expect, it } from 'bun:test';
import { cleanupTempFixtures, makeDirWithFiles } from '@studio/fixtures';
import { createProjectSetupService } from './runner.js';
import { createSetupState } from './state.js';

afterAll(cleanupTempFixtures);

const definition = {
  prepare: '', install: { script: '', inputs: [], outputs: [] },
  servers: [{ id: 'web', cwd: '.', start: 'portless web vite', port: 49000 }],
};

describe('the setup service owns preview resolution', () => {
  it('uses the captured runner environment and refreshes it on the next run', async () => {
    const project = makeDirWithFiles({});
    const stateRoot = makeDirWithFiles({});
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
      environment = {};
      await service.run(project, { action: 'start' });
      expect(service.resolvePreview(project, 49000)).toEqual({ kind: 'detected', port: 49000, url: 'https://web.localhost/' });
      expect(service.read(project).previews?.['web']).toEqual(service.resolvePreview(project, 49000));
      expect(service.resolvePreview(project, 49001)).toEqual({ kind: 'port', port: 49001 });
    } finally { await service.dispose(); }
  });

  it('does not apply a captured environment after its run is canceled', async () => {
    const project = makeDirWithFiles({});
    const stateRoot = makeDirWithFiles({});
    const capture = Promise.withResolvers<NodeJS.ProcessEnv>();
    const service = createProjectSetupService({
      state: createSetupState(() => stateRoot), env: () => capture.promise,
      shell: () => undefined, report: async () => undefined,
    });
    try {
      service.save(project, definition, null);
      const running = service.run(project, { action: 'start' });
      await service.run(project, { action: 'stop' });
      capture.resolve({ PORTLESS_HTTPS: '0', PORTLESS_PORT: '1888' });
      await running;
      expect(service.resolvePreview(project, 49000)).toEqual({ kind: 'port', port: 49000 });
      expect(service.read(project).previews).toBeUndefined();
    } finally { capture.resolve({}); await service.dispose(); }
  });
});
