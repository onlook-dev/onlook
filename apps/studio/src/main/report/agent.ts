import { isRecord, isReportLane, REPORT_MESSAGE_MAX, type AgentReportFacts, type ReportLane, type ReportSubmitOutcome } from '@studio/events';
import { submitAgentReport } from './index.js';

export type AgentAuthor = Pick<AgentReportFacts, 'kind' | 'harness' | 'client' | 'app'>;

export interface AgentFeedbackDeps {
  submit: (report: { lane: ReportLane; message: string }, facts: AgentReportFacts) => Promise<ReportSubmitOutcome>;
  system: () => Pick<AgentReportFacts, 'os' | 'osVersion' | 'arch'>;
}

export type AgentFeedbackAnswer = { ok: true; text: string } | { ok: false; text: string; reason: 'invalid_input' | 'feedback_not_sent' };

const OS_NAMES: Partial<Record<NodeJS.Platform, string>> = { darwin: 'macOS', win32: 'Windows', linux: 'Linux' };

const liveFeedbackDeps: AgentFeedbackDeps = {
  submit: (report, facts) => submitAgentReport(report, facts),
  system: () => ({
    os: OS_NAMES[process.platform] ?? process.platform,
    osVersion: typeof process.getSystemVersion === 'function' ? process.getSystemVersion() : 'unknown',
    arch: process.arch,
  }),
};

function bareToolName(name: string): string {
  const prefixEnd = name.lastIndexOf('__');
  return name.startsWith('mcp__') && prefixEnd > 'mcp_'.length ? name.slice(prefixEnd + 2) : name;
}

const NOT_SENT = 'Not sent:';

const OUTCOME_TEXT: Record<ReportSubmitOutcome['kind'], string> = {
  filed: 'Sent to the Onlook team. Tell the person.',
  sent: 'Sent to the Onlook team. Tell the person.',
  queued: 'Saved. Onlook will send it once this computer is back online. Tell the person.',
  refused: '',
};

const REFUSED_TEXT: Partial<Record<Extract<ReportSubmitOutcome, { kind: 'refused' }>['reason'], string>> = {
  'too-many': `${NOT_SENT} Onlook has sent too much feedback in a short time. Don't send it again now.`,
  disabled: `${NOT_SENT} this build of Onlook can't send feedback.`,
  'delivery-unknown': "Onlook couldn't tell whether the feedback arrived. Don't send it again.",
};

export async function sendAgentFeedback(
  args: unknown,
  author: AgentAuthor,
  offeredTools: readonly string[],
  deps: AgentFeedbackDeps = liveFeedbackDeps,
): Promise<AgentFeedbackAnswer> {
  if (!isRecord(args)) return { ok: false, text: `${NOT_SENT} give a message and a lane.`, reason: 'invalid_input' };
  const { message, lane, about_tool: named } = args;
  if (typeof message !== 'string' || message.trim().length === 0) return { ok: false, text: `${NOT_SENT} the message is empty.`, reason: 'invalid_input' };
  if (message.trim().length > REPORT_MESSAGE_MAX) return { ok: false, text: `${NOT_SENT} keep the message under ${REPORT_MESSAGE_MAX} characters.`, reason: 'invalid_input' };
  if (!isReportLane(lane)) return { ok: false, text: `${NOT_SENT} lane must be bug or feature.`, reason: 'invalid_input' };
  const aboutTool = named === null || named === '' ? undefined : typeof named === 'string' ? bareToolName(named) : named;
  if (aboutTool !== undefined && (typeof aboutTool !== 'string' || !offeredTools.includes(aboutTool))) {
    return { ok: false, text: `${NOT_SENT} about_tool isn't the name of a tool Onlook offers you. Give the tool's name or leave it out when the problem isn't one tool.`, reason: 'invalid_input' };
  }
  const facts: AgentReportFacts = {
    kind: author.kind,
    ...(author.harness === undefined ? {} : { harness: author.harness }),
    ...(author.client === undefined ? {} : { client: author.client }),
    ...(author.app === undefined ? {} : { app: author.app }),
    ...(aboutTool === undefined ? {} : { aboutTool }),
    ...deps.system(),
  };
  const outcome = await deps.submit({ lane, message: message.trim() }, facts);
  if (outcome.kind !== 'refused') return { ok: true, text: OUTCOME_TEXT[outcome.kind] };
  return { ok: false, text: REFUSED_TEXT[outcome.reason] ?? `${NOT_SENT} Onlook couldn't send it. You can try once more.`, reason: 'feedback_not_sent' };
}
