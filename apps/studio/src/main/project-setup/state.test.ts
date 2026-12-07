import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'bun:test';
import { cleanupTempFixtures, makeDirWithFiles } from '@studio/fixtures';
import { t } from '@studio/i18n';
import { canonicalPath } from '../lib/canonical-path.js';
import { createSetupState, emptyRecord, INVALID_RECORD_REVISION, validatePaths, versionDefinition } from './state.js';

afterAll(cleanupTempFixtures);
const definition = () => ({ prepare: '', install: { script: '', inputs: ['package.json'], outputs: ['node_modules'] }, servers: [{ id: 'web', cwd: '.', start: 'npm run dev', port: 3000 }] });

describe('project setup state', () => {
  it('keeps legacy definition serialization and revision when Preview URL is absent', () => {
    const legacy = definition();
    const versioned = versionDefinition(legacy);
    expect(JSON.stringify(versioned.definition)).toBe(JSON.stringify(legacy));
    expect(versioned.revision).toBe(createHash('sha256').update(JSON.stringify(legacy)).digest('hex'));
    expect(Object.hasOwn(versioned.definition.servers[0]!, 'previewUrl')).toBe(false);
    expect(versionDefinition({ ...legacy, servers: [{ ...legacy.servers[0], previewUrl: undefined }] })).toEqual(versioned);
  });

  it('normalizes, versions and persists an explicit Preview URL', () => {
    const root = makeDirWithFiles({});
    const project = makeDirWithFiles({});
    const saved = versionDefinition({ ...definition(), servers: [{ ...definition().servers[0], previewUrl: ' HTTPS://WEB.LOCALHOST:443/preview?theme=dark#card ' }] });
    expect(saved.definition.servers[0]!.previewUrl).toBe('https://web.localhost/preview?theme=dark#card');
    expect(saved.revision).not.toBe(versionDefinition(definition()).revision);
    const state = createSetupState(() => root);
    state.write(project, { ...emptyRecord(), saved });
    state.reset();
    expect(state.read(project).saved).toEqual(saved);
  });

  it('rejects invalid Preview URLs and unrelated server fields', () => {
    for (const previewUrl of [null, 3000, '', 'web.localhost', 'https:///web.localhost', 'file://localhost/app', 'https://user:password@web.localhost', 'https://web.localhost/\nroute', 'https://web.localhost/%00', `https://web.localhost/${'a'.repeat(8192)}`]) {
      expect(() => versionDefinition({ ...definition(), servers: [{ ...definition().servers[0], previewUrl }] }), String(previewUrl)).toThrow();
    }
    expect(() => versionDefinition({ ...definition(), servers: [{ ...definition().servers[0], unexpected: true }] })).toThrow();
  });

  it('refuses another saved server loopback port and duplicate preview origins', () => {
    const web = { id: 'web', cwd: '.', start: 'node web.js', port: 4310, previewUrl: 'http://localhost:4311/design' };
    const api = { id: 'api', cwd: 'api', start: 'node api.js', port: 4311 };
    expect(() => versionDefinition({ ...definition(), servers: [web, api] })).toThrow(t('projectSetup.preview.conflict'));
    expect(() => versionDefinition({ ...definition(), servers: [{ ...web, previewUrl: 'https://app.example.test/a' }, { ...api, previewUrl: 'https://app.example.test/b' }] })).toThrow(t('projectSetup.preview.conflict'));
    expect(versionDefinition({ ...definition(), servers: [{ ...web, previewUrl: 'https://app.example.test/design' }, api] }).definition.servers[0]!.previewUrl).toBe('https://app.example.test/design');
  });

  it('allows self and unclaimed loopback ports without conflating named hosts with server ports', () => {
    const web = { id: 'web', cwd: '.', start: 'node web.js', port: 4310 };
    const api = { id: 'api', cwd: 'api', start: 'node api.js', port: 4311 };
    for (const previewUrl of ['http://localhost:4310/design', 'http://127.0.0.1:4310/design', 'http://localhost:4999/design', 'https://app.example.test:4311/design']) {
      expect(versionDefinition({ ...definition(), servers: [{ ...web, previewUrl }, api] }).definition.servers[0]!.previewUrl).toBe(previewUrl);
    }
    expect(() => versionDefinition({ ...definition(), servers: [api, { ...web, previewUrl: 'http://127.0.0.1:4311/design' }] })).toThrow(t('projectSetup.preview.conflict'));
  });

  it('does not persist an absent project when forgetting it', () => {
    const root = makeDirWithFiles({});
    const project = makeDirWithFiles({});
    const state = createSetupState(() => root);
    state.forget(project);
    expect(existsSync(join(root, 'project-setup.json'))).toBe(false);
    expect(state.read(project)).toEqual(emptyRecord());
  });

  it('stores outside the project, reloads and retains verified separately', () => {
    const root = makeDirWithFiles({});
    const project = makeDirWithFiles({ files: { 'package.json': '{}' } });
    const state = createSetupState(() => root);
    const first = versionDefinition(definition());
    state.write(project, { ...emptyRecord(), saved: first, verified: first });
    const second = versionDefinition({ ...definition(), prepare: 'node --version' });
    state.write(project, { ...state.read(project), saved: second });
    state.reset();
    expect(state.read(project).saved).toEqual(second);
    expect(state.read(project).verified).toEqual(first);
    expect(JSON.parse(readFileSync(join(root, 'project-setup.json'), 'utf8')).version).toBe(1);
    expect(readFileSync(join(project, 'package.json'), 'utf8')).toBe('{}');
  });

  it('rejects traversal, absolute paths, duplicate folders/ports and symlink escapes', () => {
    const project = makeDirWithFiles({});
    const elsewhere = makeDirWithFiles({});
    symlinkSync(elsewhere, join(project, 'outside'));
    symlinkSync(join(elsewhere, 'missing'), join(project, 'dangling'));
    for (const cwd of ['../outside', '/tmp', 'outside', 'outside/not-created', 'dangling', 'dangling/nested']) {
      expect(() => validatePaths(project, versionDefinition({ ...definition(), servers: [{ ...definition().servers[0]!, cwd }] }).definition)).toThrow();
    }
    expect(() => versionDefinition({ ...definition(), servers: [...definition().servers, { id: 'api', cwd: './', start: 'node api', port: 3001 }] })).toThrow();
    expect(() => versionDefinition({ ...definition(), servers: [...definition().servers, { id: 'api', cwd: 'api', start: 'node api', port: 3000 }] })).toThrow();
  });

  it('refuses malformed decoded state and forgets only the canonical project', () => {
    const root = makeDirWithFiles({});
    const project = makeDirWithFiles({});
    const other = makeDirWithFiles({});
    const state = createSetupState(() => root);
    state.write(project, { ...emptyRecord(), saved: versionDefinition(definition()) });
    state.write(other, { ...emptyRecord(), saved: versionDefinition(definition()) });
    const canonical = canonicalPath(project);
    state.forget(project);
    rmSync(project, { recursive: true });
    state.reset();
    expect(state.read(canonical).saved).toBeNull();
    expect(state.read(other).saved).not.toBeNull();
    writeFileSync(join(root, 'project-setup.json'), JSON.stringify({ version: 1, data: { [canonicalPath(project)]: { saved: { revision: 'bad', definition: {} } } } }));
    state.reset();
    expect(state.read(project).saved).toBeNull();
  });

  it('forgets a deleted symlinked project through its original key after state recreation', () => {
    const root = makeDirWithFiles({});
    const container = makeDirWithFiles({});
    const project = join(container, 'project');
    mkdirSync(project);
    const links = makeDirWithFiles({});
    const alias = join(links, 'project');
    symlinkSync(project, alias);
    const other = makeDirWithFiles({});
    const state = createSetupState(() => root);
    const canonical = canonicalPath(alias);
    const saved = versionDefinition(definition());
    state.write(alias, { ...emptyRecord(), saved });
    state.write(other, { ...emptyRecord(), saved });
    rmSync(project, { recursive: true });
    rmSync(alias);
    const reopened = createSetupState(() => root);
    expect(reopened.read(alias).saved).toEqual(saved);
    reopened.forget(alias);
    const persisted = createSetupState(() => root);
    expect(persisted.read(canonical)).toEqual(emptyRecord());
    expect(persisted.read(other).saved).toEqual(saved);
    expect(JSON.parse(readFileSync(join(root, 'project-setup.json'), 'utf8')).data[canonical]).toBeUndefined();
  });

  it('reads every project as an invalid record while the state file is unreadable', () => {
    const root = makeDirWithFiles({});
    const project = makeDirWithFiles({});
    writeFileSync(join(root, 'project-setup.json'), '{"version":1,"data":{');
    const degraded = createSetupState(() => root);
    const record = degraded.read(project);
    expect(record.saved).toBeNull();
    expect(record.verified).toBeNull();
    expect(record.failure?.revision).toBe(INVALID_RECORD_REVISION);
    degraded.write(project, { ...emptyRecord(), saved: versionDefinition(definition()) });
    expect(degraded.read(project).failure).toBeNull();
  });

  it('locates legacy canonical records through an existing symlink ancestor after deletion', () => {
    const root = makeDirWithFiles({});
    const container = makeDirWithFiles({});
    const project = join(container, 'project');
    mkdirSync(project);
    const links = makeDirWithFiles({});
    const alias = join(links, 'container');
    symlinkSync(container, alias);
    const spelling = join(alias, 'project');
    const canonical = canonicalPath(spelling);
    writeFileSync(join(root, 'project-setup.json'), JSON.stringify({ version: 1, data: { [canonical]: { ...emptyRecord(), saved: versionDefinition(definition()) } } }));
    rmSync(project, { recursive: true });
    const reopened = createSetupState(() => root);
    reopened.forget(spelling);
    expect(createSetupState(() => root).read(canonical)).toEqual(emptyRecord());
    expect(JSON.parse(readFileSync(join(root, 'project-setup.json'), 'utf8')).data[canonical]).toBeUndefined();
  });
});
