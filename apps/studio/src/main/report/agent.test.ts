import { describe, expect, it } from 'bun:test';
import type { AgentReportFacts, ReportSubmitOutcome, StudioEvent } from '@studio/events';
import { personSpokeSince, sendAgentFeedback, type AgentFeedbackDeps } from './agent.js';

type Sent = { report: { lane: string; message: string }; facts: AgentReportFacts };

const PRIVATE = [
  '/Users/fixture-user',
  'C:\\Users\\fixture-user',
  '/Volumes/Work/acme-site',
  '/Volumes/Code/fixture-repo',
  '/srv/fixture-user',
  '\\\\wsl.localhost\\Ubuntu\\opt\\fixture-site',
  'D:\\Work\\fixture-site',
];

function rig(outcome: ReportSubmitOutcome = { kind: 'filed' }): { deps: AgentFeedbackDeps; sent: Sent[] } {
  const sent: Sent[] = [];
  return {
    sent,
    deps: {
      submit: async (report, facts) => {
        sent.push({ report, facts });
        return outcome;
      },
      privatePaths: () => PRIVATE,
      system: () => ({ os: 'macOS', osVersion: '26.2', arch: 'arm64' }),
    },
  };
}

const TOOLS = ['write_project_file', 'create_frame'];
const OUTSIDE = { kind: 'outside-agent', client: 'claude-code' } as const;

async function refused(message: string): Promise<{ ok: boolean; sent: number }> {
  const { deps, sent } = rig();
  const answer = await sendAgentFeedback({ message, lane: 'bug' }, OUTSIDE, TOOLS, deps);
  return { ok: answer.ok, sent: sent.length };
}

describe('send_feedback', () => {
  it('sends the message with the author and machine facts main fills in, never ones the agent passes', async () => {
    const { deps, sent } = rig();

    const answer = await sendAgentFeedback({ message: 'The save did not land.', lane: 'bug', about_tool: 'write_project_file', os: 'forged', kind: 'onlook-agent' }, OUTSIDE, TOOLS, deps);

    expect(answer.ok).toBe(true);
    expect(sent).toEqual([{ report: { lane: 'bug', message: 'The save did not land.' }, facts: { kind: 'outside-agent', client: 'claude-code', aboutTool: 'write_project_file', os: 'macOS', osVersion: '26.2', arch: 'arm64' } }]);
  });

  it("names the Onlook Agent's harness when it wrote the report", async () => {
    const { deps, sent } = rig();

    await sendAgentFeedback({ message: 'No way to group Frames.', lane: 'feature' }, { kind: 'onlook-agent', harness: 'codex' }, TOOLS, deps);

    expect(sent[0]?.facts).toEqual({ kind: 'onlook-agent', harness: 'codex', os: 'macOS', osVersion: '26.2', arch: 'arm64' });
  });

  it('refuses a tool name Onlook does not offer, and sends nothing', async () => {
    const { deps, sent } = rig();

    const answer = await sendAgentFeedback({ message: 'It broke.', lane: 'bug', about_tool: 'Bash' }, OUTSIDE, TOOLS, deps);

    expect(answer.ok).toBe(false);
    expect(sent).toEqual([]);
  });

  it("takes a tool name as the agent app lists it, with its server's prefix, and records the bare name", async () => {
    for (const named of ['mcp__onlook__create_frame', 'mcp__claude_ai_Onlook__create_frame']) {
      const { deps, sent } = rig();

      const answer = await sendAgentFeedback({ message: 'The Frame stayed blank.', lane: 'bug', about_tool: named }, OUTSIDE, TOOLS, deps);

      expect({ named, ok: answer.ok, aboutTool: sent[0]?.facts.aboutTool }).toEqual({ named, ok: true, aboutTool: 'create_frame' });
    }
  });

  it('refuses a prefixed name whose tool Onlook does not offer', async () => {
    const { deps, sent } = rig();

    expect((await sendAgentFeedback({ message: 'It broke.', lane: 'bug', about_tool: 'mcp__onlook__Bash' }, OUTSIDE, TOOLS, deps)).ok).toBe(false);
    expect(sent).toEqual([]);
  });

  it('refuses an empty message or an unknown lane before sending', async () => {
    const { deps, sent } = rig();

    expect((await sendAgentFeedback({ message: '  ', lane: 'bug' }, OUTSIDE, TOOLS, deps)).ok).toBe(false);
    expect((await sendAgentFeedback({ message: 'x', lane: 'praise' }, OUTSIDE, TOOLS, deps)).ok).toBe(false);
    expect(sent).toEqual([]);
  });

  it('says the report was not sent when Onlook refused it', async () => {
    const { deps } = rig({ kind: 'refused', reason: 'too-many' });

    const answer = await sendAgentFeedback({ message: 'It broke.', lane: 'bug' }, OUTSIDE, TOOLS, deps);

    expect(answer.ok).toBe(false);
  });
});

