import { afterAll, beforeEach, expect, it, mock } from 'bun:test';
import { mkdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { cleanupTempFixtures, makeDirWithFiles, makeStateRoot, makeWorkspaceRoot, restoreWorkspaceRoot } from '@studio/fixtures';
import * as realStarter from '../starter/index.js';
import * as realHost from '../tabs/host.js';
import { seatedTabs } from '../tabs/test-support.js';
import * as telemetry from '../telemetry/index.js';
import * as realInside from './inside.js';

let host: ReturnType<typeof seatedTabs>;
mock.module('../tabs/host.js', () => ({ ...realHost, tabHost: () => host }));
const served = new Set<string>();
const SERVED_PORT = 4799;
const isServed = (cwd: string): boolean => served.has(realpathSync.native(cwd));
const { servedAsPlainPage } = realInside;
mock.module('./inside.js', () => ({ ...realInside, servedAsPlainPage: (cwd: string) => isServed(cwd) || servedAsPlainPage(cwd) }));
mock.module('../starter/index.js', () => ({ ...realStarter, starterHost: () => ({ portFor: (cwd: string) => (isServed(cwd) ? SERVED_PORT : undefined) }) }));
const sent: { event: string; properties: Record<string, unknown> }[] = [];
mock.module('../telemetry/index.js', () => ({ ...telemetry, capture: (event: string, properties: Record<string, unknown>) => {
  sent.push({ event, properties });
  return true;
} }));
const sentAs = (event: string): Record<string, unknown>[] => sent.filter((item) => item.event === event).map((item) => item.properties);

const { registerTools } = await import('./tools.js');
const { applyAgentCreateText, openCanvasForProject } = await import('../canvas/index.js');
const { resetCanvasRegistryCache } = await import('../canvas/registry.js');
const { canonicalPath } = await import('../lib/canonical-path.js');
const { rememberProject, resetWorkspaceCache } = await import('../workspace/store.js');

const enteringStateRoot = process.env['STUDIO_STATE_ROOT'];

beforeEach(() => {
  sent.length = 0;
  served.clear();
  process.env['STUDIO_WORKSPACE_ROOT'] = makeWorkspaceRoot({ name: 'mcp-canvas-made' });
  process.env['STUDIO_STATE_ROOT'] = makeStateRoot({ name: 'mcp-canvas-made-state' });
  resetWorkspaceCache();
  resetCanvasRegistryCache();
  const seated = seatedTabs({ persistWindows: () => undefined, broadcastTabs: () => undefined });
  seated.activate = (id: string) => {
    seated.activeId = id;
    void openCanvasForProject(seated.tabById(id).workspacePath);
  };
  host = Object.assign(Object.create(realHost.TabHost.prototype), { pieces: seated.pieces });
});

afterAll(() => {
  restoreWorkspaceRoot();
  if (enteringStateRoot === undefined) delete process.env['STUDIO_STATE_ROOT'];
  else process.env['STUDIO_STATE_ROOT'] = enteringStateRoot;
  resetWorkspaceCache();
  resetCanvasRegistryCache();
  cleanupTempFixtures();
});

function project(): string {
  const at = join(makeDirWithFiles({ name: 'canvas-made' }), 'acme-rebrand');
  mkdirSync(at, { recursive: true });
  rememberProject({
    workspacePath: at, workspaceName: 'acme-rebrand', branchName: 'main', baseBranch: 'main', sourceRepoName: 'acme-rebrand',
    sourcePath: at, sourceRepoRoot: at, repoIdentity: 'github.com/a/acme-rebrand', copiedEnvFiles: [], placement: 'in-place', lastOpenedAt: '2026-01-01T00:00:00.000Z',
  });
  return canonicalPath(at);
}

async function call(name: string, args: Record<string, unknown>): Promise<string> {
  const server = new McpServer({ name: 'onlook', version: '0' });
  registerTools(server, 'other', { called: () => undefined, app: 'opencode' }, 'other', 'other.test', 'local');
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(clientSide);
  try {
    const result = (await client.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean };
    const text = result.content.map((part) => part.text).join('\n');
    if (result.isError === true) throw new Error(text);
    return text;
  } finally {
    await client.close();
    await server.close();
  }
}

const BY = { client_kind: 'other', client_app: 'opencode', via: 'local' };

it('what an agent app makes on the canvas through Onlook counts as made by that app, and nothing it named goes with it (ONL-3612)', async () => {
  const at = project();
  await call('open_folder', { folder: at });
  await call('create_frame', { project: at, url: 'http://localhost:3000', name: 'Acme home' });
  await call('create_section', { project: at, name: 'Acme flows', x: 0, y: 2_000, width: 800, height: 600 });
  await call('create_text', { project: at, text: 'Acme headline' });
  await call('create_page', { project: at, name: 'Acme later' });

  expect(sentAs('frame_created')).toEqual([expect.objectContaining({ method: 'click', source: 'outside_agent', ...BY })]);
  expect(sentAs('section_created')).toEqual([expect.objectContaining({ method: 'agent', count: 1, ...BY })]);
  expect(sentAs('text_node_created')).toEqual([expect.objectContaining({ method: 'agent', count: 1, ...BY })]);
  expect(sentAs('page_created')).toEqual([expect.objectContaining({ method: 'agent', ...BY })]);
  expect(JSON.stringify(sent).toLowerCase()).not.toContain('acme');
});

it('a label the Onlook Agent makes still counts as the Onlook Agent alone (ONL-3612)', async () => {
  const at = project();
  await openCanvasForProject(at);
  expect((await applyAgentCreateText(at, { text: 'Heading' })).ok).toBe(true);

  const [label] = sentAs('text_node_created');
  expect(label).toMatchObject({ method: 'agent', count: 1 });
  expect(Object.keys(label ?? {})).not.toContain('client_kind');
});

it("the Frame Onlook puts up itself to show a Project's page is not counted as one an agent made (ONL-3612)", async () => {
  const at = project();
  await call('open_folder', { folder: at });
  served.add(realpathSync.native(at));

  expect(await call('open_project', { project: at })).toContain(`put Frame`);
  expect(sentAs('frame_created')).toEqual([]);
});
