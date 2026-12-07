import { describe, expect, it } from 'bun:test';
import type { ProjectSetupDefinition, ProjectSetupSnapshot } from '@studio/events';
import { savePreviewUrl } from './preview-settings.js';

function fixture() {
  const snapshot: ProjectSetupSnapshot = {
    saved: { revision: 'original', definition: {
      prepare: '', install: { script: '', inputs: [], outputs: [] },
      servers: [{ id: 'web', cwd: '.', start: 'npm run dev', port: 3000 }, { id: 'api', cwd: 'api', start: 'npm start', port: 3001 }],
    } }, verified: null, state: 'idle', failure: null,
  };
  const writes: { cwd: string; definition: ProjectSetupDefinition; revision: string }[] = [];
  const deps = {
    read: () => snapshot,
    save: (cwd: string, definition: unknown, revision: string) => {
      writes.push({ cwd, definition: definition as ProjectSetupDefinition, revision });
      return { ok: true as const, snapshot };
    },
  };
  return { snapshot, writes, deps };
}

describe('saving only a server preview address', () => {
  it('preserves commands and peers and writes the full normalized URL to the bound project', () => {
    const item = fixture();
    expect(savePreviewUrl(item.deps, '/project-one', { serverId: 'web', expectedRevision: 'original', preview: { kind: 'manual', url: 'https://web.localhost/design?theme=dark' } }).ok).toBe(true);
    expect(item.writes).toEqual([{ cwd: '/project-one', revision: 'original', definition: {
      ...item.snapshot.saved!.definition,
      servers: [{ ...item.snapshot.saved!.definition.servers[0]!, previewUrl: 'https://web.localhost/design?theme=dark' }, item.snapshot.saved!.definition.servers[1]!],
    } }]);
  });

  it('clears the override without saving an empty field', () => {
    const item = fixture();
    item.snapshot.saved!.definition.servers[0]!.previewUrl = 'https://web.localhost/';
    expect(savePreviewUrl(item.deps, '/project', { serverId: 'web', expectedRevision: 'original', preview: { kind: 'port' } }).ok).toBe(true);
    expect(Object.hasOwn(item.writes[0]!.definition.servers[0]!, 'previewUrl')).toBe(false);
  });

  it('rejects stale revisions, unknown servers and unsafe URLs without writing', () => {
    const item = fixture();
    for (const request of [
      { serverId: 'web', expectedRevision: 'stale', preview: { kind: 'manual' as const, url: 'https://web.localhost/' } },
      { serverId: 'missing', expectedRevision: 'original', preview: { kind: 'manual' as const, url: 'https://web.localhost/' } },
      ...['', ' ', 'file://localhost/a', 'https://user:password@web.localhost/', 'not a url'].map((url) => ({ serverId: 'web', expectedRevision: 'original', preview: { kind: 'manual' as const, url } })),
    ]) expect(savePreviewUrl(item.deps, '/project', request).ok).toBe(false);
    expect(item.writes).toEqual([]);
  });
});
