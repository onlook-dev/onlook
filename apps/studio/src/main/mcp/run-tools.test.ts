import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { ProjectSetupAction, ProjectSetupDefinition, ProjectSetupSnapshot } from '@studio/events';
import { cleanupTempFixtures, makeDirWithFiles } from '@studio/fixtures';
import { SERVER_STOPPED } from '../agent-host/project-setup-tools.js';
import { initializeProjectSetup, projectSetupService, resetProjectSetupForTesting } from '../project-setup/service.js';
import { createSetupState, emptyRecord, versionDefinition } from '../project-setup/state.js';
import { noteServerStart, noteServerStop } from '../server/user-stop.js';
import { text } from './blank-projects.js';
import { createRunTools, createServerReport, frameOnPort, offersRunTools, RUN_IN_PLACE, stillRunning, untrackedServerHint, withUntrackedServerHint, type RunToolPorts } from './run-tools.js';

const DEFINITION: ProjectSetupDefinition = {
  prepare: '',
  install: { script: 'npm ci', inputs: ['package-lock.json'], outputs: ['node_modules'] },
  servers: [{ id: 'web', cwd: '.', start: 'npm run dev', port: 48_611 }],
};
const CHANGED: ProjectSetupDefinition = { ...DEFINITION, install: { ...DEFINITION.install, script: 'npm ci --ignore-scripts' } };

function deferred<T>(): { promise: Promise<T>; settle(value: T): void } {
  let settle!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    settle = done;
  });
  return { promise, settle };
}

