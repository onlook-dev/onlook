import { expect, jest, test } from 'bun:test';
import { validGithubProjectCommand, type GithubProjectCommand } from '@studio/events';
import { t } from '@studio/i18n';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { githubBackendFixture } from '../github-import/backend-fixtures.js';
import { createGithubProjectService } from '../github-project/service.js';
import { githubProjectTool } from './github-project-tool.js';
import { APPSERVER_APPROVAL_TOOLS, appServerToolRunner, appServerToolSpecs, inertToolSinks, toContentItems } from './appserver/tools.js';
import { STUDIO_AUTO_APPROVED_TOOLS, STUDIO_TOOLS } from './tool-names.js';

test('agent-run push uses main credentials and returns no credential to either harness', async () => {
  const password = 'fixture-password';
  let pushes = 0;
  const backend = { ...githubBackendFixture(), credential: async () => ({ status: 'ready', remoteUrl: 'https://github.com/example/design.git', username: 'x-access-token', password, expiresAt: Date.now() + 300_000 } as const) };
  const service = createGithubProjectService({
    enabled: () => true, subject: () => 'fixture-account', backend: () => backend,
    project: () => ({ baseBranch: 'main' }),
    facts: async () => ({ repository: 'example/design', remote: 'origin', branch: 'design-update', base: 'main', oid: 'a'.repeat(40), objectDirectory: join(tmpdir(), 'fixture-objects'), title: 'Update the design', dirty: false }),
    transport: async (credential, input) => {
      expect(credential.password === password).toBe(true);
      expect(input.operation).toBe('push');
      expect(Object.values(process.env).some((value) => value?.includes(password))).toBe(false);
      pushes += 1;
      return { ok: true, out: '', err: '', timedOut: false, missing: false, exitCode: 0 };
    },
    local: async () => ({ ok: true, out: '', err: '', timedOut: false, missing: false, exitCode: 0 }),
  });
  const definition = githubProjectTool((command, signal) => service.run(join(tmpdir(), 'agent-github-project'), command, signal));
  const result = await definition.handler({ operation: 'push', branch: undefined, title: undefined, body: undefined }, { signal: new AbortController().signal });
  expect(pushes).toBe(1);
  expect(JSON.stringify(result)).not.toContain(password);
  expect(JSON.stringify(toContentItems(result))).not.toContain(password);
  expect(JSON.parse((result.content[0] as { text: string }).text).code).toBe('pushed');
  expect(STUDIO_TOOLS.github_project.approval).toBe('card');
  expect(APPSERVER_APPROVAL_TOOLS).toContain('github_project');
  expect(STUDIO_AUTO_APPROVED_TOOLS).not.toContain('mcp__onlook__github_project');
});

test('agent cancellation reaches the service instead of delivering a late publication result', async () => {
  const controller = new AbortController();
  let observed: AbortSignal | undefined;
  const definition = githubProjectTool(async (_command, signal) => {
    observed = signal;
    return { code: 'cancelled', message: 'Cancelled' };
  });
  controller.abort();
  const result = await definition.handler({ operation: 'create-pr', title: 'Update the design', branch: undefined, body: undefined }, { signal: controller.signal });
  expect(observed).toBe(controller.signal);
  expect(result.isError).toBe(true);
});

test('Codex exposes connected publishing only on the GitHub import flag', async () => {
  const held = process.env['STUDIO_FLAGS'];
  try {
    const configured = { ...inertToolSinks(), onGithubProject: async () => ({ code: 'pushed' as const, message: 'Changes pushed to GitHub.' }) };
    process.env['STUDIO_FLAGS'] = 'github-import';
    expect(appServerToolSpecs(configured).some((tool) => tool.name === 'github_project')).toBe(true);
    const result = await appServerToolRunner(configured)('github_project', { operation: 'push' });
    expect(result.success).toBe(true);
    expect(JSON.parse((result.contentItems[0] as { text: string }).text).code).toBe('pushed');
    process.env['STUDIO_FLAGS'] = '-github-import';
    expect(appServerToolSpecs(configured).some((tool) => tool.name === 'github_project')).toBe(false);
  } finally {
    if (held === undefined) delete process.env['STUDIO_FLAGS'];
    else process.env['STUDIO_FLAGS'] = held;
  }
});

