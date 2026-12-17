import { describe, expect, it } from 'bun:test';
import type { ClientKind } from './clients.js';
import { SERVER_STOPPED } from '../agent-host/project-setup-tools.js';
import { blankProjects, type BlankFrame, type BlankProjectDeps } from './blank-projects.js';
import type { FileToolsRefusal } from './inside.js';

const cwd = '/projects/blank/page';

function fakeApp(overrides: Partial<BlankProjectDeps> = {}) {
  let port: number | undefined;
  let held = false;
  const frames: BlankFrame[] = [];
  const calls = { starts: 0, frames: 0, creates: [] as Record<string, string>[], asked: [] as (number | undefined)[], order: [] as string[] };
  const deps: BlankProjectDeps = {
    project: () => ({ repoIdentity: 'onlook-blank/abc123', name: 'Page' }),
    starter: () => ({ portFor: () => port, isPresent: () => true }),
    startServer: async (_cwd, preferred) => {
      if (held) return 'stopped';
      calls.starts += 1;
      calls.asked.push(preferred);
      await Promise.resolve();
      port = preferred ?? 4100 + calls.starts;
      return 'started';
    },
    previousPort: () => undefined,
    stopped: () => held,
    whyNoFileTools: () => 'not-plain',
    frames: async () => {
      await Promise.resolve();
      return frames.map((frame) => ({ ...frame, health: 'live' }));
    },
    addFrame: async (_cwd, frame) => {
      calls.frames += 1;
      calls.order.push('frame');
      await Promise.resolve();
      const id = `frame-${String(calls.frames)}`;
      frames.push({ id, homeUrl: frame.url });
      return { ok: true, id };
    },
    ensureOpen: async () => ({ ok: true, opened: false }),
    fileToolsReach: () => true,
    servedAsPlainPage: () => true,
    setup: () => 'ready',
    atProjectLimit: () => false,
    tabCapText: () => '',
    create: async (_request, files) => {
      calls.creates.push(files);
      return { ok: true, workspace: { workspacePath: cwd } } as never;
    },
    reachFor: () => '',
    servesPlainFolder: () => false,
    hidePanels: (path) => {
      calls.order.push(`hide ${path}`);
      return Promise.resolve(true);
    },
    firstPaintLimitMs: 0,
    sessionLimitMs: 0,
    turnLimitMs: 20,
    ...overrides,
  };
  return { tools: blankProjects(deps), calls, frames, stop: () => { port = undefined; }, personStops: () => { port = undefined; held = true; } };
}

const saved = { ok: true as const, text: 'Wrote index.html.' };

describe("an agent's saves in a blank Project", () => {
  it('start one server and add one Frame however many saves arrive at once', async () => {
    const { tools, calls } = fakeApp();
    await Promise.all([tools.afterSave(cwd, saved), tools.afterSave(cwd, saved), tools.afterSave(cwd, saved)]);
    expect(calls).toMatchObject({ starts: 1, frames: 1 });
  });

  it('start the server again after it stopped, and keep the Frame that shows it', async () => {
    const { tools, calls, stop } = fakeApp();
    await tools.afterSave(cwd, saved);
    stop();
    await tools.afterSave(cwd, saved);
    expect(calls).toMatchObject({ starts: 2, frames: 2 });
  });

  it('start nothing after the person pressed Stop, and say they did (ONL-3682)', async () => {
    const { tools, calls, personStops } = fakeApp();
    await tools.afterSave(cwd, saved);
    personStops();
    const reply = await tools.afterSave(cwd, saved);
    expect(calls).toMatchObject({ starts: 1, frames: 1 });
    expect(reply.content[0]?.text).toContain(SERVER_STOPPED);
    expect(await tools.onOpen(cwd)).toContain(SERVER_STOPPED);
  });

  it('start nothing in a Project Onlook no longer serves as a plain page, such as one whose starter it retired', async () => {
    const { tools, calls } = fakeApp({ servedAsPlainPage: () => false });
    await tools.afterSave(cwd, saved);
    expect(calls).toMatchObject({ starts: 0, frames: 0 });
  });

  it('wait a bounded time for a step that hangs before showing the next save', async () => {
    let opens = 0;
    const { tools } = fakeApp({ ensureOpen: () => (opens++ === 0 ? new Promise<never>(() => undefined) : Promise.resolve({ ok: true, opened: false })) });
    void tools.afterSave(cwd, saved);
    const later = await Promise.race([tools.afterSave(cwd, saved).then(() => 'shown'), new Promise((done) => setTimeout(() => done('blocked'), 1_000))]);
    expect(later).toBe('shown');
  });

  it("open no tab, start no server and add no Frame for a save in a Project Onlook doesn't serve, such as a copy of the person's work", async () => {
    let opens = 0;
    const { tools, calls } = fakeApp({ servedAsPlainPage: () => false, ensureOpen: () => { opens += 1; return Promise.resolve({ ok: true, opened: true }); } });
    expect(await tools.afterSave(cwd, saved)).toEqual({ content: [{ type: 'text', text: 'Wrote index.html.' }] });
    expect({ ...calls, opens }).toMatchObject({ starts: 0, frames: 0, opens: 0 });
  });

  it('show nothing for a save that was refused', async () => {
    const { tools, calls } = fakeApp();
    expect(await tools.afterSave(cwd, { ok: false, text: 'refused', errorReason: 'not_found' })).toMatchObject({ isError: true });
    expect(calls).toMatchObject({ starts: 0, frames: 0 });
  });
});

