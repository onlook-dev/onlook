import { expect, it } from 'bun:test';
import { replacePreviewUrl, type ProjectSetupDefinition } from './project-setup.js';
import type { IpcRequest } from './ipc.js';

const definition: ProjectSetupDefinition = {
  prepare: '', install: { script: 'bun install', inputs: ['package.json'], outputs: ['node_modules'] },
  servers: [
    { id: 'web', cwd: '.', start: 'bun dev', port: 3000, previewUrl: 'https://web.localhost/old' },
    { id: 'api', cwd: 'api', start: 'bun dev', port: 3001 },
  ],
};

it('replaces or clears only the selected manual URL without mutating the definition', () => {
  const changed = replacePreviewUrl(definition, 'web', 'https://web.localhost/new');
  expect(changed.servers[0]?.previewUrl).toBe('https://web.localhost/new');
  expect(changed.servers[1]).toBe(definition.servers[1]);
  expect(changed.install).toBe(definition.install);
  expect(definition.servers[0]?.previewUrl).toBe('https://web.localhost/old');
  expect(replacePreviewUrl(definition, 'web', null).servers[0]).not.toHaveProperty('previewUrl');
  expect(replacePreviewUrl(definition, 'missing', null)).toEqual(definition);
});

it('carries an explicit port setting to clear a manual URL over IPC', () => {
  const manual: IpcRequest<'projectSetup:preview-url'> = {
    serverId: 'web', expectedRevision: 'revision', preview: { kind: 'manual', url: 'https://web.localhost/' },
  };
  const cleared: IpcRequest<'projectSetup:preview-url'> = { ...manual, preview: { kind: 'port' } };
  expect(cleared).toEqual({ serverId: 'web', expectedRevision: 'revision', preview: { kind: 'port' } });
  expect(cleared).not.toHaveProperty('previewUrl');
});