describe('the run tools an outside agent calls', () => {
  const held = deferred<NodeJS.ProcessEnv>();
  let state: ReturnType<typeof createSetupState>;
  let fresh: string;

  function verifiedProject(name: string): string {
    const project = makeDirWithFiles({ name });
    const version = versionDefinition(DEFINITION);
    state.write(project, { ...emptyRecord(), saved: version, verified: version });
    return project;
  }

  beforeAll(() => {
    resetProjectSetupForTesting();
    const root = makeDirWithFiles({ name: 'run-tools-state' });
    state = createSetupState(() => root);
    fresh = makeDirWithFiles({ name: 'run-tools-fresh' });
    initializeProjectSetup({ state, env: () => held.promise, report: async () => undefined });
  });

  afterAll(async () => {
    await projectSetupService().dispose();
    held.settle(process.env);
    resetProjectSetupForTesting();
    cleanupTempFixtures();
  });

  function rig(overrides: Partial<RunToolPorts> = {}) {
    const runs: ProjectSetupAction[] = [];
    const tools = createRunTools({
      service: () => ({
        read: (cwd) => projectSetupService().read(cwd),
        save: (cwd, definition, expected) => projectSetupService().save(cwd, definition, expected),
        run: (cwd, action) => {
          runs.push(action);
          return Promise.resolve({ ok: true, snapshot: projectSetupService().read(cwd) });
        },
      }),
      open: () => Promise.resolve({ ok: true, opened: false }),
      reportServer: (_cwd, report) => Promise.resolve(text(`noted ${String(report.port)}`)),
      budgetMs: 1_000,
      ...overrides,
    });
    const said = async (name: keyof typeof tools, cwd: string, args: Record<string, unknown> = {}) => {
      const result = await tools[name](cwd, args);
      return { text: result.content.map((part) => part.text).join('\n'), isError: result.isError === true };
    };
    return { said, runs };
  }

  const snapshot = (cwd: string): ProjectSetupSnapshot => projectSetupService().read(cwd);
  const reason = (reply: { text: string }): unknown => (JSON.parse(reply.text) as { reason?: unknown }).reason;

  it('saves a change to a setup that has already run, with no prompt in Onlook', async () => {
    const project = verifiedProject('run-tools-save');
    const { said } = rig();
    const reply = await said('save_project_setup', project, { definition: CHANGED, expectedRevision: snapshot(project).saved?.revision });
    expect(reply.isError).toBe(false);
    expect(snapshot(project).saved?.definition).toEqual(CHANGED);
  });

  it('starts, restarts and stops a setup that has already run, with no prompt in Onlook', async () => {
    const project = verifiedProject('run-tools-run');
    const { said, runs } = rig();
    for (const action of ['start', 'restart', 'stop']) expect((await said('run_project_setup', project, { action })).isError).toBe(false);
    expect(runs).toEqual([{ action: 'start' }, { action: 'restart' }, { action: 'stop' }]);
  });

  it('hands restart ids to the runner as Project Chat does, so it maps one the saved setup renamed', async () => {
    const project = verifiedProject('run-tools-ids');
    const { said, runs } = rig();
    await said('run_project_setup', project, { action: 'restart', serverIds: ['old-web'] });
    expect(runs).toEqual([{ action: 'restart', serverIds: ['old-web'] }]);
  });

  it("refuses a start or restart the person's Stop forbids, runs nothing, and refuses a report of a server they stopped", async () => {
    const project = verifiedProject('run-tools-stopped');
    noteServerStop(project);
    try {
      const { said, runs } = rig();
      for (const action of ['start', 'restart']) {
        const refused = await said('run_project_setup', project, { action });
        expect(refused.isError).toBe(true);
        expect(reason(refused)).toBe(SERVER_STOPPED);
      }
      expect(await said('server_running', project, { port: 5173 })).toEqual({ text: SERVER_STOPPED, isError: true });
      expect(runs).toEqual([]);
    } finally {
      noteServerStart(project);
    }
  });

  it('stops a server the person stopped too, since a stop never fights their Stop', async () => {
    const project = verifiedProject('run-tools-stop-stopped');
    noteServerStop(project);
    try {
      const { said, runs } = rig();
      expect((await said('run_project_setup', project, { action: 'stop' })).isError).toBe(false);
      expect(runs).toEqual([{ action: 'stop' }]);
    } finally {
      noteServerStart(project);
    }
  });

  it('reports a server the person has not stopped', async () => {
    const { said } = rig();
    expect((await said('server_running', fresh, { port: 5173 })).text).toBe('noted 5173');
  });

  it('tells an agent whose run outlasts the reply how to follow it, and never to wait on a restart by restarting again', async () => {
    const project = makeDirWithFiles({ name: 'run-tools-restart' });
    projectSetupService().save(project, DEFINITION, null);
    const { said } = rig({ service: undefined, budgetMs: 60 });
    const reply = await said('run_project_setup', project, { action: 'restart' });
    expect(reply.text).toBe(stillRunning('restart'));
    expect(stillRunning('restart')).not.toContain('again with');
    expect(stillRunning('start')).toContain('again with action start and the same serverIds');
    expect(JSON.parse((await said('get_project_setup', project)).text).state).toBe('preparing');
  });

  it('answers within its time, opening the tab included', async () => {
    let clock = 0;
    const project = verifiedProject('run-tools-slow-open');
    const never = new Promise<never>(() => undefined);
    const { said } = rig({
      now: () => clock,
      budgetMs: 40_000,
      service: () => ({ ...projectSetupService(), run: () => never }),
      open: () => {
        clock += 40_000;
        return Promise.resolve({ ok: true, opened: true });
      },
    });
    const reply = await said('run_project_setup', project, { action: 'start' });
    expect(reply.text).toBe(`(Onlook opened this Project's tab first.)\n${stillRunning('start')}`);
  });
});