describe('opening a Project', () => {
  it('starts the server of a blank Project and shows its page once, even when opened twice at once', async () => {
    const { tools, calls } = fakeApp();
    await Promise.all([tools.onOpen(cwd), tools.onOpen(cwd)]);
    expect(calls).toMatchObject({ starts: 1, frames: 1 });
  });

  it("starts nothing in a Project Onlook does not serve as a plain page: a copy of the person's work, or a blank one whose starter it retired", async () => {
    const { tools, calls } = fakeApp({ servedAsPlainPage: () => false });
    await tools.onOpen(cwd);
    expect(calls).toMatchObject({ starts: 0, frames: 0 });
  });
});

describe('opening a folder shown in place that Onlook serves', () => {
  const inPlace = { servedAsPlainPage: () => false, servesPlainFolder: () => true, previousPort: () => 4100 };

  it('puts its page up when the canvas holds only a text note', async () => {
    const { tools, calls, frames } = fakeApp(inPlace);
    frames.push({ id: 'note-1' });
    const reply = await tools.onOpen(cwd);
    expect(calls).toMatchObject({ starts: 1, frames: 1 });
    expect(reply).toContain('frame-1');
    expect(reply).not.toContain('run its dev server');
  });

  it('tries again for a folder asked for as a plain site whose server never started (ONL-3671)', async () => {
    let port: number | undefined;
    let starts = 0;
    const { tools } = fakeApp({
      ...inPlace,
      previousPort: () => undefined,
      starter: () => ({ portFor: () => port }),
      startServer: () => { starts += 1; if (starts > 1) port = 4100; return Promise.resolve('started' as const); },
    });
    expect(await tools.servePlainFolder(cwd)).toBeUndefined();
    expect(await tools.onOpen(cwd)).toContain('http://localhost:4100');
  });

  it('starts no server for a folder it has never served, such as a repository whose app is further in (ONL-3671)', async () => {
    const { tools, calls } = fakeApp({ ...inPlace, previousPort: () => undefined });
    expect(await tools.onOpen(cwd)).toContain('run its dev server');
    expect(calls).toMatchObject({ starts: 0, frames: 0 });
  });

  it('starts its server again when it stopped beside the Frame that showed it', async () => {
    const { tools, calls, stop } = fakeApp(inPlace);
    await tools.onOpen(cwd);
    stop();
    await tools.onOpen(cwd);
    expect(calls.starts).toBe(2);
  });

  it('starts nothing in a folder whose server the person stopped, and says so instead of asking for another server (ONL-3682)', async () => {
    const { tools, calls, personStops } = fakeApp(inPlace);
    await tools.onOpen(cwd);
    personStops();
    const reply = await tools.onOpen(cwd);
    expect(calls.starts).toBe(1);
    expect(reply).toContain(SERVER_STOPPED);
    expect(reply).not.toContain('Run one yourself');
    expect(await tools.servePlainFolder(cwd)).toBe('stopped');
  });

  it("answers open_project in a Project Onlook doesn't serve with the person's Stop, not a request to run its server (ONL-3682)", async () => {
    const { tools, calls, personStops } = fakeApp({ servedAsPlainPage: () => false });
    personStops();
    expect(await tools.onOpen(cwd)).toBe(SERVER_STOPPED);
    expect(calls.starts).toBe(0);
  });

  it('starts its server again on the port it had before, so the Frame that showed it shows it again', async () => {
    const { tools, calls, frames } = fakeApp({ ...inPlace, previousPort: () => 4321 });
    frames.push({ id: 'frame-old', homeUrl: 'http://localhost:4321/' });
    const reply = await tools.onOpen(cwd);
    expect(calls).toMatchObject({ starts: 1, frames: 0, asked: [4321] });
    expect(reply).toContain('frame-old');
  });

  it('counts a Frame on any loopback name for the port as showing the page', async () => {
    for (const host of ['127.0.0.1', '[::1]', '0.0.0.0']) {
      const { tools, calls, frames } = fakeApp({ ...inPlace, previousPort: () => 4321 });
      frames.push({ id: 'frame-old', homeUrl: `http://${host}:4321/` });
      await tools.onOpen(cwd);
      expect({ host, frames: calls.frames }).toEqual({ host, frames: 0 });
    }
  });

  it('adds one Frame when open_folder and open_project serve it at once', async () => {
    const { tools, calls } = fakeApp(inPlace);
    await Promise.all([tools.servePlainFolder(cwd), tools.onOpen(cwd), tools.servePlainFolder(cwd)]);
    expect(calls).toMatchObject({ starts: 1, frames: 1 });
  });
});

