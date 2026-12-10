import { afterAll, describe, expect, it } from 'bun:test';
import { join } from 'node:path';
import { cleanupTempFixtures, makeDirWithFiles } from '@studio/fixtures';
import type { PreviewClaim } from '@studio/events';
import { createProjectSetupService } from './runner.js';
import { createSetupState } from './state.js';

afterAll(cleanupTempFixtures);

const definition = {
  prepare: '', install: { script: '', inputs: [], outputs: [] },
  servers: [{ id: 'web', cwd: 'web', start: 'portless web --app-port {{port}} vite', port: 49000 }],
};
const proxyFiles = { 'proxy.port': '443', 'proxy.pid': String(process.pid), 'proxy.tls': '1', 'routes.json': '[]' };

describe('setup preview claim transitions', () => {
  for (const kind of ['manual', 'detected'] as const) {
    it(`preserves ${kind} previews for an automatically moved server and its unchanged sibling in snapshots and resolution`, async () => {
      const project = makeDirWithFiles({ files: { 'web/package.json': '{}', 'api/package.json': '{}' } });
      const root = makeDirWithFiles({});
      const elsewhere = makeDirWithFiles({});
      const proxy = makeDirWithFiles({ files: proxyFiles });
      const reports: PreviewClaim[] = [];
      const moves: number[][] = [];
      let replacementPort: number | undefined;
      const service = createProjectSetupService({
        state: createSetupState(() => root), env: async () => ({ PORTLESS_STATE_DIR: proxy }), shell: () => '/bin/sh',
        probe: async (port) => {
          if (port === 49000 || port === 49001) return true;
          if (replacementPort === undefined) { replacementPort = port; return false; }
          return port === replacementPort;
        },
        identify: async (port, context) => ({ pid: process.pid, cwd: port === 49000 ? elsewhere : context?.workspacePath }),
        report: async (_cwd, folder, port) => { reports.push(service.resolvePreview(project, port, folder)); },
        movePort: async (_cwd, from, to) => { moves.push([from, to]); return async () => undefined; },
      });
      try {
        const moved = { ...definition.servers[0]!, ...(kind === 'manual' ? { previewUrl: 'https://web.localhost/design?mode=dark' } : {}) };
        const configured = { ...definition, servers: [moved, { id: 'api', cwd: 'api', start: 'portless api vite', port: 49001 }] };
        const saved = service.save(project, configured, null);
        expect(saved.ok).toBe(true);
        const result = await service.run(project, { action: 'start' });
        expect(result.ok).toBe(true);
        expect(result.snapshot.state).toBe('running');
        const movedPort = result.snapshot.saved!.definition.servers[0]!.port;
        expect(movedPort).not.toBe(49000);
        expect(movedPort).toBe(replacementPort!);
        expect(moves).toEqual([[49000, movedPort]]);
        expect(result.snapshot.portMoves).toEqual([{ from: 49000, to: movedPort }]);
        expect(result.snapshot.saved!.revision).not.toBe(saved.snapshot.saved!.revision);
        expect(result.snapshot.saved!.definition.servers).toEqual([{ ...configured.servers[0]!, port: movedPort }, configured.servers[1]!]);
        expect(result.snapshot.verified).toEqual(result.snapshot.saved);
        const web: PreviewClaim = { kind, port: movedPort, url: kind === 'manual' ? 'https://web.localhost/design?mode=dark' : 'https://web.localhost/' };
        const api: PreviewClaim = { kind: 'detected', port: 49001, url: 'https://api.localhost/' };
        expect(result.snapshot.previews).toEqual({ web, api });
        expect(service.read(project).previews).toEqual(result.snapshot.previews);
        expect(service.resolvePreview(project, movedPort, join(project, 'web'))).toEqual(web);
        expect(service.resolvePreview(project, 49001, join(project, 'api'))).toEqual(api);
        expect(service.resolvePreview(project, 49000, join(project, 'web'))).toEqual({ kind: 'port', port: 49000 });
        expect(reports).toEqual([web, api]);
      } finally { await service.dispose(); }
    });
  }

  for (const manualFirst of [false, true]) {
    it(`gives a manual preview origin precedence over a detected claim when the manual definition is ${manualFirst ? 'first' : 'last'}`, async () => {
      const project = makeDirWithFiles({ files: { 'web/package.json': '{}', 'manual/package.json': '{}' } });
      const root = makeDirWithFiles({});
      const proxy = makeDirWithFiles({ files: proxyFiles });
      const service = createProjectSetupService({
        state: createSetupState(() => root), env: async () => ({ PORTLESS_STATE_DIR: proxy }), shell: () => '/bin/sh',
        probe: async () => true, identify: async (_port, context) => ({ pid: process.pid, cwd: context?.workspacePath }),
        report: async () => undefined,
      });
      try {
        const detected = definition.servers[0]!;
        const manual = { id: 'manual', cwd: 'manual', start: 'bun run dev', port: 49001, previewUrl: 'https://web.localhost/design?mode=dark' };
        expect(service.save(project, { ...definition, servers: manualFirst ? [manual, detected] : [detected, manual] }, null).ok).toBe(true);
        const result = await service.run(project, { action: 'start' });
        expect(result.ok).toBe(true);
        const claim: PreviewClaim = { kind: 'manual', port: 49001, url: manual.previewUrl };
        expect(result.snapshot.previews).toEqual({ manual: claim, web: { kind: 'conflict', port: 49000, url: 'https://web.localhost/', heldBy: 'manual' } });
        expect(service.read(project).previews).toEqual(result.snapshot.previews);
        expect(service.resolvePreview(project, 49001, join(project, 'manual'))).toEqual(claim);
        expect(service.resolvePreview(project, 49000, join(project, 'web'))).toEqual({ kind: 'port', port: 49000 });
      } finally { await service.dispose(); }
    });
  }

  for (const reversed of [false, true]) {
    it(`gives the first detected definition the origin when definitions are ${reversed ? 'reversed' : 'in their original order'}`, async () => {
      const project = makeDirWithFiles({ files: { 'web/package.json': '{}', 'sibling/package.json': '{}' } });
      const root = makeDirWithFiles({});
      const proxy = makeDirWithFiles({ files: proxyFiles });
      const service = createProjectSetupService({
        state: createSetupState(() => root), env: async () => ({ PORTLESS_STATE_DIR: proxy }), shell: () => '/bin/sh',
        probe: async () => true, identify: async (_port, context) => ({ pid: process.pid, cwd: context?.workspacePath }),
        report: async () => undefined,
      });
      try {
        const web = definition.servers[0]!;
        const sibling = { id: 'sibling', cwd: 'sibling', start: 'portless web vite', port: 49001 };
        const servers = reversed ? [sibling, web] : [web, sibling];
        expect(service.save(project, { ...definition, servers }, null).ok).toBe(true);
        const result = await service.run(project, { action: 'start' });
        expect(result.ok).toBe(true);
        const first = servers[0]!;
        const second = servers[1]!;
        const claim: PreviewClaim = { kind: 'detected', port: first.port, url: 'https://web.localhost/' };
        const previews = { [first.id]: claim, [second.id]: { kind: 'conflict' as const, port: second.port, url: 'https://web.localhost/', heldBy: first.id } };
        expect(result.snapshot.previews).toEqual(previews);
        expect(service.read(project).previews).toEqual(result.snapshot.previews);
        expect(service.resolvePreview(project, first.port, join(project, first.cwd))).toEqual(claim);
        expect(service.resolvePreview(project, second.port, join(project, second.cwd))).toEqual({ kind: 'port', port: second.port });
        service.refreshPreviews(project);
        expect(service.read(project).previews).toEqual(previews);
        expect(service.resolvePreview(project, first.port, join(project, first.cwd))).toEqual(claim);
        expect(service.resolvePreview(project, second.port, join(project, second.cwd))).toEqual({ kind: 'port', port: second.port });
      } finally { await service.dispose(); }
    });
  }
});
