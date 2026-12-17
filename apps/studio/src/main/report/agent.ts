import { homedir } from 'node:os';
import { isRecord, isReportLane, isUserSpoken, REPORT_MESSAGE_MAX, type AgentReportFacts, type ReportLane, type ReportSubmitOutcome, type StudioEvent } from '@studio/events';
import { wslHomes } from '../env/wsl.js';
import { everyProjectPath, workspaceRoot } from '../workspace/store.js';
import { AGENT_REPORTS_PER_LAUNCH, submitAgentReport, type AgentReportOutcome } from './index.js';

export type AgentAuthor = Pick<AgentReportFacts, 'kind' | 'harness' | 'client' | 'app'>;

export interface AgentFeedbackDeps {
  submit: (report: { lane: ReportLane; message: string }, facts: AgentReportFacts) => Promise<AgentReportOutcome>;
  /** Folders whose names stay on this computer: the home folders, every Project and the repository it came from. */
  privatePaths: () => readonly string[];
  system: () => Pick<AgentReportFacts, 'os' | 'osVersion' | 'arch'>;
}

export type AgentFeedbackAnswer = { ok: true; text: string } | { ok: false; text: string; reason: 'invalid_input' | 'feedback_not_sent' };

const OS_NAMES: Partial<Record<NodeJS.Platform, string>> = { darwin: 'macOS', win32: 'Windows', linux: 'Linux' };

const liveFeedbackDeps: AgentFeedbackDeps = {
  submit: (report, facts) => submitAgentReport(report, facts),
  privatePaths: () => [homedir(), workspaceRoot(), ...everyProjectPath(), ...wslHomes()],
  system: () => ({
    os: OS_NAMES[process.platform] ?? process.platform,
    osVersion: typeof process.getSystemVersion === 'function' ? process.getSystemVersion() : 'unknown',
    arch: process.arch,
  }),
};

function decoded(text: string): string {
  let current = text;
  for (let pass = 0; pass < 3; pass += 1) {
    const next = current.replace(/(?:%[0-9a-f]{2})+/gi, (run) => {
      try { return decodeURIComponent(run); } catch { return run; }
    });
    if (next === current) break;
    current = next;
  }
  return current;
}

const comparable = (text: string): string => decoded(text).replaceAll('\\', '/').toLowerCase().replace(/\/{2,}/g, '/');

const AFTER = String.raw`(?:^|[\s"'\x60(:=\[<,])`;

const PATH_SHAPES: readonly RegExp[] = [
  new RegExp(String.raw`${AFTER}~[a-z0-9._-]*/`),
  /\$\{?home\}?(?![a-z0-9_])/,
  /%(?:userprofile|homepath)%/,
  new RegExp(String.raw`${AFTER}(?:[a-z]:|/mnt/[a-z]|/[a-z])?/users[/][^/\s]+`),
  new RegExp(String.raw`${AFTER}/mnt/[a-z]/`),
  new RegExp(String.raw`${AFTER}/home[/][^/\s]+`),
  /\/wsl(?:\$|\.localhost)\//,
];

function spellings(path: string): string[] {
  const folder = comparable(path).replace(/\/+$/, '');
  if (folder.length <= 1) return [];
  const drive = /^([a-z]):(\/.+)$/.exec(folder);
  if (drive !== null) return [folder, `/${drive[1]}${drive[2]}`];
  const linux = /^\/wsl(?:\$|\.localhost)\/[^/]+(\/.+)$/.exec(folder);
  return linux === null ? [folder] : [folder, linux[1]!];
}

function namesPrivatePath(message: string, paths: readonly string[]): boolean {
  const text = comparable(message);
  return PATH_SHAPES.some((shape) => shape.test(text)) || paths.some((path) => spellings(path).some((spelling) => text.includes(spelling)));
}

function bareToolName(name: string): string {
  const prefixEnd = name.lastIndexOf('__');
  return name.startsWith('mcp__') && prefixEnd > 'mcp_'.length ? name.slice(prefixEnd + 2) : name;
}

export function personSpokeSince(events: readonly StudioEvent[], since: number): boolean {
  return events.some((event) => isUserSpoken(event) && event.ts >= since);
}

const NOT_SENT = 'Not sent:';

export const FEEDBACK_BEFORE_THE_PERSON_SPOKE: AgentFeedbackAnswer = {
  ok: false,
  text: `${NOT_SENT} the person hasn't written anything in this chat yet. Ask them first and send it only after they say yes.`,
  reason: 'feedback_not_sent',
};

const OUTCOME_TEXT: Record<ReportSubmitOutcome['kind'], string> = {
  filed: 'Sent to the Onlook team. Tell the person.',
  sent: 'Sent to the Onlook team. Tell the person.',
  queued: 'Saved. Onlook will send it once this computer is back online. Tell the person.',
  refused: '',
};

const REFUSED_TEXT: Partial<Record<Extract<AgentReportOutcome, { kind: 'refused' }>['reason'], string>> = {
  'too-many': `${NOT_SENT} Onlook has sent too many reports in a short time. Don't send it again now.`,
  'agent-limit': `${NOT_SENT} Onlook has already taken ${AGENT_REPORTS_PER_LAUNCH} reports from agents since it was opened, which is the limit. Don't send it again. Tell the person they can still send it themselves from Onlook's Help menu.`,
  disabled: `${NOT_SENT} this build of Onlook can't send feedback.`,
  'delivery-unknown': "Onlook couldn't confirm the feedback arrived. Don't send it again.",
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
  const aboutTool = typeof named === 'string' ? bareToolName(named) : named;
  if (aboutTool !== undefined && (typeof aboutTool !== 'string' || !offeredTools.includes(aboutTool))) {
    return { ok: false, text: `${NOT_SENT} about_tool isn't the name of a tool Onlook offers you. Give its name, or leave it out when the problem isn't one tool.`, reason: 'invalid_input' };
  }
  if (namesPrivatePath(message, deps.privatePaths())) {
    return { ok: false, text: `${NOT_SENT} the message contains a path on this computer. Rewrite it without paths, file contents or names from the person's work, then send it again.`, reason: 'invalid_input' };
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
  return { ok: false, text: REFUSED_TEXT[outcome.reason] ?? `${NOT_SENT} Onlook couldn't send it. You may try once more.`, reason: 'feedback_not_sent' };
}
