import { describe, expect, it } from 'bun:test';
import type { AgentReportFacts, ReportSubmitOutcome } from '@studio/events';
import { sendAgentFeedback, type AgentFeedbackDeps } from './agent.js';

type Sent = { report: { lane: string; message: string }; facts: AgentReportFacts };

function rig(outcome: ReportSubmitOutcome = { kind: 'filed' }): { deps: AgentFeedbackDeps; sent: Sent[] } {
  const sent: Sent[] = [];
  return {
    sent,
    deps: {
      submit: async (report, facts) => {
        sent.push({ report, facts });
        return outcome;
      },
      system: () => ({ os: 'macOS', osVersion: '26.2', arch: 'arm64' }),
    },
  };
}

const TOOLS = ['write_project_file', 'create_frame'];
const OUTSIDE = { kind: 'outside-agent', client: 'claude-code' } as const;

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

  it('sends with no tool named when about_tool comes as null or an empty string', async () => {
    for (const empty of [null, '']) {
      const { deps, sent } = rig();

      const answer = await sendAgentFeedback({ message: 'It broke.', lane: 'bug', about_tool: empty }, OUTSIDE, TOOLS, deps);

      expect(answer.ok).toBe(true);
      expect(sent[0]?.facts).not.toHaveProperty('aboutTool');
    }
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