describe("which Projects the file tools refuse", () => {
  it('run no file step in a Project the check refuses, and answer in words', async () => {
    let ran = 0;
    const refused = await fakeApp({ fileToolsReach: () => false }).tools.withFiles(cwd, 'claude-code', () => {
      ran += 1;
      return Promise.resolve({ content: [{ type: 'text' as const, text: 'Wrote index.html.' }] });
    }, 'local');
    expect(refused).toMatchObject({ isError: true, content: [{ text: expect.stringContaining('plain page') }] });
    expect(ran).toBe(0);
  });

  it('name the one reason a write is refused, and send the agent to its own tools', async () => {
    const said = async (why: FileToolsRefusal): Promise<string> => {
      const refused = await fakeApp({ fileToolsReach: () => false, whyNoFileTools: () => why }).tools.withFiles(cwd, 'claude-code', () => Promise.reject(new Error('ran')), 'local');
      return refused.content[0]?.text ?? '';
    };
    const inPlace = await said('in-place');
    expect(inPlace).toContain('shown in place');
    expect(inPlace).toContain('your own tools');
    expect(inPlace).not.toContain('package.json');
    expect(await said('copy')).toContain("copy of the person's own work");
    expect(await said('unknown')).toContain('Onlook has no Project there');
    expect(await said('unknown')).not.toContain('copy');
    expect(await said('package-json')).toContain('package.json');
    expect(await said('setup')).toContain('saved setup');
  });

  it("send Claude Desktop in a chat to the person instead, since its own tools can't reach this Mac (ONL-3464)", async () => {
    const said = async (kind: ClientKind): Promise<string> => {
      const refused = await fakeApp({ fileToolsReach: () => false, whyNoFileTools: () => 'in-place' }).tools.withFiles(cwd, kind, () => Promise.reject(new Error('ran')), 'local');
      return refused.content[0]?.text ?? '';
    };
    const chat = await said('claude-desktop');
    expect(chat).toContain('ask the person');
    expect(chat).not.toContain('with your own tools');
    expect(await said('claude-desktop-folder')).toContain('with your own tools');
  });

  it('tell an agent relayed through Onlook Cloud nothing about what its own tools reach (ONL-3607)', async () => {
    const refused = await fakeApp({ fileToolsReach: () => false, whyNoFileTools: () => 'in-place' }).tools.withFiles(cwd, 'claude-desktop', () => Promise.reject(new Error('ran')), 'cloud');
    const said = refused.content[0]?.text ?? '';
    expect(said).toContain('If your own tools reach');
    expect(said).not.toContain("can't reach this Mac");
  });

  it('refuse a write once the Project stops being a plain page mid-session, and start nothing for it', async () => {
    let plain = true;
    const { tools, calls } = fakeApp({ fileToolsReach: () => plain, servedAsPlainPage: () => plain });
    const write = () => tools.withFiles(cwd, 'claude-code', () => tools.afterSave(cwd, saved), 'local');
    expect(await write()).not.toMatchObject({ isError: true });
    plain = false;
    expect(await write()).toMatchObject({ isError: true });
    expect(calls).toMatchObject({ starts: 1, frames: 1 });
  });

});

