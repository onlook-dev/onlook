import { describe, expect, it } from 'bun:test';
import { blankProjects, type BlankFrame, type BlankProjectDeps } from './blank-projects.js';

const cwd = '/projects/blank/page';

function fakeApp(overrides: Partial<BlankProjectDeps> = {}) {
  let port: number | undefined;
  const frames: BlankFrame[] = [];
  const calls = { starts: 0, frames: 0, creates: [] as Record<string, string>[] };
  const deps: BlankProjectDeps = {
    project: () => ({ repoIdentity: 'onlook-blank/abc123', name: 'Page' }),
    starter: () => ({ portFor: () => port, isPresent: () => true }),
    startServer: async () => {
      calls.starts += 1;
      await Promise.resolve();
      port = 4100 + calls.starts;
    },
    frames: async () => {
      await Promise.resolve();
      return frames.map((frame) => ({ ...frame, health: 'live' }));
    },
    addFrame: async (_cwd, frame) => {
      calls.frames += 1;
      await Promise.resolve();
      const id = `frame-${String(calls.frames)}`;
      frames.push({ id, homeUrl: frame.url });
      return { ok: true, id };
    },
    ensureOpen: async () => ({ ok: true, opened: false }),
    fileToolsReach: () => true,
    reachedProduct: () => true,
    atProjectLimit: () => false,
    tabCapText: () => '',
    create: async (_request, files) => {
      calls.creates.push(files);
      return { ok: true, workspace: { workspacePath: cwd } } as never;
    },
    reachFor: () => '',
    firstPaintLimitMs: 0,
    turnLimitMs: 20,
    ...overrides,
  };
  return { tools: blankProjects(deps), calls, stop: () => { port = undefined; } };
}

const saved = { ok: true, text: 'Wrote index.html.' };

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

  it('start nothing in a Project Onlook no longer serves as a plain page, such as one whose starter it retired', async () => {
    const { tools, calls } = fakeApp({ fileToolsReach: () => false });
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

  it('show nothing for a save that was refused', async () => {
    const { tools, calls } = fakeApp();
    expect(await tools.afterSave(cwd, { ok: false, text: 'refused' })).toMatchObject({ isError: true });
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
    const { tools, calls } = fakeApp({ fileToolsReach: () => false });
    await tools.onOpen(cwd);
    expect(calls).toMatchObject({ starts: 0, frames: 0 });
  });
});

describe("which Projects the file tools refuse", () => {
  it('run no file step in a Project the check refuses, and answer in words', async () => {
    let ran = 0;
    const refused = await fakeApp({ fileToolsReach: () => false }).tools.withFiles(cwd, () => {
      ran += 1;
      return Promise.resolve({ content: [{ type: 'text' as const, text: 'Wrote index.html.' }] });
    });
    expect(refused).toMatchObject({ isError: true, content: [{ text: expect.stringContaining('plain page') }] });
    expect(ran).toBe(0);
  });

  it('refuse a write once the Project stops being a plain page mid-session, and start nothing for it', async () => {
    let plain = true;
    const { tools, calls } = fakeApp({ fileToolsReach: () => plain });
    const write = () => tools.withFiles(cwd, () => tools.afterSave(cwd, saved));
    expect(await write()).not.toMatchObject({ isError: true });
    plain = false;
    expect(await write()).toMatchObject({ isError: true });
    expect(calls).toMatchObject({ starts: 1, frames: 1 });
  });

});

describe('create_project', () => {
  const page = { 'index.html': '<h1>hi</h1>' };

  for (const [why, overrides] of [
    ['Onlook is not set up yet', { reachedProduct: () => false }],
    ['every Project tab is taken', { atProjectLimit: () => true }],
    ['Onlook has no window', { atProjectLimit: () => undefined }],
  ] as const) {
    it(`makes nothing when ${why}`, async () => {
      const { tools, calls } = fakeApp(overrides);
      expect(await tools.createProject('Page', page, 'claude-code')).toMatchObject({ isError: true });
      expect(calls.creates).toHaveLength(0);
    });
  }

  it('makes nothing from a first page it refuses, or from a name with no letters or digits', async () => {
    const { tools, calls } = fakeApp();
    for (const refused of ['Server.mjs', 'CLAUDE.md', 'agents.md', 'package.json']) {
      expect(await tools.createProject('Page', { ...page, [refused]: 'x' }, 'claude-code')).toMatchObject({ isError: true });
    }
    expect(await tools.createProject('!!!', page, 'claude-code')).toMatchObject({ isError: true });
    expect(calls.creates).toHaveLength(0);
  });

  it('says no Frame shows the page when Onlook does not serve the new folder as a plain page', async () => {
    const reply = await fakeApp({ fileToolsReach: () => false }).tools.createProject('Page', page, 'claude-code');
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

  it('writes the files under the names it checked, and shows the page', async () => {
    const { tools, calls } = fakeApp();
    expect(await tools.createProject('Page', { './index.html': '<h1>hi</h1>', 'css//site.css': 'body{}' }, 'claude-code')).not.toMatchObject({ isError: true });
    expect(calls.creates).toEqual([{ 'index.html': '<h1>hi</h1>', 'css/site.css': 'body{}' }]);
    expect(calls).toMatchObject({ starts: 1, frames: 1 });
  });
});