describe('a message naming a path on this computer is refused and nothing is sent', () => {
  const FORMS: [string, string][] = [
    ['the home folder', 'It failed in /Users/fixture-user/Code/acme.'],
    ['the home folder in other letter case', 'It failed in /USERS/fixture-user/code.'],
    ['a Project', 'It failed in /Volumes/Work/acme-site/app.tsx.'],
    ['the repository a Project came from', 'The import read /Volumes/Code/fixture-repo/package.json.'],
    ['a Windows path with backslashes', 'Broke in C:\\Users\\fixture-user\\site.'],
    ['a Windows path with forward slashes', 'Broke in c:/users/fixture-user/site.'],
    ['a Windows path with doubled backslashes', 'The tool said "C:\\\\Users\\\\fixture-user\\\\site" was missing.'],
    ['a Git Bash path', 'Broke in /c/Users/fixture-user/site.'],
    ['a WSL path to a Windows drive', 'Broke in /mnt/c/Users/fixture-user/site.'],
    ['a WSL home folder under /home', 'Broke in /home/fixture-user/site.'],
    ["the WSL user's home folder elsewhere", 'Broke in /srv/fixture-user/site.'],
    ['a WSL Project by its Linux path', 'Broke in /opt/fixture-site/app.tsx.'],
    ['a Project on another drive, as Git Bash writes it', 'Broke in /d/Work/fixture-site/app.tsx.'],
    ["another account's home folder on a Mac", 'Broke in /Users/fixture-guest/site.'],
    ["another account's home folder on Windows", 'Broke in C:\\Users\\fixture-guest\\site.'],
    ['a WSL path to any Windows drive', 'Broke in /mnt/d/projects/site.'],
    ['a \\\\wsl$ share path', 'Broke in \\\\wsl$\\Ubuntu\\home\\fixture-user\\site.'],
    ['a \\\\wsl.localhost share path', 'Broke in \\\\wsl.localhost\\Ubuntu\\srv\\fixture-user\\site.'],
    ['a percent-encoded path', 'Opened file:///%55sers%2Ffixture-user%2Fsite and it broke.'],
    ['a percent-encoded Windows path', 'Opened C%3A%5CUsers%5Cfixture-user and it broke.'],
    ['$HOME', 'It failed in $HOME/Code/acme.'],
    ['${HOME}', 'It failed in ${HOME}/Code/acme.'],
    ['%USERPROFILE%', 'It failed in %USERPROFILE%\\site.'],
    ['~/ at the start', '~/Code/acme failed.'],
    ['~/ after a space', 'It failed in ~/Code/acme.'],
    ['~/ after a colon', 'cwd:~/Code/acme failed.'],
    ['~/ after an equals sign', 'It set root=~/Code/acme and failed.'],
    ['~/ after a bracket', 'It listed [~/Code/acme] and failed.'],
    ['~/ after an angle bracket', 'It printed <~/Code/acme> and failed.'],
    ['~name/', 'It failed in ~fixture-user/site.'],
  ];

  for (const [form, message] of FORMS) {
    it(form, async () => {
      expect(await refused(message)).toEqual({ ok: false, sent: 0 });
    });
  }

  it('lets through a message with a page route, a URL or a tilde that is not a path', async () => {
    for (const message of [
      'create_frame showed a blank Frame for http://localhost:3000/users/42/profile.',
      'The page at /about did not load.',
      'It took ~3 seconds and the Frame stayed blank.',
    ]) {
      expect({ message, ...(await refused(message)) }).toEqual({ message, ok: true, sent: 1 });
    }
  });
});

describe('whether the person has written in this chat since it started', () => {
  const user = (ts: number, origin?: 'studio'): StudioEvent =>
    ({ type: 'message.user', eventId: `e${ts}`, seq: ts, ts, turnId: 't', text: 'hi', ...(origin === undefined ? {} : { origin }) }) as StudioEvent;
  const STARTED = 10_000;

  it('is yes once the person writes after the chat started', () => {
    expect(personSpokeSince([user(STARTED + 1)], STARTED)).toBe(true);
  });

  it('is no for an earlier chat restored into this one, or a prompt Onlook sent', () => {
    expect(personSpokeSince([user(STARTED - 1), user(STARTED + 1, 'studio')], STARTED)).toBe(false);
  });
});