const invalidRequests: [string, unknown][] = [
  ['undefined', undefined],
  ['null', null],
  ['array', []],
  ['string', 'push'],
  ['number', 1],
  ['boolean', true],
  ['missing operation', {}],
  ['undefined operation', { operation: undefined }],
  ['null operation', { operation: null }],
  ['non-string operation', { operation: 1 }],
  ['empty operation', { operation: '' }],
  ['unknown operation', { operation: 'fetch' }],
  ['extra key', { operation: 'push', credential: 'fixture-secret' }],
  ['undefined extra key', { operation: 'push', extra: undefined }],
  ['non-string branch', { operation: 'pull', branch: 1 }],
  ['null branch', { operation: 'pull', branch: null }],
  ['empty branch', { operation: 'pull', branch: '' }],
  ['long branch', { operation: 'pull', branch: 'a'.repeat(256) }],
  ['branch option', { operation: 'pull', branch: '--force' }],
  ['qualified branch ref', { operation: 'pull', branch: 'refs/heads/main' }],
  ['branch traversal', { operation: 'pull', branch: 'feature/../main' }],
  ['branch whitespace', { operation: 'pull', branch: 'feature design' }],
  ['branch reflog', { operation: 'pull', branch: 'main@{1}' }],
  ['branch control', { operation: 'pull', branch: 'main\0' }],
  ['branch on push', { operation: 'push', branch: 'main' }],
  ['title on pull', { operation: 'pull', title: 'Design' }],
  ['body on push', { operation: 'push', body: '' }],
  ['branch on create PR', { operation: 'create-pr', branch: 'main' }],
  ['non-string title', { operation: 'create-pr', title: {} }],
  ['null title', { operation: 'create-pr', title: null }],
  ['empty title', { operation: 'create-pr', title: '' }],
  ['long title', { operation: 'create-pr', title: 'a'.repeat(257) }],
  ['blank title', { operation: 'create-pr', title: ' \t ' }],
  ['multiline title', { operation: 'create-pr', title: 'Design\nupdate' }],
  ['carriage return title', { operation: 'create-pr', title: 'Design\rupdate' }],
  ['title control', { operation: 'create-pr', title: 'Design\0update' }],
  ['non-string body', { operation: 'create-pr', body: [] }],
  ['null body', { operation: 'create-pr', body: null }],
  ['long body', { operation: 'create-pr', body: 'a'.repeat(65_537) }],
  ['body control', { operation: 'create-pr', body: 'Design\0update' }],
];

test('shared GitHub commands validate background fetch without offering it as an agent operation', () => {
  expect(validGithubProjectCommand({ kind: 'fetch' })).toBe(true);
  expect(validGithubProjectCommand({ kind: 'fetch', branch: 'feature/design' })).toBe(true);
  expect(validGithubProjectCommand({ kind: 'fetch', branch: '--force' })).toBe(false);
  expect(validGithubProjectCommand({ kind: 'fetch', title: 'Design' })).toBe(false);
  expect(validGithubProjectCommand({ kind: 'push', branch: undefined })).toBe(false);
  expect(validGithubProjectCommand(null)).toBe(false);
  expect(validGithubProjectCommand([])).toBe(false);
});

test.each(invalidRequests)('direct GitHub handler rejects %s without reporting', async (_name, input) => {
  const report = jest.fn(async () => ({ code: 'pushed' as const, message: 'Changes pushed to GitHub.' }));
  const definition = githubProjectTool(report);
  const result = await definition.handler(input as Parameters<typeof definition.handler>[0], {});
  expect(result).toEqual({
    content: [{ type: 'text', text: JSON.stringify({ code: 'invalid_request', message: t('github.project.invalid_request') }) }],
    isError: true,
  });
  expect(report).not.toHaveBeenCalled();
});

test.each(invalidRequests)('raw Codex GitHub runner rejects %s without reporting', async (_name, input) => {
  const held = process.env['STUDIO_FLAGS'];
  const report = jest.fn(async () => ({ code: 'pushed' as const, message: 'Changes pushed to GitHub.' }));
  try {
    process.env['STUDIO_FLAGS'] = 'github-import';
    const runner = appServerToolRunner({ ...inertToolSinks(), onGithubProject: report });
    expect(await runner('github_project', input)).toEqual({
      success: false,
      contentItems: [{ type: 'inputText', text: JSON.stringify({ code: 'invalid_request', message: t('github.project.invalid_request') }) }],
    });
    expect(report).not.toHaveBeenCalled();
  } finally {
    if (held === undefined) delete process.env['STUDIO_FLAGS'];
    else process.env['STUDIO_FLAGS'] = held;
  }
});

test('valid GitHub requests preserve optional undefined fields and inclusive bounds', async () => {
  const commands: GithubProjectCommand[] = [];
  const definition = githubProjectTool(async (command) => {
    commands.push(command);
    return { code: 'pushed', message: 'Changes pushed to GitHub.' };
  });
  await definition.handler({ operation: 'pull', branch: undefined, title: undefined, body: undefined }, {});
  await definition.handler({ operation: 'create-pr', branch: undefined, title: undefined, body: undefined }, {});
  await definition.handler({ operation: 'pull', branch: 'a'.repeat(255), title: undefined, body: undefined }, {});
  await definition.handler({ operation: 'create-pr', branch: undefined, title: 'a'.repeat(256), body: 'a'.repeat(65_536) }, {});
  await definition.handler({ operation: 'create-pr', branch: undefined, title: 'A', body: '' }, {});
  await definition.handler({ operation: 'create-pr', branch: undefined, title: 'Design update', body: 'First line\n\nSecond line\r\n' }, {});
  expect(commands).toEqual([
    { kind: 'pull' },
    { kind: 'create-pr' },
    { kind: 'pull', branch: 'a'.repeat(255) },
    { kind: 'create-pr', title: 'a'.repeat(256), body: 'a'.repeat(65_536) },
    { kind: 'create-pr', title: 'A', body: '' },
    { kind: 'create-pr', title: 'Design update', body: 'First line\n\nSecond line\r\n' },
  ]);
});
