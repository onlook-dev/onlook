import * as fs from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { cleanupTempFixtures, makeWorkspaceRoot, restoreWorkspaceRoot } from '@studio/fixtures';
import {
  blockedServerPorts,
  createServerEntry,
  invalidatePortMeasurements,
  portHeldByOtherProject,
  recordPortMeasurement,
  resetServerBookCache,
  serverBookEntries,
} from './book.js';
import { createServerHost } from './index.js';
import { verifiesFor } from './owner.js';

afterAll(() => {
  restoreWorkspaceRoot();
  cleanupTempFixtures();
});

describe('foreign ownership on the server-book wire', () => {
  let root: string;
  let project: string;
  let foreign: string;

  beforeEach(() => {
    root = makeWorkspaceRoot({ name: 'server-ownership-wire' });
    process.env['STUDIO_WORKSPACE_ROOT'] = root;
    resetServerBookCache();
    project = join(root, 'project');
    foreign = join(root, 'foreign');
    fs.mkdirSync(project, { recursive: true });
    fs.mkdirSync(foreign, { recursive: true });
  });

  it('omits plain books and carries live foreign ownership through release without local entries or extra emits', () => {
    const emitted = spyOn({ emit: () => undefined }, 'emit');
    const host = createServerHost({
      emit: emitted,
      createPortFollow: () => ({ observed: () => undefined }),
      authorPortMove: () => undefined,
      attributionRoots: () => ({ workspaceRoot: root }),
    });
    try {
      expect(host.snapshotFor(project)).toEqual({ entries: [], pending: false });
      const entry = createServerEntry(foreign, { folder: foreign, port: 3000, ownership: 'agent-started' });
      expect(host.snapshotFor(project)).toEqual({ entries: [], pending: false });
      recordPortMeasurement(foreign, entry.id, 3000, 'live');
      expect(host.snapshotFor(project)).toEqual({ entries: [], pending: false, blockedPorts: [3000] });
      expect(host.snapshotFor(foreign).blockedPorts).toBeUndefined();
      recordPortMeasurement(foreign, entry.id, 3000, 'dead');
      expect(host.snapshotFor(project)).toEqual({ entries: [], pending: false });
      expect(emitted).not.toHaveBeenCalled();
    } finally {
      host.dispose();
      emitted.mockRestore();
    }
  });

  it('reports canonical listener changes under the same lexical cwd but not unchanged measurements', () => {
    const alias = join(root, 'listener-alias');
    fs.symlinkSync(project, alias);
    const entry = createServerEntry(foreign, { folder: root, port: 3000, ownership: 'agent-started' });
    const identity = { pid: 12345, cwd: alias };
    const projectKey = fs.realpathSync.native(project);
    const entries = serverBookEntries(project);
    const record = (): boolean => {
      let listenerFolder: string | undefined;
      expect(verifiesFor(identity, root, foreign, (folder) => { listenerFolder = folder; })).toBe('ours');
      return recordPortMeasurement(foreign, entry.id, 3000, 'live', undefined, {
        verified: true, current: () => true, identity, listenerFolder: listenerFolder!,
      });
    };

    expect(record()).toBe(true);
    expect(blockedServerPorts(projectKey, entries)).toBeUndefined();
    expect(record()).toBe(false);
    fs.unlinkSync(alias);
    fs.symlinkSync(foreign, alias);
    expect(record()).toBe(true);
    expect(blockedServerPorts(projectKey, entries)).toEqual([3000]);
    expect(record()).toBe(false);
  });

  it('projects canonical listener containment without filesystem reads, including shared source folders', () => {
    const source = join(root, 'source');
    const alias = join(root, 'source-alias');
    fs.mkdirSync(source);
    fs.symlinkSync(source, alias);
    createServerEntry(project, { folder: source, port: 4000, ownership: 'users-own' });
    const shared = createServerEntry(foreign, { folder: source, port: 3000, ownership: 'users-own' });
    const unrelated = createServerEntry(foreign, { folder: foreign, port: 3001, ownership: 'agent-started' });
    const sharedIdentity = { pid: 12345, cwd: alias };
    const unrelatedIdentity = { pid: 12346, cwd: foreign };
    let sharedFolder: string | undefined;
    let unrelatedFolder: string | undefined;
    expect(verifiesFor(sharedIdentity, source, foreign, (folder) => { sharedFolder = folder; })).toBe('ours');
    expect(verifiesFor(unrelatedIdentity, foreign, foreign, (folder) => { unrelatedFolder = folder; })).toBe('ours');
    const listenerRealpath = spyOn(fs.realpathSync, 'native');
    try {
      recordPortMeasurement(foreign, shared.id, 3000, 'live', undefined, { verified: true, current: () => true, identity: sharedIdentity, listenerFolder: sharedFolder! });
      recordPortMeasurement(foreign, unrelated.id, 3001, 'live', undefined, { verified: true, current: () => true, identity: unrelatedIdentity, listenerFolder: unrelatedFolder! });
      expect(listenerRealpath.mock.calls.some(([path]) => path === alias)).toBe(false);
    } finally {
      listenerRealpath.mockRestore();
    }
    const projectKey = fs.realpathSync.native(project);
    const entries = serverBookEntries(project);
    expect(portHeldByOtherProject(project, 'http://localhost:3000')).toBe(false);
    expect(portHeldByOtherProject(project, 'http://localhost:3001')).toBe(true);
    const realpath = spyOn(fs.realpathSync, 'native');
    const readFile = spyOn(fs, 'readFileSync');
    try {
      expect(blockedServerPorts(projectKey, entries)).toEqual([3001]);
      expect(blockedServerPorts(projectKey, entries)).toEqual([3001]);
      expect(realpath).not.toHaveBeenCalled();
      expect(readFile).not.toHaveBeenCalled();
    } finally {
      realpath.mockRestore();
      readFile.mockRestore();
    }
    invalidatePortMeasurements(foreign);
    expect(blockedServerPorts(projectKey, entries)).toBeUndefined();
  });
});