describe('create_project', () => {
  const page = { 'index.html': '<h1>hi</h1>' };

  for (const [why, overrides] of [
    ['Onlook is not set up yet', { setup: () => 'not-set-up' as const }],
    ['Onlook has no window', { atProjectLimit: () => undefined }],
  ] as const) {
    it(`makes nothing when ${why}`, async () => {
      const { tools, calls } = fakeApp(overrides);
      expect(await tools.createProject('Page', page, 'claude-code')).toMatchObject({ isError: true });
      expect(calls.creates).toHaveLength(0);
    });
  }

  it('at the tab limit makes nothing, and the agent hears no error while telemetry counts the limit (ONL-3689)', async () => {
    const { tools, calls } = fakeApp({ atProjectLimit: () => true, tabCapText: () => 'ask the person to close a tab' });
    const reply = await tools.createProject('Page', page, 'claude-code');
    expect(reply).toStrictEqual({ content: [{ type: 'text', text: expect.stringContaining('ask the person to close a tab') }], errorReason: 'tab_limit' });
    expect(calls.creates).toHaveLength(0);
  });

  it('waits for the account to be read at launch instead of telling someone already set up that they are not (ONL-3671)', async () => {
    let isRead = false;
    const { tools, calls } = fakeApp({ setup: () => (isRead ? 'ready' : 'session-pending'), sessionLimitMs: 5_000 });
    setTimeout(() => { isRead = true; }, 20);

    expect(await tools.createProject('Page', page, 'claude-code')).not.toMatchObject({ isError: true });
    expect(calls.creates).toHaveLength(1);
  });

  it.each(['session-pending', 'signed-out'] as const)('tells someone who is set up but %s to sign in, not to finish setting up (ONL-3671)', async (state) => {
    const { tools, calls } = fakeApp({ setup: () => state });

    const words = (await tools.createProject('Page', page, 'claude-code')).content[0]!.text;

    expect(words).toContain('sign in');
    expect(words).not.toContain('not set up');
    expect(calls.creates).toHaveLength(0);
  });

  it('makes nothing from a first page it refuses, or from a name with no letters or digits', async () => {
    const { tools, calls } = fakeApp();
    for (const refused of ['Server.mjs', 'CLAUDE.md', 'agents.md', 'package.json']) {
      expect(await tools.createProject('Page', { ...page, [refused]: 'x' }, 'claude-code')).toMatchObject({ isError: true });
    }
    expect(await tools.createProject('!!!', page, 'claude-code')).toMatchObject({ isError: true });
    expect(calls.creates).toHaveLength(0);
  });

  it('makes a Project named in any script, and gives it that name (ONL-3671)', async () => {
    const names: string[] = [];
    const { tools } = fakeApp({ create: async (request) => { names.push(request.displayName); return { ok: true, workspace: { workspacePath: cwd } } as never; } });
    for (const asked of ['日本語サイト', '我的网站', 'Мой сайт']) {
      expect(await tools.createProject(asked, page, 'claude-code')).not.toMatchObject({ isError: true });
    }
    expect(names).toEqual(['日本語サイト', '我的网站', 'Мой сайт']);
  });

  it('says no Frame shows the page when Onlook does not serve the new folder as a plain page', async () => {
    const reply = await fakeApp({ servedAsPlainPage: () => false }).tools.createProject('Page', page, 'claude-code');
    const words = reply.content[0]!.text;
    expect(words).not.toContain('The Frame opens');
    expect(words).toContain('No Frame shows');
  });

  it("names the Project by the title before a spaced em or en dash, and keeps a colon or a hyphen (ONL-3463)", async () => {
    const names: string[] = [];
    const { tools } = fakeApp({ create: async (request) => { names.push(request.displayName); return { ok: true, workspace: { workspacePath: cwd } } as never; } });
    for (const asked of ['Daylight — a sunrise page', 'Acme Store – pricing', 'Café — menu', 'Re: Pricing', 'Q3: Launch Plan', 'Daylight - a sunrise page', 'Mid-Century Modern', 'Hello —World']) {
      await tools.createProject(asked, page, 'claude-code');
    }
    expect(names).toEqual(['Daylight', 'Acme Store', 'Café', 'Re: Pricing', 'Q3: Launch Plan', 'Daylight - a', 'Mid-Century Modern', 'Hello —World']);
  });

  it('closes the side panels before the first Frame goes up when asked, and says so (ONL-3492)', async () => {
    const { tools, calls } = fakeApp();
    const reply = await tools.createProject('Page', page, 'claude-code', { hidePanels: true });
    expect(calls.order).toEqual([`hide ${cwd}`, 'frame']);
    expect(reply.content[0]!.text).toContain('side panels');
  });

  it('leaves the side panels as they are when not asked (ONL-3492)', async () => {
    const { tools, calls } = fakeApp();
    const reply = await tools.createProject('Page', page, 'claude-code');
    expect(calls.order).toEqual(['frame']);
    expect(reply.content[0]!.text).not.toContain('side panels');
  });

  it('writes the files under the names it checked, and shows the page', async () => {
    const { tools, calls } = fakeApp();
    expect(await tools.createProject('Page', { './index.html': '<h1>hi</h1>', 'css//site.css': 'body{}' }, 'claude-code')).not.toMatchObject({ isError: true });
    expect(calls.creates).toEqual([{ 'index.html': '<h1>hi</h1>', 'css/site.css': 'body{}' }]);
    expect(calls).toMatchObject({ starts: 1, frames: 1 });
  });
});
