import type { AgentSnapshot, ClientCommand, ControlProject } from '@studio/events';
import { describe, expect, it } from 'bun:test';
import { handleControlRequest, type ControlDeps } from './handle.js';

const projects: ControlProject[] = [
  { displayName: 'Landing', workspace: 'site', path: '/work/site-landing', branch: 'main', busy: false },
  { displayName: 'Docs', workspace: 'site', path: '/work/site-docs', branch: 'docs', busy: true },
];

const opened: string[] = [];

function fakeDeps(sent: Array<{ path: string; command: ClientCommand }> = []): ControlDeps {
  return {
    projects: () => projects,
    open: async (path) => {
      opened.push(path);
    },
    snapshot: (path, sinceSeq) => (path === '/work/site-docs' ? ({ events: [], isStreaming: true, lastSeq: sinceSeq ?? 0 } as unknown as AgentSnapshot) : undefined),
    command: async (path, command) => {
      sent.push({ path, command });
      return { accepted: true };
    },
  };
}

const request = (value: unknown): string => JSON.stringify(value);

describe('handleControlRequest', () => {
  it('lists projects', async () => {
    expect(await handleControlRequest(fakeDeps(), request({ op: 'projects' }))).toEqual({ ok: true, result: projects });
  });

  it('answers a snapshot of the project named by its display name', async () => {
    const response = await handleControlRequest(fakeDeps(), request({ op: 'snapshot', project: 'Docs', sinceSeq: 7 }));
    expect(response).toEqual({ ok: true, result: { events: [], isStreaming: true, lastSeq: 7 } });
  });

  it('refuses a snapshot when the agent host has no answer', async () => {
    const response = await handleControlRequest(fakeDeps(), request({ op: 'snapshot', project: 'Landing' }));
    expect(response).toEqual({ ok: false, error: 'the agent host is not running' });
  });

  it('resolves a workspace name that holds one project', async () => {
    const only = projects.slice(0, 1);
    const deps = { ...fakeDeps(), projects: () => only };
    expect(await handleControlRequest(deps, request({ op: 'snapshot', project: 'site' }))).toEqual({ ok: false, error: 'the agent host is not running' });
  });

  it('refuses a project that matches more than one', async () => {
    const response = await handleControlRequest(fakeDeps(), request({ op: 'snapshot', project: 'site' }));
    expect(response.ok).toBe(false);
  });

  it('refuses an unknown project and an unknown op', async () => {
    expect((await handleControlRequest(fakeDeps(), request({ op: 'snapshot', project: 'nope' }))).ok).toBe(false);
    expect(await handleControlRequest(fakeDeps(), request({ op: 'shell', project: 'Docs' }))).toEqual({ ok: false, error: 'unknown op' });
  });

  it('forwards a prompt to the project path as the composer sends it', async () => {
    const sent: Array<{ path: string; command: ClientCommand }> = [];
    const response = await handleControlRequest(fakeDeps(sent), request({ op: 'command', project: 'Landing', command: { type: 'prompt', text: 'hi' } }));
    expect(response).toEqual({ ok: true, result: { accepted: true } });
    expect(sent).toEqual([{ path: '/work/site-landing', command: { type: 'prompt', text: 'hi', answersQuestion: true } }]);
  });

  it('starts the project session before each command that needs one, and not before the others', async () => {
    opened.length = 0;
    await handleControlRequest(fakeDeps(), request({ op: 'command', project: 'Landing', command: { type: 'prompt', text: 'hi' } }));
    await handleControlRequest(fakeDeps(), request({ op: 'command', project: 'Landing', command: { type: 'session.setModel', model: 'm' } }));
    await handleControlRequest(fakeDeps(), request({ op: 'command', project: 'Landing', command: { type: 'session.setEffort', effort: 'high' } }));
    await handleControlRequest(fakeDeps(), request({ op: 'command', project: 'Landing', command: { type: 'session.newChat' } }));
    await handleControlRequest(fakeDeps(), request({ op: 'command', project: 'Docs', command: { type: 'interrupt' } }));
    expect(opened).toEqual(['/work/site-landing', '/work/site-landing', '/work/site-landing', '/work/site-landing']);
  });

  it('rebuilds each command from named fields and drops anything else', async () => {
    const sent: Array<{ path: string; command: ClientCommand }> = [];
    await handleControlRequest(
      fakeDeps(sent),
      request({ op: 'command', project: 'Docs', command: { type: 'permission.respond', requestId: 'r1', optionId: 'allow_once', cwd: '/elsewhere' } }),
    );
    await handleControlRequest(fakeDeps(sent), request({ op: 'command', project: 'Docs', command: { type: 'session.setEffort', effort: null } }));
    expect(sent.map((entry) => entry.command)).toEqual([
      { type: 'permission.respond', requestId: 'r1', optionId: 'allow_once' },
      { type: 'session.setEffort', effort: null },
    ]);
  });

  it('refuses a command type outside the channel, and one with a missing field', async () => {
    const sent: Array<{ path: string; command: ClientCommand }> = [];
    const deps = fakeDeps(sent);
    expect((await handleControlRequest(deps, request({ op: 'command', project: 'Docs', command: { type: 'turn.resume', method: 'x' } }))).ok).toBe(false);
    expect((await handleControlRequest(deps, request({ op: 'command', project: 'Docs', command: { type: 'prompt' } }))).ok).toBe(false);
    expect(sent).toEqual([]);
  });

  it('answers a line that is not JSON with an error, not a throw', async () => {
    expect(await handleControlRequest(fakeDeps(), 'not json')).toEqual({ ok: false, error: 'request is not JSON' });
  });
});