describe("the report of an agent's own server", () => {
  const reporting = (overrides: Partial<Parameters<typeof createServerReport>[0]> = {}) =>
    createServerReport({
      project: () => ({ repoIdentity: 'repo' }),
      report: (cwd) => ({ seated: Promise.resolve(), starterPortAtReport: undefined, folder: cwd }),
      frames: () => Promise.resolve([{ id: 'f1', homeUrl: 'http://localhost:5173/' }]),
      ...overrides,
    });

  it('is an error for a path Onlook holds no Project at', async () => {
    const reply = await reporting({ project: () => undefined })('/nowhere', { port: 5173, cwd: undefined }, 1_000);
    expect(reply.isError).toBe(true);
  });

  it('names the Frame that shows the port', async () => {
    const reply = await reporting()('/p', { port: 5173, cwd: undefined }, 1_000);
    expect(reply.content[0]?.text).toContain('Frame f1 shows http://localhost:5173');
  });

  it('answers within its time when the Frames do not, without claiming none shows the port', async () => {
    const reply = await reporting({ frames: () => new Promise(() => undefined) })('/p', { port: 5173, cwd: undefined }, 30);
    expect(reply.isError).toBeUndefined();
    expect(reply.content[0]?.text).not.toContain('No Frame shows');
  });
});

describe('the run tools', () => {
  it('are offered only on this Mac, and not to a Claude Desktop chat', () => {
    expect(offersRunTools('claude-code', 'local')).toBe(true);
    expect(offersRunTools('claude-desktop-folder', 'local')).toBe(true);
    expect(offersRunTools('claude-desktop', 'local')).toBe(false);
    expect(offersRunTools('claude-code', 'cloud')).toBe(false);
    expect(offersRunTools('claude-code', undefined)).toBe(false);
  });

  it('reach a folder shown in place only to report a server, never to save or run a setup', () => {
    expect([...RUN_IN_PLACE]).toEqual(['server_running']);
  });

  it('send an agent that put a Frame on a server Onlook does not track to report it, by its port (ONL-3535)', () => {
    const hint = untrackedServerHint('http://localhost:5173/about', new Set([4700]));
    expect(hint).toContain('server_running');
    expect(hint).toContain('5173');
    expect(untrackedServerHint('localhost:5173', new Set())).toContain('5173');
    expect(untrackedServerHint('5173', new Set())).toContain('5173');
  });

  it('add the hint only to a create_frame or set_frame_url that worked, for an agent with the run tools, outside a Project Onlook serves (ONL-3535)', () => {
    const ok = { content: [{ type: 'text', text: 'Onlook added a frame.' }] };
    const facts = { runTools: true, starterServed: false, tracked: new Set<number>() };
    const url = 'http://localhost:5173/';
    const hinted = (tool: string, result: { isError?: boolean; content: unknown[] }, given = facts): boolean => withUntrackedServerHint(tool, result, url, given).content.length > result.content.length;
    expect(hinted('create_frame', ok)).toBe(true);
    expect(hinted('set_frame_url', ok)).toBe(true);
    expect(hinted('move_frame', ok)).toBe(false);
    expect(hinted('create_frame', { ...ok, isError: true })).toBe(false);
    expect(hinted('create_frame', ok, { ...facts, runTools: false })).toBe(false);
    expect(hinted('create_frame', ok, { ...facts, starterServed: true })).toBe(false);
  });

  it('say nothing about a Frame on a server Onlook tracks, or on a page off this Mac (ONL-3535)', () => {
    expect(untrackedServerHint('http://127.0.0.1:4700/', new Set([4700]))).toBeUndefined();
    expect(untrackedServerHint('https://example.com/', new Set())).toBeUndefined();
    expect(untrackedServerHint(undefined, new Set())).toBeUndefined();
  });

  it('find the Frame showing a port on this Mac, by where it is now or where it started', () => {
    const frames = [
      { id: 'a', homeUrl: 'http://localhost:3000/' },
      { id: 'b', homeUrl: 'http://example.com:5173/', url: 'http://127.0.0.1:5173/about' },
    ];
    expect(frameOnPort(frames, 3000)?.id).toBe('a');
    expect(frameOnPort(frames, 5173)?.id).toBe('b');
    expect(frameOnPort(frames, 8080)).toBeUndefined();
  });
});
